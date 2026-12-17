import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  __resetClaudeWebSessionForTesting,
  commitClaudeWebTurn,
  prepareClaudeWebTurn,
} from "../../open-sse/executors/claude-web/session.ts";
import { transformToClaude } from "../../open-sse/executors/claude-web/payload.ts";
import { shouldRetrySameAccountTransport } from "../../src/sse/services/sameAccountTransportRetry.ts";

describe("claude-web session continuation, attachment scoping, and 502 retry guard", () => {
  it("reuses existing conversation across tool-result turns instead of restarting a new 100k-char chat", () => {
    __resetClaudeWebSessionForTesting();
    const credentials = { connectionId: "conn-1" } as unknown as Parameters<
      typeof prepareClaudeWebTurn
    >[0]["credentials"];

    const turn1 = prepareClaudeWebTurn({
      body: { messages: [{ role: "user", content: "Check index.html" }] },
      model: "claude-sonnet-5-5",
      credentials,
      organizationId: "org-1",
      normalizedCookie: "sessionKey=abc",
    });
    assert.equal(turn1.payload.create_conversation_params !== undefined, true);
    commitClaudeWebTurn(turn1, "Running grep now");

    const turn2 = prepareClaudeWebTurn({
      body: {
        messages: [
          { role: "user", content: "Check index.html" },
          { role: "assistant", content: "Running grep now" },
          { role: "tool", content: "found 3 matches" },
          { role: "user", content: "Now summarize them" },
        ],
      },
      model: "claude-sonnet-5-5",
      credentials,
      organizationId: "org-1",
      normalizedCookie: "sessionKey=abc",
    });

    assert.equal(turn2.conversationId, turn1.conversationId);
    assert.equal(turn2.payload.create_conversation_params, undefined);
    assert.ok(turn2.payload.prompt.includes("found 3 matches"));
    assert.ok(turn2.payload.prompt.includes("Now summarize them"));
    assert.ok(!turn2.payload.prompt.includes("Check index.html"));
    assert.ok(!turn2.payload.prompt.includes("Running grep now"));
  });

  it("extracts attachments/images only from the current turn when continuing an existing conversation", () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const payload = transformToClaude(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Old turn with image" },
              { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
            ],
          },
          { role: "assistant", content: "I see the old image." },
          { role: "user", content: "Follow-up text only" },
        ],
      },
      "claude-sonnet-5-5",
      {
        operation: "completion",
        prompt: "Follow-up text only",
        timezone: "UTC",
        locale: "en-US",
        parentMessageUuid: "11111111-1111-4111-8111-111111111111",
        humanMessageUuid: "22222222-2222-4222-8222-222222222222",
        assistantMessageUuid: "33333333-3333-4333-8333-333333333333",
        isNewConversation: false,
      }
    );

    assert.equal(payload.files.length, 0);
    assert.equal(payload.attachments.length, 0);
  });

  it("does not retry local JS/runtime errors wrapped as 502", () => {
    assert.equal(
      shouldRetrySameAccountTransport({
        provider: "claude-web",
        status: 502,
        errorText: "CLAUDE_WEB_BASE_URL is not defined",
        attempt: 0,
      }),
      false
    );
  });
});
