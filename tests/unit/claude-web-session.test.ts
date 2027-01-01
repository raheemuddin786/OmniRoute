import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { ProviderCredentials } from "../../open-sse/executors/base.ts";
import {
  __resetClaudeWebSessionForTesting,
  __setClaudeWebSessionNowForTesting,
  commitClaudeWebTurn,
  invalidateClaudeWebTurn,
  prepareClaudeWebTurn,
  type PrepareClaudeWebTurnInput,
} from "../../open-sse/executors/claude-web/session.ts";

const CONVERSATION_UUID = "00000000-0000-4000-8000-000000000010";
const PARENT_UUID = "00000000-0000-4000-8000-000000000011";

function input(
  body: Record<string, unknown>,
  overrides: Partial<PrepareClaudeWebTurnInput> = {}
): PrepareClaudeWebTurnInput {
  return {
    body,
    model: "claude-haiku-5-5",
    credentials: { connectionId: "connection-a" },
    organizationId: "organization-a",
    normalizedCookie: "sessionKey=cookie-a",
    ...overrides,
  };
}

function firstTurnBody(question = "first question"): Record<string, unknown> {
  return { messages: [{ role: "user", content: question }] };
}

function followUpBody(
  firstQuestion = "first question",
  firstAnswer = "first answer",
  nextQuestion = "second question"
): Record<string, unknown> {
  return {
    messages: [
      { role: "user", content: firstQuestion },
      { role: "assistant", content: firstAnswer },
      { role: "user", content: nextQuestion },
    ],
  };
}

beforeEach(() => {
  __resetClaudeWebSessionForTesting();
  __setClaudeWebSessionNowForTesting(1_000_000);
});

afterEach(() => {
  __resetClaudeWebSessionForTesting();
  __setClaudeWebSessionNowForTesting(null);
});

