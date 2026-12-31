import test from "node:test";
import assert from "node:assert/strict";
import { planDag, TierUnavailableError } from "../../src/lib/orchestrator/dagPlanner.ts";
import { comboRuntimeConfigSchema } from "../../src/shared/validation/schemas/combo.ts";
import { tryOrchestrateDispatch } from "../../open-sse/services/combo/dispatchPrelude.ts";

const noopLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as never;

test("comboRuntimeConfigSchema accepts valid orchestratorTiers, orchestratorDynamic, and orchestratorShadow", () => {
  const parsed = comboRuntimeConfigSchema.parse({
    orchestratorDynamic: true,
    orchestratorShadow: false,
    orchestratorTiers: {
      basic: "openai/gpt-4o-mini",
      coding: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
      reasoning: "anthropic/claude-opus-4-5",
    },
  });

  assert.equal(parsed.orchestratorDynamic, true);
  assert.equal(parsed.orchestratorShadow, false);
  assert.deepEqual(parsed.orchestratorTiers, {
    basic: "openai/gpt-4o-mini",
    coding: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
    reasoning: "anthropic/claude-opus-4-5",
  });
});

test("comboRuntimeConfigSchema rejects empty orchestratorTiers entries", () => {
  assert.throws(() =>
    comboRuntimeConfigSchema.parse({
      orchestratorTiers: {
        basic: "",
      },
    })
  );
  assert.throws(() =>
    comboRuntimeConfigSchema.parse({
      orchestratorTiers: {
        coding: [],
      },
    })
  );
});

test("planDag with pinned orchestratorTiers uses only pinned tier models and ignores wildcard pool", () => {
  const wildcardPool = [
    "openrouter/~recursive/flint-latest:free",
    "cohere/command-a-reasoning-08-2025",
    "google/gemini-3.8-flash",
    "anthropic/claude-sonnet-4-5",
    "openai/gpt-4o-mini",
  ];

  const routed: Array<{ tier: string; model: string }> = [];
  const tasks = planDag({
    messages: [{ role: "user", content: "Hello, summarize this short note." }],
    tiers: {
      basic: "openai/gpt-4o-mini",
      coding: "anthropic/claude-sonnet-4-5",
      reasoning: "anthropic/claude-sonnet-4-5",
    },
    modelCandidates: wildcardPool,
    knownModels: wildcardPool,
    onRoute: (d) => routed.push({ tier: d.tier, model: d.model }),
  });

  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.preferredModel, "openai/gpt-4o-mini");
  assert.equal(tasks[0]?.fallbackModel, undefined);
  assert.deepEqual(routed, [{ tier: "basic", model: "openai/gpt-4o-mini" }]);
});

test("planDag with pinned orchestratorTiers throws TierUnavailableError if pinned model is not healthy", () => {
  assert.throws(
    () =>
      planDag({
        messages: [{ role: "user", content: "Hello" }],
        tiers: {
          basic: "openai/gpt-4o-mini",
        },
        modelCandidates: ["google/gemini-3.8-flash"],
        knownModels: ["openai/gpt-4o-mini", "google/gemini-3.8-flash"],
      }),
    TierUnavailableError
  );
});

test("tryOrchestrateDispatch (I5/I6): pinned orchestratorTiers prevents wildcard/free-pool thrash and routes complex debug prompt to reasoning tier", async () => {
  const dispatchedModels: string[] = [];
  const combo = {
    name: "smart-orchestrate",
    strategy: "orchestrate",
    models: [
      "google/gemini-3.8-flash",
      "openrouter/~recursive/flint-latest:free",
      "openai/gpt-4o-mini",
      "anthropic/claude-sonnet-4-5",
      "anthropic/claude-opus-4-5",
    ],
    config: {
      orchestratorTiers: {
        basic: "openai/gpt-4o-mini",
        coding: "anthropic/claude-sonnet-4-5",
        reasoning: "anthropic/claude-opus-4-5",
      },
    },
  };

  const longDebugPrompt =
    "Fix this intermittent race condition and memory leak bug in our distributed cache invalidation pipeline. " +
    "When multiple nodes receive concurrent invalidation events under high load, stale entries persist and cause 503 errors. " +
    "Analyze the root cause, trace the concurrency ordering across the event loop, and provide a complete fix with invariants. " +
    "Additional context: " +
    "x".repeat(250);

  const response = await tryOrchestrateDispatch({
    body: {
      model: "smart-orchestrate",
      messages: [{ role: "user", content: longDebugPrompt }],
    },
    combo,
    config: { maxComboDepth: 3 } as never,
    strategy: "orchestrate",
    allCombos: [combo],
    handleSingleModelWithTimeout: async (subBody: { model?: string }) => {
      if (subBody?.model) {
        dispatchedModels.push(subBody.model);
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-pinned-tier",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Root cause identified and fixed." },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    log: noopLog,
    hiddenModelsByProvider: new Map(),
  });

  assert.ok(response, "expected a Response from tryOrchestrateDispatch");
  assert.equal(response.status, 200);
  assert.deepEqual(dispatchedModels, ["anthropic/claude-opus-4-5"]);
  assert.equal(dispatchedModels.includes("google/gemini-3.8-flash"), false);
  assert.equal(dispatchedModels.includes("openrouter/~recursive/flint-latest:free"), false);
});
