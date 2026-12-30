import test from "node:test";
import assert from "node:assert/strict";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";
import { resolveComboSetupConfig } from "../../open-sse/services/comboConfig.ts";
import {
  getCircuitBreaker,
  resetAllCircuitBreakers,
} from "../../src/shared/utils/circuitBreaker.ts";

test("tryOrchestrateDispatch skips targets with OPEN circuit breaker and routes to healthy target", async () => {
  resetAllCircuitBreakers();
  const attemptedModels: string[] = [];

  // Trip circuit breaker for provider "openai"
  const cb = getCircuitBreaker("openai");
  for (let i = 0; i < 10; i++) {
    cb._onFailure("transient");
  }
  assert.equal(cb.canExecute(), false);

  try {
    const res = await tryOrchestrateDispatch({
      body: {
        messages: [{ role: "user", content: "Hello" }],
      },
      combo: {
        id: "combo-health-1",
        name: "orch-health",
        strategy: "orchestrate",
        models: ["openai/gpt-4o", "anthropic/claude-3-5-sonnet"],
      },
      config: resolveComboSetupConfig({}),
      strategy: "orchestrate",
      handleSingleModelWithTimeout: async (_body, model) => {
        attemptedModels.push(model);
        return new Response(
          JSON.stringify({
            id: "resp-1",
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Healthy response" },
                finish_reason: "stop",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    assert.ok(res);
    assert.equal(res.status, 200);
    assert.deepEqual(attemptedModels, ["anthropic/claude-3-5-sonnet"]);
    const data = await res.json();
    assert.equal(data.choices[0].message.content, "Healthy response");
  } finally {
    resetAllCircuitBreakers();
  }
});

test("tryOrchestrateDispatch propagates actual upstream error status and message instead of generic 502", async () => {
  resetAllCircuitBreakers();

  const res = await tryOrchestrateDispatch({
    body: {
      messages: [{ role: "user", content: "Trigger rate limit" }],
    },
    combo: {
      id: "combo-err-1",
      name: "orch-err",
      strategy: "orchestrate",
      models: ["openai/gpt-4o"],
    },
    config: resolveComboSetupConfig({}),
    strategy: "orchestrate",
    handleSingleModelWithTimeout: async () => {
      return new Response(
        JSON.stringify({
          error: { message: "Rate limit exceeded for gpt-4o", type: "rate_limit_error" },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  assert.ok(res);
  assert.equal(res.status, 429);
  const data = await res.json();
  assert.equal(data.error.message, "Rate limit exceeded for gpt-4o");
});