describe("Claude Web conversation sessions", () => {
  it("reuses a committed conversation for the matching transcript prefix", () => {
    const first = prepareClaudeWebTurn(input(firstTurnBody()));
    assert.equal(first.endpointSuffix, "completion");
    assert.equal(first.pageUrl, "https://claude.ai/new");
    assert.equal("parent_message_uuid" in first.payload, false);
    commitClaudeWebTurn(first, "first answer");

    const followUp = prepareClaudeWebTurn(input(followUpBody()));

    assert.equal(followUp.conversationId, first.conversationId);
    assert.equal(followUp.parentMessageUuid, first.assistantMessageUuid);
    assert.equal(followUp.pageUrl, `https://claude.ai/chat/${first.conversationId}`);
    assert.equal(followUp.payload.prompt, "second question");
    assert.equal("create_conversation_params" in followUp.payload, false);
  });

  it("recovers every normalized message when multi-turn history misses the cache", () => {
    const recovered = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "system", content: "system rules" },
          { role: "user", content: "old question" },
          { role: "assistant", content: "old answer" },
          { role: "tool", content: [{ type: "text", text: "tool result" }] },
          { role: "user", content: "new question" },
        ],
      })
    );

    assert.notEqual(recovered.payload.prompt, "new question");
    for (const expected of [
      "system rules",
      "old question",
      "old answer",
      "tool result",
      "new question",
    ]) {
      assert.match(recovered.payload.prompt, new RegExp(expected));
    }
    assert.ok(recovered.payload.create_conversation_params);
  });

  it("isolates cache entries by connection, cookie fingerprint, organization, and model", () => {
    const first = prepareClaudeWebTurn(input(firstTurnBody()));
    commitClaudeWebTurn(first, "first answer");

    const isolatedInputs = [
      input(followUpBody(), { credentials: { connectionId: "connection-b" } }),
      input(followUpBody(), { organizationId: "organization-b" }),
      // A different listed model, so the cache key changes only by model.
      input(followUpBody(), { model: "claude-sonnet-5-5" }),
    ];
    for (const isolated of isolatedInputs) {
      assert.notEqual(prepareClaudeWebTurn(isolated).conversationId, first.conversationId);
    }

    const cookieScoped = prepareClaudeWebTurn(
      input(firstTurnBody("cookie question"), {
        credentials: {},
        normalizedCookie: "sessionKey=cookie-one",
      })
    );
    commitClaudeWebTurn(cookieScoped, "cookie answer");
    const otherCookie = prepareClaudeWebTurn(
      input(followUpBody("cookie question", "cookie answer", "cookie follow-up"), {
        credentials: {},
        normalizedCookie: "sessionKey=cookie-two",
      })
    );
    assert.notEqual(otherCookie.conversationId, cookieScoped.conversationId);
  });

  it("validates the strict claude_web extension", () => {
    const invalidExtensions = [
      { operation: "duplicate" },
      { conversation_id: "not-a-uuid" },
      { parent_message_uuid: "not-a-uuid" },
      { timezone: "Mars/Olympus_Mons" },
      { locale: "not_a_locale" },
      { tool_states: Array.from({ length: 129 }, () => null) },
      { unknown_field: true },
    ];

    for (const claudeWeb of invalidExtensions) {
      assert.throws(() =>
        prepareClaudeWebTurn(input({ ...firstTurnBody(), claude_web: claudeWeb }))
      );
    }
  });

  it("resolves locale and timezone from extension, provider data, then runtime", () => {
    const credentials: ProviderCredentials = {
      connectionId: "connection-a",
      providerSpecificData: { timezone: "America/New_York", locale: "fr-FR" },
    };
    const explicit = prepareClaudeWebTurn(
      input(
        {
          ...firstTurnBody(),
          claude_web: { timezone: "Asia/Seoul", locale: "ko-KR", tool_states: [] },
        },
        { credentials }
      )
    );
    assert.equal(explicit.payload.timezone, "Asia/Seoul");
    assert.equal(explicit.payload.locale, "ko-KR");
    assert.deepEqual(explicit.payload.tool_states, []);

    const provider = prepareClaudeWebTurn(input(firstTurnBody("provider"), { credentials }));
    assert.equal(provider.payload.timezone, "America/New_York");
    assert.equal(provider.payload.locale, "fr-FR");

    const runtime = prepareClaudeWebTurn(
      input(firstTurnBody("runtime"), { credentials: { connectionId: "connection-a" } })
    );
    const runtimeOptions = Intl.DateTimeFormat().resolvedOptions();
    assert.equal(runtime.payload.timezone, runtimeOptions.timeZone || "UTC");
    assert.equal(runtime.payload.locale, runtimeOptions.locale || "en-US");
  });

  it("builds explicit retry state and fails closed when retry state is absent", () => {
    const retry = prepareClaudeWebTurn(
      input({
        ...followUpBody(),
        claude_web: {
          operation: "retry",
          conversation_id: CONVERSATION_UUID,
          parent_message_uuid: PARENT_UUID,
        },
      })
    );

    assert.equal(retry.endpointSuffix, "retry_completion");
    assert.equal(retry.conversationId, CONVERSATION_UUID);
    assert.equal(retry.parentMessageUuid, PARENT_UUID);
    assert.equal(retry.payload.prompt, "");
    assert.deepEqual(retry.payload.turn_message_uuids, {
      assistant_message_uuid: retry.assistantMessageUuid,
    });
    assert.equal("create_conversation_params" in retry.payload, false);

    assert.throws(
      () => prepareClaudeWebTurn(input({ ...firstTurnBody(), claude_web: { operation: "retry" } })),
      /conversation.*parent|parent.*conversation/i
    );
  });

  it("accepts the legacy credentials conversationId with an explicit parent", () => {
    const credentials = {
      connectionId: "connection-a",
      conversationId: "legacy-conversation",
    } as ProviderCredentials;
    const turn = prepareClaudeWebTurn(
      input(
        {
          ...firstTurnBody(),
          claude_web: { parent_message_uuid: PARENT_UUID },
        },
        { credentials }
      )
    );

    assert.equal(turn.conversationId, "legacy-conversation");
    assert.equal(turn.parentMessageUuid, PARENT_UUID);
    assert.equal("create_conversation_params" in turn.payload, false);
  });

  it("invalidates reusable continuation state", () => {
    const first = prepareClaudeWebTurn(input(firstTurnBody()));
    commitClaudeWebTurn(first, "first answer");
    const reusable = prepareClaudeWebTurn(input(followUpBody()));
    assert.equal(reusable.conversationId, first.conversationId);

    invalidateClaudeWebTurn(reusable, "conversation");
    const afterInvalidation = prepareClaudeWebTurn(input(followUpBody()));
    assert.notEqual(afterInvalidation.conversationId, first.conversationId);
  });

  it("expires entries after 30 minutes", () => {
    const first = prepareClaudeWebTurn(input(firstTurnBody()));
    commitClaudeWebTurn(first, "first answer");

    __setClaudeWebSessionNowForTesting(1_000_000 + 30 * 60 * 1000 + 1);
    const expired = prepareClaudeWebTurn(input(followUpBody()));
    assert.notEqual(expired.conversationId, first.conversationId);
  });

  it("evicts the oldest entry when the 5,000-entry cap is exceeded", () => {
    const oldest = prepareClaudeWebTurn(input(firstTurnBody("question-0")));
    commitClaudeWebTurn(oldest, "answer-0");

    for (let index = 1; index <= 5_000; index += 1) {
      const turn = prepareClaudeWebTurn(input(firstTurnBody(`question-${index}`)));
      commitClaudeWebTurn(turn, `answer-${index}`);
    }

    const evicted = prepareClaudeWebTurn(
      input(followUpBody("question-0", "answer-0", "after eviction"))
    );
    assert.notEqual(evicted.conversationId, oldest.conversationId);
  });

  it("prepares concurrent branches without mutating their shared parent", () => {
    const first = prepareClaudeWebTurn(input(firstTurnBody()));
    commitClaudeWebTurn(first, "first answer");

    const left = prepareClaudeWebTurn(
      input(followUpBody("first question", "first answer", "left branch"))
    );
    const right = prepareClaudeWebTurn(
      input(followUpBody("first question", "first answer", "right branch"))
    );

    assert.equal(left.parentMessageUuid, first.assistantMessageUuid);
    assert.equal(right.parentMessageUuid, first.assistantMessageUuid);
    assert.notEqual(left.assistantMessageUuid, right.assistantMessageUuid);

    commitClaudeWebTurn(left, "left answer");
    invalidateClaudeWebTurn(right);
    const leftFollowUp = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "user", content: "first question" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "left branch" },
          { role: "assistant", content: "left answer" },
          { role: "user", content: "continue left" },
        ],
      })
    );
    assert.equal(leftFollowUp.conversationId, first.conversationId);
  });

  it("sendToolsOncePerThread sends tools on new thread, omits on reused thread with equal hash, and resends when hash changes or setting is off", () => {
    const tools = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
    ];
    const credsWithFlag = {
      providerSpecificData: { sendToolsOncePerThread: true },
    } as unknown as Parameters<typeof prepareClaudeWebTurn>[0]["credentials"];

    const turn1 = prepareClaudeWebTurn(
      input(
        { messages: [{ role: "user", content: "turn 1" }], tools },
        { credentials: credsWithFlag }
      )
    );
    assert.equal(turn1.payload.tools.length, 1);
    assert.equal(turn1.toolsOmitted, false);

    // Uncommitted turn1: turn2 with same prefix would be a new thread, so tools are sent.
    commitClaudeWebTurn(turn1, "answer 1");

    const turn2 = prepareClaudeWebTurn(
      input(
        {
          messages: [
            { role: "user", content: "turn 1" },
            { role: "assistant", content: "answer 1" },
            { role: "user", content: "turn 2" },
          ],
          tools,
        },
        { credentials: credsWithFlag }
      )
    );
    assert.equal(turn2.conversationId, turn1.conversationId);
    assert.equal(turn2.payload.tools.length, 0);
    assert.equal(turn2.toolsOmitted, true);
    commitClaudeWebTurn(turn2, "answer 2");

    // Changed tool hash forces full resend
    const changedTools = [
      {
        type: "function",
        function: {
          name: "write_file",
          description: "Write a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ];
    const turn3 = prepareClaudeWebTurn(
      input(
        {
          messages: [
            { role: "user", content: "turn 1" },
            { role: "assistant", content: "answer 1" },
            { role: "user", content: "turn 2" },
            { role: "assistant", content: "answer 2" },
            { role: "user", content: "turn 3" },
          ],
          tools: changedTools,
        },
        { credentials: credsWithFlag }
      )
    );
    assert.equal(turn3.payload.tools.length, 1);
    assert.equal(turn3.toolsOmitted, false);

    // Setting off (default) always sends tools
    const turnDefault = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "user", content: "turn 1" },
          { role: "assistant", content: "answer 1" },
          { role: "user", content: "turn 2" },
        ],
        tools,
      })
    );
    assert.equal(turnDefault.payload.tools.length, 1);
    assert.equal(turnDefault.toolsOmitted, false);
  });

  it("loads compression worker module without @/ alias errors", async () => {
    const lite = await import("../../open-sse/services/compression/lite.ts");
    assert.ok(Object.keys(lite).length > 0);
  });

  it("reuses thread even when system message changes between turns (e.g. dynamic memory/skills injection)", () => {
    const turn1 = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "system", content: "system prompt + memory A" },
          { role: "user", content: "hello" },
        ],
      })
    );
    commitClaudeWebTurn(turn1, "hi there");

    const turn2 = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "system", content: "system prompt + memory B" },
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi there" },
          { role: "user", content: "follow up" },
        ],
      })
    );
    assert.equal(turn2.conversationId, turn1.conversationId);
  });

  it("records per-thread tool call counts without arguments or content", async () => {
    const { recordClaudeWebToolCalls, getClaudeWebToolUsageSummary } =
      await import("../../open-sse/executors/claude-web/session.ts");
    recordClaudeWebToolCalls("conv-1", ["Read", "Grep", "Read", "Edit"]);
    recordClaudeWebToolCalls("conv-1", ["Read"]);
    assert.deepEqual(getClaudeWebToolUsageSummary("conv-1"), [
      { name: "Read", count: 3 },
      { name: "Grep", count: 1 },
      { name: "Edit", count: 1 },
    ]);
    assert.deepEqual(getClaudeWebToolUsageSummary("conv-missing"), []);
  });

  it("reads persisted toolsHash from SQLite after in-memory cache clear and sets toolsOmitted=true", async () => {
    const { __clearInMemoryClaudeWebSessionForTesting } =
      await import("../../open-sse/executors/claude-web/session.ts");
    const tools = [
      { type: "function", function: { name: "Read", parameters: { type: "object" } } },
    ];
    const creds = {
      providerSpecificData: { sendToolsOncePerThread: true },
    } as unknown as Parameters<typeof prepareClaudeWebTurn>[0]["credentials"];

    const turn1 = prepareClaudeWebTurn(
      input({ messages: [{ role: "user", content: "turn 1" }], tools }, { credentials: creds })
    );
    commitClaudeWebTurn(turn1, "answer 1");

    // Simulate process restart: clear in-memory Map only, keep SQLite claude_web_sessions
    __clearInMemoryClaudeWebSessionForTesting();

    const turn2 = prepareClaudeWebTurn(
      input(
        {
          messages: [
            { role: "user", content: "turn 1" },
            { role: "assistant", content: "answer 1" },
            { role: "user", content: "turn 2" },
          ],
          tools,
        },
        { credentials: creds }
      )
    );
    assert.equal(turn2.conversationId, turn1.conversationId);
    assert.equal(turn2.toolsOmitted, true);
    assert.equal(turn2.payload.tools.length, 0);
  });

  it("stripMcpTools removes mcp__* tools while keeping core tools when enabled", () => {
    const tools = [
      { type: "function", function: { name: "Read", parameters: { type: "object" } } },
      {
        type: "function",
        function: { name: "mcp__cowork__db_get", parameters: { type: "object" } },
      },
    ];
    const creds = {
      providerSpecificData: { stripMcpTools: true },
    } as unknown as Parameters<typeof prepareClaudeWebTurn>[0]["credentials"];

    const stripped = prepareClaudeWebTurn(
      input({ messages: [{ role: "user", content: "hello" }], tools }, { credentials: creds })
    );
    assert.equal(stripped.payload.tools.length, 1);
    assert.equal(stripped.payload.tools[0].name, "Read");

    const unstripped = prepareClaudeWebTurn(
      input({ messages: [{ role: "user", content: "hello" }], tools })
    );
    assert.equal(unstripped.payload.tools.length, 2);
  });

  it("reuses conversation across process restart (SQLite reload) including tool_calls", async () => {
    const { __clearInMemoryClaudeWebSessionForTesting } =
      await import("../../open-sse/executors/claude-web/session.ts");
    const tools = [
      { type: "function", function: { name: "Read", parameters: { type: "object" } } },
    ];
    const turn1 = prepareClaudeWebTurn(
      input({ messages: [{ role: "user", content: "read foo.ts" }], tools })
    );
    commitClaudeWebTurn(turn1, "", [
      { id: "call_1", name: "Read", input: JSON.stringify({ path: "foo.ts" }) },
    ]);

    // Simulate process restart: clear in-memory Map only, keep SQLite claude_web_sessions
    __clearInMemoryClaudeWebSessionForTesting();

    const turn2 = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "user", content: "read foo.ts" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "Read", arguments: JSON.stringify({ path: "foo.ts" }) },
              },
            ],
          },
          { role: "tool", content: "file contents" },
        ],
        tools,
      })
    );
    assert.equal(turn2.conversationId, turn1.conversationId);
    assert.equal(turn2.parentMessageUuid, turn1.assistantMessageUuid);
  });

  it("reuses conversation across multiple requests without creating extra Untitled conversations", () => {
    const turn1 = prepareClaudeWebTurn(input(firstTurnBody("hello")));
    assert.ok(turn1.payload.create_conversation_params);
    commitClaudeWebTurn(turn1, "hi there");

    const turn2 = prepareClaudeWebTurn(
      input(followUpBody("  hello  ", "hi there", "how are you?"))
    );
    assert.equal(turn2.conversationId, turn1.conversationId);
    assert.equal(turn2.parentMessageUuid, turn1.assistantMessageUuid);
    assert.equal("create_conversation_params" in turn2.payload, false);
    commitClaudeWebTurn(turn2, "doing great");

    const turn3 = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi there" },
          { role: "user", content: "how are you?" },
          { role: "assistant", content: "doing great" },
          { role: "user", content: "bye" },
        ],
      })
    );
    assert.equal(turn3.conversationId, turn1.conversationId);
    assert.equal(turn3.parentMessageUuid, turn2.assistantMessageUuid);
    assert.equal("create_conversation_params" in turn3.payload, false);
  });

  it("isolates conversations across different cookies", () => {
    const turnA = prepareClaudeWebTurn(
      input(firstTurnBody("hello"), {
        credentials: {},
        normalizedCookie: "sessionKey=cookie-alpha",
      })
    );
    commitClaudeWebTurn(turnA, "answer a");

    const turnB = prepareClaudeWebTurn(
      input(followUpBody("hello", "answer a", "follow up"), {
        credentials: {},
        normalizedCookie: "sessionKey=cookie-beta",
      })
    );
    assert.notEqual(turnB.conversationId, turnA.conversationId);
    assert.ok(turnB.payload.create_conversation_params);
  });

  it("recovers from stale conversation ID (404) by creating new conversation", () => {
    const turn1 = prepareClaudeWebTurn(input(firstTurnBody("q1")));
    commitClaudeWebTurn(turn1, "a1");

    const turn2 = prepareClaudeWebTurn(input(followUpBody("q1", "a1", "q2")));
    assert.equal(turn2.conversationId, turn1.conversationId);

    invalidateClaudeWebTurn(turn2, "conversation");

    const turn3 = prepareClaudeWebTurn(input(followUpBody("q1", "a1", "q2")));
    assert.notEqual(turn3.conversationId, turn1.conversationId);
    assert.ok(turn3.payload.create_conversation_params);
  });

  it("reuses committed conversation when prior turn had a trailing assistant prefill message", () => {
    const first = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "user", content: "first question" },
          { role: "assistant", content: "prefill:" },
        ],
      })
    );
    commitClaudeWebTurn(first, "first answer");

    const followUp = prepareClaudeWebTurn(
      input(followUpBody("first question", "first answer", "second question"))
    );
    assert.equal(followUp.conversationId, first.conversationId);
    assert.equal(followUp.parentMessageUuid, first.assistantMessageUuid);
    assert.equal("create_conversation_params" in followUp.payload, false);
  });

  it("throws when request has no user message", () => {
    assert.throws(
      () =>
        prepareClaudeWebTurn(
          input({
            messages: [{ role: "assistant", content: "only assistant" }],
          })
        ),
      /No user message found in request/
    );
  });

  it("reuses committed conversation when prior turn had multiple trailing assistant prefill messages", () => {
    const first = prepareClaudeWebTurn(
      input({
        messages: [
          { role: "user", content: "first question" },
          { role: "assistant", content: "prefill 1" },
          { role: "assistant", content: "prefill 2" },
        ],
      })
    );
    assert.equal(first.commitTranscript.length, 1);
    assert.equal(first.commitTranscript[0].role, "user");
    assert.equal(first.commitTranscript[0].content, "first question");
    commitClaudeWebTurn(first, "first answer");

    const followUp = prepareClaudeWebTurn(
      input(followUpBody("first question", "first answer", "second question"))
    );
    assert.equal(followUp.conversationId, first.conversationId);
    assert.equal(followUp.parentMessageUuid, first.assistantMessageUuid);
    assert.equal("create_conversation_params" in followUp.payload, false);
  });

  it("prepares first turn as a new conversation with create_conversation_params", () => {
    const first = prepareClaudeWebTurn(input(firstTurnBody("hello")));
    assert.ok(first.conversationId);
    assert.equal(first.parentMessageUuid, undefined);
    assert.equal(first.pageUrl, "https://claude.ai/new");
    assert.ok("create_conversation_params" in first.payload);
  });
});
