import test from "node:test";
import assert from "node:assert/strict";
import {
  formatAnthropicMessage,
  formatAnthropicSSE,
  formatOpenAIChatCompletion,
} from "../../open-sse/services/combo/orchestratorFormatters.ts";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";

test("formatAnthropicMessage preserves thinking-only blocks", async () => {
  const res = formatAnthropicMessage({
    finalOutput: {
      content: "",
      thinkingBlocks: [{ type: "thinking", thinking: "Step 1: analyze", signature: "sig-1" }],
      modelUsed: "claude-sonnet-4-6",
    },
    modelName: "claude-sonnet-4-6",
    runId: "run_thinking_only",
    hasToolCalls: false,
  });

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    content: Array<{ type: string; thinking?: string; signature?: string }>;
  };
  assert.equal(body.content.length, 1);
  assert.deepEqual(body.content[0], {
    type: "thinking",
    thinking: "Step 1: analyze",
    signature: "sig-1",
  });
});

test("formatAnthropicMessage preserves thinking + text blocks", async () => {
  const res = formatAnthropicMessage({
    finalOutput: {
      content: "Final answer.",
      thinkingBlocks: [{ type: "thinking", thinking: "Internal reasoning" }],
      modelUsed: "claude-sonnet-4-6",
    },
    modelName: "claude-sonnet-4-6",
    runId: "run_thinking_text",
    hasToolCalls: false,
  });

  const body = (await res.json()) as {
    content: Array<{ type: string; thinking?: string; text?: string }>;
  };
  assert.equal(body.content.length, 2);
  assert.deepEqual(body.content[0], { type: "thinking", thinking: "Internal reasoning" });
  assert.deepEqual(body.content[1], { type: "text", text: "Final answer." });
});

test("formatAnthropicSSE emits thinking_delta and signature_delta before tool_use", async () => {
  const res = formatAnthropicSSE({
    finalOutput: {
      content: "",
      thinkingBlocks: [{ type: "thinking", thinking: "Need to call tool", signature: "sig-abc" }],
      toolCalls: [{ id: "toolu_1", name: "get_weather", arguments: { city: "NYC" } }],
      modelUsed: "claude-sonnet-4-6",
    },
    modelName: "claude-sonnet-4-6",
    runId: "run_thinking_tool",
    hasToolCalls: true,
  });

  const sseText = await res.text();
  assert.ok(sseText.includes('"type":"thinking_delta"'));
  assert.ok(sseText.includes('"thinking":"Need to call tool"'));
  assert.ok(sseText.includes('"type":"signature_delta"'));
  assert.ok(sseText.includes('"signature":"sig-abc"'));
  assert.ok(sseText.includes('"type":"tool_use"'));
  assert.ok(sseText.includes('"stop_reason":"tool_use"'));
});

test("formatOpenAIChatCompletion is unchanged when thinkingBlocks are present", async () => {
  const res = formatOpenAIChatCompletion({
    finalOutput: {
      content: "OpenAI answer",
      thinkingBlocks: [{ type: "thinking", thinking: "Hidden thinking" }],
      modelUsed: "gpt-4o",
    },
    modelName: "gpt-4o",
    runId: "run_openai",
    hasToolCalls: false,
  });

  const body = (await res.json()) as {
    choices: Array<{ message: { role: string; content: string } }>;
  };
  assert.equal(body.choices[0].message.content, "OpenAI answer");
  assert.equal("thinkingBlocks" in body.choices[0].message, false);
});

test("tryOrchestrateDispatch preserves upstream Anthropic thinking + tool_use blocks", async () => {
  const combo = {
    id: "combo-thinking",
    name: "smart-thinking",
    strategy: "orchestrate",
    models: ["claude/claude-sonnet-4-6"],
  };
  const res = await tryOrchestrateDispatch({
    combo,
    strategy: "orchestrate",
    config: { maxComboDepth: 3 } as never,
    allCombos: [combo],
    body: {
      model: "smart-thinking",
      stream: false,
      messages: [{ role: "user", content: "Check weather in Tokyo" }],
    },
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/v1/messages" },
    handleSingleModelWithTimeout: async () =>
      new Response(
        JSON.stringify({
          id: "msg_upstream",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [
            { type: "thinking", thinking: "User wants Tokyo weather.", signature: "sig-xyz" },
            { type: "tool_use", id: "toolu_99", name: "weather", input: { city: "Tokyo" } },
          ],
          stop_reason: "tool_use",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
    log: { info: () => {}, warn: () => {}, error: () => {} } as never,
  });

  assert.ok(res);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    content: Array<{ type: string; thinking?: string; signature?: string; name?: string }>;
    stop_reason: string;
  };
  assert.equal(body.stop_reason, "tool_use");
  assert.equal(body.content[0].type, "thinking");
  assert.equal(body.content[0].thinking, "User wants Tokyo weather.");
  assert.equal(body.content[0].signature, "sig-xyz");
  assert.equal(body.content[1].type, "tool_use");
  assert.equal(body.content[1].name, "weather");
});
