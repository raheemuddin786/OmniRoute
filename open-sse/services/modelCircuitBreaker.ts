// In-memory, per-process guard for OpenRouter 429s. No imports, so it is testable alone.
type Circuit = { failures: Map<string, number>; openUntil: number; probeUntil: number };

const circuits = new Map<string, Circuit>();
const freeQuota = new Map<string, number>(); // connectionId -> reset (epoch ms)

const env = (name: string, fallback: number) => Number(process.env[name]) || fallback;
const threshold = () => Math.max(1, env("OMNIROUTE_MODEL_BREAKER_THRESHOLD", 3));
// Sliding window: 90s (was 60s) to avoid tripping on brief bursts
const windowMs = () => Math.max(1000, env("OMNIROUTE_MODEL_BREAKER_WINDOW_MS", 90_000));
// Cooldown: 30s (was 60s) — shorter recovery so half-open probe fires sooner
const cooldownMs = () => Math.max(1000, env("OMNIROUTE_MODEL_BREAKER_COOLDOWN_MS", 30_000));
const keyOf = (provider: string, model: string) => `${provider}:${model}`;

export function recordModelCircuitFailure(
  provider: string,
  model: string,
  connectionId: string,
  isAccountQuota = false,
  now = Date.now()
): boolean {
  if (!provider || !model || !connectionId) return false;
  const key = keyOf(provider, model);
  const c = circuits.get(key) ?? { failures: new Map(), openUntil: 0, probeUntil: 0 };
  if (isAccountQuota) {
    c.probeUntil = 0; // says nothing about the model: release any probe
    return false;
  }
  for (const [id, at] of c.failures) if (now - at > windowMs()) c.failures.delete(id);
  c.failures.set(connectionId, now);
  const failedProbe = c.openUntil !== 0 && now >= c.openUntil;
  c.probeUntil = 0;
  const trip = failedProbe || c.failures.size >= threshold();
  if (trip) c.openUntil = now + cooldownMs();
  circuits.set(key, c);
  return trip;
}

/** Read-only: safe to call while filtering candidates. */
export function isModelCircuitOpen(provider: string, model: string, now = Date.now()): boolean {
  const c = circuits.get(keyOf(provider, model));
  return !!c && c.openUntil !== 0 && (now < c.openUntil || now < c.probeUntil);
}

/** Call only when a request is about to be sent. Claims the single half-open probe. */
export function tryAcquireModelDispatch(
  provider: string,
  model: string,
  now = Date.now()
): boolean {
  if (isModelCircuitOpen(provider, model, now)) return false;
  const c = circuits.get(keyOf(provider, model));
  if (c && c.openUntil !== 0) c.probeUntil = now + cooldownMs(); // expires if no result arrives
  return true;
}

export function recordModelCircuitSuccess(provider: string, model: string): void {
  circuits.delete(keyOf(provider, model));
}

export function freeQuotaResetAt(connectionId: string, model: string, now = Date.now()): number {
  if (!model.endsWith(":free")) return 0;
  const until = freeQuota.get(connectionId) ?? 0;
  return until > now ? until : 0;
}

/** X-RateLimit-Reset is epoch ms; fall back to the next UTC midnight. */
function parseDailyReset(headers: Headers, body: string, now: number): number {
  let raw: unknown = headers.get("x-ratelimit-reset");
  if (!raw) {
    try {
      raw = JSON.parse(body)?.error?.metadata?.headers?.["X-RateLimit-Reset"];
    } catch {
      raw = null;
    }
  }
  const at = Number(raw);
  if (Number.isFinite(at) && at > now && at - now <= 86_400_000) return at;
  return (Math.floor(now / 86_400_000) + 1) * 86_400_000;
}

export function recordUpstreamOutcome(
  provider: string,
  model: string,
  connectionId: string,
  status: number,
  headers: Headers,
  body: string,
  now = Date.now()
): void {
  if (status >= 200 && status < 300) return recordModelCircuitSuccess(provider, model);
  if (status !== 429) return;
  const daily = /free-models-per-day/i.test(body);
  if (daily) freeQuota.set(connectionId, parseDailyReset(headers, body, now));
  const accountLimit = daily || /free-models-per-min/i.test(body);
  recordModelCircuitFailure(provider, model, connectionId, accountLimit, now);
}

/** A local 429 when the request must not be sent, otherwise null. */
export function blockedDispatchResponse(
  provider: string,
  model: string,
  connectionId: string,
  now = Date.now()
): Response | null {
  const quotaUntil = freeQuotaResetAt(connectionId, model, now);
  if (!quotaUntil && tryAcquireModelDispatch(provider, model, now)) return null;
  const c = circuits.get(keyOf(provider, model));
  const until = quotaUntil || Math.max(c?.openUntil ?? 0, c?.probeUntil ?? 0);
  const message = quotaUntil
    ? "Blocked locally: free-models-per-day quota used up"
    : "Blocked locally: model cooling down after 429s";
  return new Response(JSON.stringify({ error: { code: 429, message } }), {
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": String(Math.max(1, Math.ceil((until - now) / 1000))),
      "x-should-retry": "false",
    },
  });
}

export function modelCircuitRetryAt(provider: string, model: string): number {
  const c = circuits.get(keyOf(provider, model));
  return c ? Math.max(c.openUntil, c.probeUntil) : 0;
}

export function resetModelCircuitState(): void {
  circuits.clear();
  freeQuota.clear();
}
