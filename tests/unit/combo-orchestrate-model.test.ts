import test from "node:test";
import assert from "node:assert/strict";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";
import { DEFAULT_ORCHESTRATOR_STRATEGY } from "../../open-sse/config/constants.ts";

test("tryOrchestrateDispatch: resolves wildcard combo targets to concrete models instead of 'orchestrate'", async () => {
  const calledModels: string[] = [];

  const combo = {
    name: "orch-wildcard",
    strategy: "orchestrate",
    models: ["openai/*"],
  };

  const response = await tryOrchestrateDispatch({
    body: {
      model: "orch-wildcard",
      messages: [{ role: "user", content: "Summarize this." }],
    },
    combo,
    config: { maxComboDepth: 3 } as never,
    strategy: "orchestrate",
    allCombos: [combo],
    handleSingleModelWithTimeout: async (_stepBody, model) => {
      calledModels.push(model);
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    } as never,
    hiddenModelsByProvider: new Map(),
  });

  assert.ok(response, "expected a Response from tryOrchestrateDispatch");
  assert.equal(response.status, 200);
  assert.ok(calledModels.length > 0, "expected at least one model call");
  for (const model of calledModels) {
    assert.notEqual(model, "orchestrate", "must not dispatch with strategy name 'orchestrate'");
    assert.ok(model.startsWith("openai/"), `expected concrete openai/* model, got ${model}`);
  }
});

test("tryOrchestrateDispatch: falls back to DEFAULT_ORCHESTRATOR_STRATEGY when no concrete targets exist", async () => {
  const calledModels: string[] = [];

  const combo = {
    name: "orch-empty",
    strategy: "orchestrate",
    models: [],
  };

  const response = await tryOrchestrateDispatch({
    body: {
      model: "orch-empty",
      messages: [{ role: "user", content: "Hello" }],
    },
    combo,
    config: { maxComboDepth: 3 } as never,
    strategy: "orchestrate",
    allCombos: [combo],
    handleSingleModelWithTimeout: async (_stepBody, model) => {
      calledModels.push(model);
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    } as never,
    hiddenModelsByProvider: new Map(),
  });

  assert.ok(response, "expected a Response from tryOrchestrateDispatch");
  assert.equal(response.status, 200);
  assert.ok(calledModels.length > 0, "expected at least one model call");
  assert.equal(calledModels[0], DEFAULT_ORCHESTRATOR_STRATEGY);
});
