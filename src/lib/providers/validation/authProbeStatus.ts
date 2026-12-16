export function evaluateAuthProbeStatus(response: { status: number; ok: boolean }): {
  valid: boolean;
  error: string | null;
  statusCode?: number;
  warning?: string;
} {
  if (response.status === 401 || response.status === 403) {
    return { valid: false, error: "Invalid API key" };
  }

  if (response.status === 402) {
    return {
      valid: true,
      error: null,
      statusCode: 402,
      warning: "402 Payment Required — API key is valid (insufficient credits)",
    };
  }

  if (
    response.ok ||
    response.status === 400 ||
    response.status === 422 ||
    response.status === 429
  ) {
    return { valid: true, error: null };
  }

  if (response.status >= 500) {
    return { valid: false, error: `Provider unavailable (${response.status})` };
  }

  return { valid: false, error: `Validation failed: ${response.status}` };
}
