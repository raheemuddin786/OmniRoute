import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ORCHESTRATOR_STRATEGY } from "../../open-sse/config/constants.ts";

const { POST } = await import("../../src/app/api/v1/messages/route.ts");

test("POST /v1/messages does not hardcode orchestrator model and routes through standard pipeline", async () => {
  const req = new Request("http://localhost:20128/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: DEFAULT_ORCHESTRATOR_STRATEGY,
      max_tokens: 128,
      stream: false,
      system: "You are a helpful assistant.",
      messages: [{ role: "user", content: "Say hello" }],
      tools: [{ name: "get_time", description: "Get current time" }],
    }),
  });

  const res = await POST(req, {});
  // Without a combo or provider configured for the default strategy, the standard
  // handleChat pipeline returns an Anthropic error envelope (400/502) rather than
  // intercepting the model name in route.ts.
  assert.ok(
    res.status >= 400,
    `Expected error status without configured combo, got: ${res.status}`
  );
  const json = (await res.json()) as Record<string, unknown>;
  assert.equal(json.type, "error");
  assert.ok(json.error && typeof json.error === "object");
});

test("POST /v1/messages with standard model remains undisturbed", async () => {
  const req = new Request("http://localhost:20128/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 64,
      stream: false,
      messages: [{ role: "user", content: "Hi" }],
    }),
  });

  const res = await POST(req, {});
  // Standard pipeline returns an HTTP response (e.g. 400/401/502/200 depending on env)
  assert.ok(typeof res.status === "number" && res.status >= 200);
});

test("tryOrchestrateDispatch for /v1/messages streams Anthropic SSE framing with tool_use", async () => {
  const { tryOrchestrateDispatch } =
    await import("../../open-sse/services/combo/dispatchPrelude.ts");

  const combo = {
    id: "combo-msg-sse",
    name: "orch-msg-sse",
    strategy: "orchestrate",
    models: ["claude-sonnet-4-20250514"],
  };

  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  };

  const handleSingleModelWithTimeout = async () =>
    Response.json({
      id: "chatcmpl-tool-1",
      model: "claude-sonnet-4-20250514",
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "Let me check the time.",
            tool_calls: [
              {
                id: "call_123",
                type: "function",
                function: {
                  name: "get_time",
                  arguments: JSON.stringify({ tz: "UTC" }),
                },
              },
            ],
          },
        },
      ],
    });

  const res = await tryOrchestrateDispatch({
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/v1/messages" },
    body: {
      model: "orch-msg-sse",
      max_tokens: 256,
      stream: true,
      messages: [{ role: "user", content: "What time is it in UTC?" }],
      tools: [
        {
          name: "get_time",
          description: "Get current time",
          input_schema: { type: "object", properties: { tz: { type: "string" } } },
        },
      ],
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });

  assert.ok(res, "Expected tryOrchestrateDispatch to return a Response");
  assert.equal(res.status, 200);
  const contentType = res.headers.get("content-type") ?? "";
  assert.ok(contentType.includes("text/event-stream"), `Expected SSE, got ${contentType}`);

  const sseText = await res.text();
  assert.ok(sseText.includes("event: message_start"), "Missing Anthropic message_start event");
  assert.ok(sseText.includes("event: content_block_start"), "Missing content_block_start event");
  assert.ok(sseText.includes("tool_use"), "Missing tool_use block in Anthropic SSE");
  assert.ok(sseText.includes("get_time"), "Missing tool name in Anthropic SSE");
  assert.ok(sseText.includes("event: message_stop"), "Missing Anthropic message_stop event");
});

test("tryOrchestrateDispatch for /v1/messages returns structured error when all candidates are exhausted", async () => {
  const { tryOrchestrateDispatch } =
    await import("../../open-sse/services/combo/dispatchPrelude.ts");

  const combo = {
    id: "combo-msg-exhaust",
    name: "orch-msg-exhaust",
    strategy: "orchestrate",
    models: ["model-alpha", "model-beta"],
  };

  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  };

  const attempted: string[] = [];
  const handleSingleModelWithTimeout = async (_b: unknown, model: string) => {
    attempted.push(model);
    return new Response(JSON.stringify({ error: { message: `upstream failure for ${model}` } }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  };

  const res = await tryOrchestrateDispatch({
    sourceFormat: "claude",
    clientRawRequest: { endpoint: "/v1/messages" },
    body: {
      model: "orch-msg-exhaust",
      max_tokens: 128,
      stream: false,
      messages: [{ role: "user", content: "Hello" }],
    },
    combo,
    config: {},
    strategy: "orchestrate",
    handleSingleModelWithTimeout,
    log,
  });

  assert.ok(res, "Expected tryOrchestrateDispatch to return an error Response");
  assert.ok(res.status >= 400, `Expected 4xx/5xx status, got ${res.status}`);
  assert.deepEqual([...new Set(attempted)], ["model-alpha", "model-beta"]);

  const json = (await res.json()) as Record<string, unknown>;
  assert.ok(json.error && typeof json.error === "object", "Expected structured error object");
});
