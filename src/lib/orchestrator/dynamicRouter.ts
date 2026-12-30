/**
 * Dynamic model selection: keep the models that can do the request, keep those strong
 * enough for the task, then take the cheapest. No manually configured model list.
 */
export interface DynamicCandidate {
  modelStr: string;
  costPer1MTokens: number;
  contextLength: number | null;
  toolCalling: boolean;
  reasoning: boolean;
  canReadMedia: boolean;
  /** Task fitness 0..1 for this request's tier. */
  fitness: number;
}

export interface DynamicNeeds {
  tier: "basic" | "coding" | "reasoning";
  hasTools: boolean;
  /** Estimated input tokens plus the output to reserve. */
  requiredTokens: number;
  /** The current model is failing: prefer strength over price. */
  struggling: boolean;
}

/** How close to the best eligible fitness a model must be to qualify. */
const QUALITY_BAR = { basic: 0, coding: 0.9, reasoning: 0.95 } as const;

/** Returns qualifying candidates, best choice first. Empty means nothing can serve the request. */
export function rankCandidates(
  candidates: DynamicCandidate[],
  needs: DynamicNeeds
): DynamicCandidate[] {
  let eligible = candidates.filter(
    (c) =>
      c.canReadMedia &&
      (!needs.hasTools || c.toolCalling) &&
      // Unknown context size is not trusted with any request.
      c.contextLength !== null &&
      c.contextLength >= needs.requiredTokens
  );
  if (needs.tier === "reasoning") {
    const reasoners = eligible.filter((c) => c.reasoning);
    if (reasoners.length > 0) eligible = reasoners;
  }
  const best = eligible.reduce((max, c) => Math.max(max, c.fitness), 0);
  return eligible
    .filter((c) => c.fitness >= best * QUALITY_BAR[needs.tier])
    .sort((a, b) =>
      needs.struggling
        ? b.fitness - a.fitness || a.costPer1MTokens - b.costPer1MTokens
        : a.costPer1MTokens - b.costPer1MTokens ||
          b.fitness - a.fitness ||
          a.modelStr.localeCompare(b.modelStr)
    );
}

/** Rough input size; inline base64 media is not counted as text. */
export function estimateRequestTokens(body: Record<string, unknown>): number {
  const text = JSON.stringify([body.system, body.messages, body.tools], (key, value) =>
    typeof value === "string" && (value.startsWith("data:") || key === "data") ? "" : value
  );
  return Math.ceil(text.length / 4);
}
