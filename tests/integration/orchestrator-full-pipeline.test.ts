import test from "node:test";
import assert from "node:assert/strict";

import {
  ROUTING_STRATEGY_VALUES,
  normalizeRoutingStrategy,
} from "../../src/shared/constants/routingStrategies.ts";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";
import { createComboRoutingHarness } from "./_comboRoutingHarness.ts";

test("orchestrate is registered as a first-class routing strategy", () => {
  assert.ok(
    (ROUTING_STRATEGY_VALUES as readonly string[]).includes("orchestrate"),
    "ROUTING_STRATEGY_VALUES must include 'orchestrate'"
  );
  assert.equal(normalizeRoutingStrategy("orchestrate"), "orchestrate");
});

test("tryOrchestrateDispatch skips non-orchestrate strategies", async () => {
  const result = await tryOrchestrateDispatch({
    body: { messages: [{ role: "user", content: "hello" }] },
    combo: { name: "test-combo", strategy: "priority", models: ["openai/gpt-4o-mini"] },
    config: {},
    strategy: "priority",
    allCombos: [],
    handleSingleModelWithTimeout: async () => new Response("ok"),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    hiddenModelsByProvider: {},
  });
  assert.equal(result, null);
});

test("orchestrate combo dispatches through full routing pipeline using combo targets", async () => {
  const h = await createComboRoutingHarness("orchestrator-full-pipeline");
  try {
    await h.seedConnection("openai", "sk-openai-orch-1");
    await h.combosDb.createCombo({
      name: "orch-combo",
      strategy: "orchestrate",
      models: ["openai/gpt-4o-mini"],
    });

    h.installRecordingFetch(() => h.buildOpenAIResponse("orchestrated ok"));

    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "orch-combo",
        stream: false,
        messages: [{ role: "user", content: "Summarize this request" }],
      }),
    });
    const res = await h.handleChat(req);

    assert.equal(res.status, 200);
    assert.ok(h.calls.length >= 1, "expected at least one upstream dispatch");
    assert.equal(h.calls[0].provider, "openai");
    assert.equal(h.calls[0].model, "gpt-4o-mini");
  } finally {
    await h.cleanup();
  }
});
