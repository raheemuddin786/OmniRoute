import type { StepResponse } from "./types.ts";

export type AdaptAction = "advance" | "retry_same" | "escalate_model" | "abort";

export interface AdaptDecision {
  action: AdaptAction;
  reason: string;
}

/**
 * Inspects a model step response and decides whether to advance the DAG,
 * retry on the same model, escalate to a fallback model, or abort.
 */
export function inspectAndAdapt(
  response: StepResponse,
  attempt: number,
  maxRetries: number,
  hasFallbackModel: boolean
): AdaptDecision {
  if (
    response.ok &&
    !response.truncated &&
    (response.content.trim().length > 0 || (response.toolCalls?.length ?? 0) > 0)
  ) {
    return { action: "advance", reason: "valid_response" };
  }

  if (attempt >= maxRetries) {
    return hasFallbackModel
      ? { action: "escalate_model", reason: response.error ?? "max_retries_exceeded" }
      : { action: "abort", reason: response.error ?? "max_retries_exhausted" };
  }

  if (response.truncated || !response.ok) {
    if (response.error === "watchdog_timeout" && hasFallbackModel) {
      return { action: "escalate_model", reason: "watchdog_timeout" };
    }
    return hasFallbackModel && attempt >= 1
      ? {
          action: "escalate_model",
          reason: response.truncated ? "truncated_output" : (response.error ?? "upstream_error"),
        }
      : {
          action: "retry_same",
          reason: response.truncated ? "truncated_output" : (response.error ?? "transient_error"),
        };
  }

  return { action: "retry_same", reason: "empty_response" };
}
