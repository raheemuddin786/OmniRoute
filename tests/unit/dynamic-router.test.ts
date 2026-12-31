import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rankCandidates, type DynamicCandidate } from "../../src/lib/orchestrator/dynamicRouter.ts";

function makeCandidate(overrides: Partial<DynamicCandidate> = {}): DynamicCandidate {
  return {
    modelStr: "provider/model-a",
    costPer1MTokens: 1.0,
    contextLength: 128000,
    toolCalling: true,
    reasoning: false,
    canReadMedia: true,
    fitness: 0.9,
    ...overrides,
  };
}

describe("rankCandidates (dynamicRouter)", () => {
  it("ranks higher-fitness model before cheaper model when both pass QUALITY_BAR", () => {
    const cheaperLowerFitness = makeCandidate({
      modelStr: "provider/cheap-90",
      costPer1MTokens: 0.1,
      fitness: 0.9,
    });
    const pricierHigherFitness = makeCandidate({
      modelStr: "provider/strong-99",
      costPer1MTokens: 5.0,
      fitness: 0.99,
    });

    const ranked = rankCandidates([cheaperLowerFitness, pricierHigherFitness], {
      tier: "coding",
      hasTools: false,
      requiredTokens: 4000,
      struggling: false,
    });

    assert.deepEqual(
      ranked.map((c) => c.modelStr),
      ["provider/strong-99", "provider/cheap-90"]
    );
  });

  it("uses cost as secondary tie-breaker when fitness is equal", () => {
    const pricier = makeCandidate({
      modelStr: "provider/pricier",
      costPer1MTokens: 2.5,
      fitness: 0.95,
    });
    const cheaper = makeCandidate({
      modelStr: "provider/cheaper",
      costPer1MTokens: 0.5,
      fitness: 0.95,
    });

    const ranked = rankCandidates([pricier, cheaper], {
      tier: "reasoning",
      hasTools: false,
      requiredTokens: 4000,
      struggling: false,
    });

    assert.deepEqual(
      ranked.map((c) => c.modelStr),
      ["provider/cheaper", "provider/pricier"]
    );
  });

  it("uses modelStr as deterministic tie-breaker when fitness and cost are equal", () => {
    const modelB = makeCandidate({
      modelStr: "provider/b",
      costPer1MTokens: 1.0,
      fitness: 0.95,
    });
    const modelA = makeCandidate({
      modelStr: "provider/a",
      costPer1MTokens: 1.0,
      fitness: 0.95,
    });

    const ranked = rankCandidates([modelB, modelA], {
      tier: "basic",
      hasTools: false,
      requiredTokens: 4000,
      struggling: false,
    });

    assert.deepEqual(
      ranked.map((c) => c.modelStr),
      ["provider/a", "provider/b"]
    );
  });
});
