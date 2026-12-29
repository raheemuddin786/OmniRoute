import test from "node:test";
import assert from "node:assert/strict";

const { tryOrchestrateDispatch } = await import("../../open-sse/services/combo/dispatchPrelude.ts");

test("tryOrchestrateDispatch falls back across 3+ combo targets and succeeds without 502", async () => {
  const attemptedModels: string[] = [];

  const response = await tryOrchestrateDispatch({
    body: {
      messages: [{ role: "user", content: "Hello orchestrator" }],
    },
    combo: {
      id: "combo-orch-1",
      name: "orch-combo",
      strategy: "orchestrate",
      models: ["provider-a/model-1", "provider-b/model-2", "provider-c/model-3"],
    },
    config: {
      maxComboDepth: 3,
      maxRetries: 1,
      retryDelayMs: 0,
      trackMetrics: false,
    },
    strategy: "orchestrate",
    allCombos: [],
    handleSingleModelWithTimeout: async (_body: Record<string, unknown>, modelStr: string) => {
      attemptedModels.push(modelStr);
      if (modelStr === "provider-a/model-1") {
        return new Response(JSON.stringify({ error: { message: "model-1 unavailable" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      if (modelStr === "provider-b/model-2") {
        return new Response(JSON.stringify({ error: { message: "model-2 rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-orch-3",
          object: "chat.completion",
          model: modelStr,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Recovered on model-3" },
              finish_reason: "stop",
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    hiddenModelsByProvider: new Map(),
  });

  assert.ok(response, "Expected tryOrchestrateDispatch to return a Response");
  assert.equal(response.status, 200);
  assert.deepEqual(attemptedModels, [
    "provider-a/model-1",
    "provider-a/model-1",
    "provider-b/model-2",
    "provider-c/model-3",
  ]);

  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  assert.equal(json.choices?.[0]?.message?.content, "Recovered on model-3");
});
