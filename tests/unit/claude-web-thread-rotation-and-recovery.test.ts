import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  prepareClaudeWebTurn,
  commitClaudeWebTurn,
  __resetClaudeWebSessionForTesting,
} from "../../open-sse/executors/claude-web/session.ts";
import type { ProviderCredentials } from "../../open-sse/executors/base.ts";
import { claude_webProvider } from "../../open-sse/config/providers/registry/claude/web/index.ts";

const TEST_CREDENTIALS: ProviderCredentials = {
  apiKey: "test-key",
  providerSpecificData: {},
};

function makeTurnInput(messages: Array<Record<string, unknown>>) {
  return {
    body: { messages },
    model: claude_webProvider.models[0].id,
    credentials: TEST_CREDENTIALS,
    organizationId: "org-test-123",
    normalizedCookie: "sessionKey=sk-ant-test",
  };
}

describe("claude-web thread rotation and recovery prompt", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    __resetClaudeWebSessionForTesting();
    savedEnv.OMNIROUTE_CLAUDE_WEB_MAX_THREAD_MESSAGES =
      process.env.OMNIROUTE_CLAUDE_WEB_MAX_THREAD_MESSAGES;
    savedEnv.OMNIROUTE_CLAUDE_WEB_MAX_RECOVERY_MESSAGES =
      process.env.OMNIROUTE_CLAUDE_WEB_MAX_RECOVERY_MESSAGES;
  });

  afterEach(() => {
    __resetClaudeWebSessionForTesting();
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  it("rotates at user-turn threshold with mixed user/assistant/tool messages and never on tool messages", () => {
    process.env.OMNIROUTE_CLAUDE_WEB_MAX_THREAD_MESSAGES = "3";

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Turn 1" },
    ];
    const turn1 = prepareClaudeWebTurn(makeTurnInput(messages));
    const conv1 = turn1.conversationId;
    assert.equal(turn1.parentMessageUuid, undefined);
    commitClaudeWebTurn(turn1, "Response 1");

    // Add assistant + tool_calls + tool result + user turn 2
    messages.push({ role: "assistant", content: "Response 1" });
    messages.push({ role: "tool", content: "Tool result 1" });
    const toolTurn = prepareClaudeWebTurn(makeTurnInput(messages));
    assert.equal(toolTurn.conversationId, conv1);
    commitClaudeWebTurn(toolTurn, "After tool 1");

    messages.push({ role: "assistant", content: "After tool 1" });
    messages.push({ role: "user", content: "Turn 2" });
    const turn2 = prepareClaudeWebTurn(makeTurnInput(messages));
    assert.equal(turn2.conversationId, conv1);
    commitClaudeWebTurn(turn2, "Response 2");

    // User turn 3: index in array is 7 (not divisible by 3), but userTurnCount === 3 -> must rotate!
    messages.push({ role: "assistant", content: "Response 2" });
    messages.push({ role: "user", content: "Turn 3" });
    const turn3 = prepareClaudeWebTurn(makeTurnInput(messages));
    assert.notEqual(turn3.conversationId, conv1);
    assert.equal(turn3.parentMessageUuid, undefined);
    commitClaudeWebTurn(turn3, "Response 3");

    // Subsequent tool message after turn 3 must NOT rotate again
    messages.push({ role: "assistant", content: "Response 3" });
    messages.push({ role: "tool", content: "Tool result 3" });
    const toolAfterTurn3 = prepareClaudeWebTurn(makeTurnInput(messages));
    assert.equal(toolAfterTurn3.conversationId, turn3.conversationId);
  });

  it("preserves system instruction and first user message in recovery prompt when truncated and logs drop count", () => {
    process.env.OMNIROUTE_CLAUDE_WEB_MAX_RECOVERY_MESSAGES = "4";

    const warnCalls: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args.map(String).join(" "));
    };

    try {
      const messages: Array<Record<string, unknown>> = [
        { role: "system", content: "SYSTEM_INSTRUCTION_KEEP" },
        { role: "user", content: "FIRST_USER_TASK_KEEP" },
        { role: "assistant", content: "OLD_ASSISTANT_DROP_1" },
        { role: "user", content: "OLD_USER_DROP_2" },
        { role: "assistant", content: "RECENT_ASSISTANT_KEEP" },
        { role: "user", content: "LATEST_USER_KEEP" },
      ];

      // No cached conversation -> triggers recovery prompt for multi-turn history
      const turn = prepareClaudeWebTurn(makeTurnInput(messages));
      assert.equal(turn.operation, "completion");
      const prompt = turn.payload.prompt as string;
      assert.ok(prompt.includes("SYSTEM_INSTRUCTION_KEEP"));
      assert.ok(prompt.includes("FIRST_USER_TASK_KEEP"));
      assert.ok(prompt.includes("RECENT_ASSISTANT_KEEP"));
      assert.ok(prompt.includes("LATEST_USER_KEEP"));
      assert.ok(!prompt.includes("OLD_ASSISTANT_DROP_1"));
      assert.ok(!prompt.includes("OLD_USER_DROP_2"));
      assert.ok(
        warnCalls.some(
          (msg) =>
            msg.includes("dropped 2 older messages") &&
            msg.includes("before=6") &&
            msg.includes("after=4")
        )
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("keeps recovery prompt unchanged when history is under the limit", () => {
    process.env.OMNIROUTE_CLAUDE_WEB_MAX_RECOVERY_MESSAGES = "10";

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: "SYS" },
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "user", content: "U2" },
    ];

    const turn = prepareClaudeWebTurn(makeTurnInput(messages));
    assert.equal(turn.operation, "completion");
    const prompt = turn.payload.prompt as string;
    assert.ok(prompt.includes("SYS"));
    assert.ok(prompt.includes("U1"));
    assert.ok(prompt.includes("A1"));
    assert.ok(prompt.includes("U2"));
  });

  it("falls back to defaults for NaN, empty, and negative env values", () => {
    for (const invalid of ["not-a-number", "", "   ", "-5", "0"]) {
      process.env.OMNIROUTE_CLAUDE_WEB_MAX_RECOVERY_MESSAGES = invalid;
      process.env.OMNIROUTE_CLAUDE_WEB_MAX_THREAD_MESSAGES = invalid;

      // With default recovery limit = 12, 5 messages should not be truncated
      const messages: Array<Record<string, unknown>> = [
        { role: "system", content: "SYS" },
        { role: "user", content: "U1" },
        { role: "assistant", content: "A1" },
        { role: "user", content: "U2" },
        { role: "assistant", content: "A2" },
        { role: "user", content: "U3" },
      ];
      const turn = prepareClaudeWebTurn(makeTurnInput(messages));
      assert.equal(turn.operation, "completion");
      assert.ok((turn.payload.prompt as string).includes("A1"));
    }
  });
});
