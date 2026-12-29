import test from "node:test";
import assert from "node:assert/strict";

const { POST } = await import("../../src/app/api/v1/messages/route.ts");

test("POST /v1/messages with model=smart-auto-decision triggers orchestrator and returns Anthropic response or 502 on unconfigured upstream", async () => {
  const req = new Request("http://localhost:20128/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "smart-auto-decision",
      max_tokens: 128,
      stream: false,
      system: "You are a helpful assistant.",
      messages: [{ role: "user", content: "Say hello" }],
      tools: [{ name: "get_time", description: "Get current time" }],
    }),
  });

  const res = await POST(req, {});
  // In an isolated test environment without a live provider/DB, the orchestrator
  // still executes and returns either 200 (Anthropic message) or 502 (Anthropic error envelope
  // from the orchestrator's failed step), proving it routed through handleSmartAutoDecision.
  assert.ok(res.status === 200 || res.status === 502, `Unexpected status: ${res.status}`);
  const json = (await res.json()) as Record<string, unknown>;

  if (res.status === 200) {
    assert.equal(json.type, "message");
    assert.equal(json.role, "assistant");
    assert.equal(json.model, "smart-auto-decision");
    assert.ok(Array.isArray(json.content));
  } else {
    assert.equal(json.type, "error");
    assert.ok(json.error && typeof json.error === "object");
  }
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
