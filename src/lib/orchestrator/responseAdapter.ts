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
  hasFallbackModel: boolean,
  options?: { requiresToolCall?: boolean }
): AdaptDecision {
  const hasToolCalls =
    (response.toolCalls?.length ?? 0) > 0 || (response.tool_calls?.length ?? 0) > 0;

  if (
    options?.requiresToolCall &&
    response.ok &&
    !hasToolCalls &&
    response.content.trim().length < 80
  ) {
    if (hasFallbackModel) {
      return { action: "escalate_model", reason: "missing_tool_call" };
    }
    return attempt >= maxRetries
      ? { action: "abort", reason: "missing_tool_call" }
      : { action: "retry_same", reason: "missing_tool_call" };
  }

  if (response.ok && !response.truncated && (response.content.trim().length > 0 || hasToolCalls)) {
    return { action: "advance", reason: "valid_response" };
  }

  // Request-level errors (400/401) are not fixed by trying another model — abort fast.
  if (!response.ok && (response.errorStatus === 400 || response.errorStatus === 401)) {
    return { action: "abort", reason: `request_error_${response.errorStatus}` };
  }

  // 5xx, 429, circuit breaker: escalate if another candidate exists, else abort (no same-model retry).
  if (
    !response.ok &&
    (response.errorStatus === 503 ||
      response.errorStatus === 429 ||
      /circuit breaker/i.test(response.error ?? ""))
  ) {
    return hasFallbackModel
      ? { action: "escalate_model", reason: response.error ?? "provider_unavailable" }
      : { action: "abort", reason: response.error ?? "provider_unavailable_no_fallback" };
  }

  if (attempt >= maxRetries) {
    return hasFallbackModel
      ? { action: "escalate_model", reason: response.error ?? "max_retries_exceeded" }
      : { action: "abort", reason: response.error ?? "max_retries_exhausted" };
  }

  if (response.truncated || !response.ok) {
    if (response.error === "watchdog_timeout") {
      return hasFallbackModel
        ? { action: "escalate_model", reason: "watchdog_timeout" }
        : { action: "abort", reason: "watchdog_timeout" };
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
