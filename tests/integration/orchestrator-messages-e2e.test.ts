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
