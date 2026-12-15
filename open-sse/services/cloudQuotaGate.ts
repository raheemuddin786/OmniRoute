import { getModelQuotaPolicy, type ModelQuotaPolicy } from "./quotaModelsConfig.ts";

export interface QuotaGateDecision {
  allowed: boolean;
  reason?: string;
  retryAfterMs?: number;
  softCapWarning?: boolean;
  policy: ModelQuotaPolicy;
}

interface ProviderModelWindow {
  minuteTimestamps: number[];
  dayTimestamps: number[];
  dayTokens: number;
  dayKey: string;
  lastRequestAt: number;
  consecutive429s: number;
  circuitOpenUntil: number;
}

const windows = new Map<string, ProviderModelWindow>();
const inflightCoalesce = new Map<string, Promise<unknown>>();

function getDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function getOrCreateWindow(key: string, nowMs: number): ProviderModelWindow {
  const dayKey = getDayKey(nowMs);
  let w = windows.get(key);
  if (!w) {
    w = {
      minuteTimestamps: [],
      dayTimestamps: [],
      dayTokens: 0,
      dayKey,
      lastRequestAt: 0,
      consecutive429s: 0,
      circuitOpenUntil: 0,
    };
    windows.set(key, w);
  }
  if (w.dayKey !== dayKey) {
    w.dayKey = dayKey;
    w.dayTimestamps = [];
    w.dayTokens = 0;
  }
  // Prune minute window (> 60s)
  const cutoff = nowMs - 60_000;
  w.minuteTimestamps = w.minuteTimestamps.filter((ts) => ts > cutoff);
  return w;
}

export function resetCloudQuotaGateState(): void {
  windows.clear();
  inflightCoalesce.clear();
  passiveHealthMap.clear();
  recentCompleted.clear();
}

export function checkCloudQuotaGate(
  provider: string,
  model: string,
  options?: {
    isPing?: boolean;
    isAutomatedProbe?: boolean;
    connectionId?: string | null;
    estimatedTokensIn?: number;
    nowMs?: number;
  }
): QuotaGateDecision {
  const nowMs = options?.nowMs ?? Date.now();
  const policy = getModelQuotaPolicy(provider, model);
  const isAutomated =
    options?.isAutomatedProbe !== undefined
      ? options.isAutomatedProbe
      : Boolean(options?.isPing || model === "connection-test" || model === "model-sync");

  if (isAutomated && !policy.allowPings) {
    return {
      allowed: false,
      reason: `Automated probe disabled by quota policy for ${policy.quota_class} (${provider}/${model})`,
      retryAfterMs: 60_000,
      policy,
    };
  }

  const key = `${provider.toLowerCase()}::${model.toLowerCase()}::${(options?.connectionId || "default").toLowerCase()}`;
  const w = getOrCreateWindow(key, nowMs);

  if (w.circuitOpenUntil > nowMs) {
    return {
      allowed: false,
      reason: `429 circuit breaker open for ${provider}/${model}`,
      retryAfterMs: w.circuitOpenUntil - nowMs,
      policy,
    };
  }

  if (policy.minIntervalMs > 0 && w.lastRequestAt > 0) {
    const elapsed = nowMs - w.lastRequestAt;
    if (elapsed < policy.minIntervalMs) {
      return {
        allowed: false,
        reason: `minIntervalMs (${policy.minIntervalMs}ms) not elapsed for ${provider}/${model}`,
        retryAfterMs: policy.minIntervalMs - elapsed,
        policy,
      };
    }
  }

  if (w.minuteTimestamps.length >= policy.requestsPerMin) {
    const oldest = w.minuteTimestamps[0] ?? nowMs;
    return {
      allowed: false,
      reason: `requestsPerMin (${policy.requestsPerMin}) exceeded for ${provider}/${model}`,
      retryAfterMs: Math.max(1000, oldest + 60_000 - nowMs),
      policy,
    };
  }

  let softCapWarning = false;
  if (w.dayTimestamps.length >= policy.requestsPerDay) {
    if ((policy as { softCaps?: boolean }).softCaps) {
      softCapWarning = true;
      console.warn(
        `[CloudQuotaGate] Soft cap requestsPerDay (${policy.requestsPerDay}) reached for ${provider}/${model}`
      );
    } else {
      return {
        allowed: false,
        reason: `requestsPerDay (${policy.requestsPerDay}) exceeded for ${provider}/${model}`,
        retryAfterMs: 3600_000,
        policy,
      };
    }
  }

  const estTokens = Math.max(0, options?.estimatedTokensIn ?? 0);
  if (estTokens > 0 && w.dayTokens + estTokens > policy.tokensPerDay) {
    if ((policy as { softCaps?: boolean }).softCaps) {
      softCapWarning = true;
      console.warn(
        `[CloudQuotaGate] Soft cap tokensPerDay (${policy.tokensPerDay}) reached for ${provider}/${model}`
      );
    } else {
      return {
        allowed: false,
        reason: `tokensPerDay (${policy.tokensPerDay}) exceeded for ${provider}/${model}`,
        retryAfterMs: 3600_000,
        policy,
      };
    }
  }

  // Record admission
  w.minuteTimestamps.push(nowMs);
  w.dayTimestamps.push(nowMs);
  w.dayTokens += estTokens;
  w.lastRequestAt = nowMs;

  return { allowed: true, softCapWarning, policy };
}

export function recordCloudQuotaOutcome(
  provider: string,
  model: string,
  status: number,
  retryAfterHeader?: string | null,
  nowMs: number = Date.now(),
  connectionId?: string | null
): void {
  const key = model.includes("::")
    ? `${provider.toLowerCase()}::${model.toLowerCase()}`
    : `${provider.toLowerCase()}::${model.toLowerCase()}::${connectionId || "default"}`;
  const w = getOrCreateWindow(key, nowMs);
  const policy = getModelQuotaPolicy(provider, model);

  if (status === 429) {
    w.consecutive429s += 1;
    let backoffMs = policy.backoffBaseMs * Math.pow(2, Math.min(w.consecutive429s - 1, 5));
    // Add jitter (0-25%)
    backoffMs += Math.floor(backoffMs * 0.25 * Math.random());

    if (retryAfterHeader) {
      const parsedSec = Number(retryAfterHeader);
      if (!Number.isNaN(parsedSec) && parsedSec > 0) {
        backoffMs = Math.max(backoffMs, parsedSec * 1000);
      }
    }

    if (w.consecutive429s >= 2) {
      w.circuitOpenUntil = nowMs + backoffMs;
    }
  } else if (status >= 200 && status < 400) {
    w.consecutive429s = 0;
    w.circuitOpenUntil = 0;
  }
}

export async function coalesceInflightRequest<T>(
  coalesceKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const existing = inflightCoalesce.get(coalesceKey) as Promise<T> | undefined;
  if (existing) return existing;

  const promise = fn().finally(() => {
    inflightCoalesce.delete(coalesceKey);
  });
  inflightCoalesce.set(coalesceKey, promise);
  return promise;
}

// ============================================================================
// A2. Passive Health State (updated ONLY from real request outcomes)
// ============================================================================
export type PassiveHealthStatus = "available" | "degraded" | "exhausted" | "auth_expired";

export interface PassiveModelHealth {
  status: PassiveHealthStatus;
  cooldownUntil: number;
  lastSuccess: number | null;
  lastRealError: string | null;
}

const passiveHealthMap = new Map<string, PassiveModelHealth>();

export function getPassiveModelHealth(
  provider: string,
  model: string,
  nowMs: number = Date.now()
): PassiveModelHealth {
  const key = `${provider.toLowerCase()}::${model.toLowerCase()}`;
  const existing = passiveHealthMap.get(key);
  if (!existing) {
    return {
      status: "available",
      cooldownUntil: 0,
      lastSuccess: null,
      lastRealError: null,
    };
  }
  if (
    existing.status === "exhausted" &&
    existing.cooldownUntil > 0 &&
    nowMs >= existing.cooldownUntil
  ) {
    const recovered: PassiveModelHealth = {
      status: "available",
      cooldownUntil: 0,
      lastSuccess: existing.lastSuccess,
      lastRealError: existing.lastRealError,
    };
    passiveHealthMap.set(key, recovered);
    return recovered;
  }
  return existing;
}

export function recordPassiveModelHealth(
  provider: string,
  model: string,
  status: number,
  errorMsg?: string | null,
  cooldownMs = 60_000,
  nowMs = Date.now()
): void {
  const key = `${provider.toLowerCase()}::${model.toLowerCase()}`;
  const prev = getPassiveModelHealth(provider, model);
  if (status >= 200 && status < 400) {
    passiveHealthMap.set(key, {
      status: "available",
      cooldownUntil: 0,
      lastSuccess: nowMs,
      lastRealError: prev.lastRealError,
    });
  } else if (status === 401 || status === 403) {
    passiveHealthMap.set(key, {
      status: "auth_expired",
      cooldownUntil: nowMs + cooldownMs,
      lastSuccess: prev.lastSuccess,
      lastRealError: errorMsg || `HTTP ${status}`,
    });
  } else if (status === 429) {
    passiveHealthMap.set(key, {
      status: "exhausted",
      cooldownUntil: nowMs + cooldownMs,
      lastSuccess: prev.lastSuccess,
      lastRealError: errorMsg || "HTTP 429",
    });
  } else if (status >= 500) {
    passiveHealthMap.set(key, {
      status: "degraded",
      cooldownUntil: nowMs + Math.min(cooldownMs, 30_000),
      lastSuccess: prev.lastSuccess,
      lastRealError: errorMsg || `HTTP ${status}`,
    });
  }
}

// ============================================================================
// A3. Local Probe Responder (streaming & non-streaming, never for real prompts)
// ============================================================================
export function isProbeSignature(model: string, isAutomatedProbe?: boolean): boolean {
  return Boolean(isAutomatedProbe || model === "connection-test" || model === "model-sync");
}

export function getProviderAggregateHealth(
  provider: string,
  nowMs: number = Date.now()
): PassiveModelHealth {
  const prefix = `${provider.toLowerCase()}::`;
  const severity: Record<PassiveHealthStatus, number> = {
    available: 0,
    degraded: 1,
    exhausted: 2,
    auth_expired: 3,
  };
  let worst: PassiveModelHealth = {
    status: "available",
    cooldownUntil: 0,
    lastSuccess: null,
    lastRealError: null,
  };
  for (const [key] of passiveHealthMap.entries()) {
    if (!key.startsWith(prefix)) continue;
    const modelName = key.slice(prefix.length);
    if (modelName === "connection-test" || modelName === "model-sync") continue;
    const h = getPassiveModelHealth(provider, modelName, nowMs);
    if (severity[h.status] > severity[worst.status]) {
      worst = h;
    }
  }
  return worst;
}

export function buildLocalProbeResponse(
  provider: string,
  model: string,
  stream: boolean
): Response {
  const health = isProbeSignature(model)
    ? getProviderAggregateHealth(provider)
    : getPassiveModelHealth(provider, model);
  console.log(
    `[CloudQuotaGate] Answering local probe for ${provider}/${model} from passive health (${health.status}), 0 upstream calls.`
  );
  if (model === "model-sync") {
    return new Response(
      JSON.stringify({
        object: "list",
        data: [],
        passive_health: health,
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-omniroute-probe": "local-passive-health",
        },
      }
    );
  }
  if (health.status === "auth_expired") {
    return new Response(
      JSON.stringify({
        error: {
          message: `Cached passive health: auth_expired (${health.lastRealError || "401/403"})`,
          type: "authentication_error",
          code: "auth_expired",
        },
        passive_health: health,
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json",
          "x-omniroute-probe": "local-passive-health",
        },
      }
    );
  }
  if (health.status === "exhausted") {
    const retrySec = Math.max(1, Math.ceil((health.cooldownUntil - Date.now()) / 1000));
    return new Response(
      JSON.stringify({
        error: {
          message: `Cached passive health: exhausted (${health.lastRealError || "429"})`,
          type: "rate_limit_error",
          code: "quota_exhausted",
        },
        passive_health: health,
      }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(retrySec),
          "x-omniroute-probe": "local-passive-health",
        },
      }
    );
  }
  if (stream) {
    const sse =
      `data: ${JSON.stringify({ id: "probe-local", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\n` +
      `data: [DONE]\n\n`;
    return new Response(sse, {
      status: 200,
      headers: { "content-type": "text/event-stream", "x-omniroute-probe": "local-passive-health" },
    });
  }
  return new Response(
    JSON.stringify({
      id: "probe-local",
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      passive_health: health,
    }),
    {
      status: 200,
      headers: { "content-type": "application/json", "x-omniroute-probe": "local-passive-health" },
    }
  );
}

// ============================================================================
// A7. Non-Critical Routing (opt-in fallback for real chats, logged)
// ============================================================================
export function resolveNonCriticalRoute(
  provider: string,
  model: string,
  options?: {
    isNonCritical?: boolean;
    nonCriticalModel?: string;
    enableFallback?: boolean;
    fallbackModel?: string;
  }
): { provider: string; model: string; switched: boolean; reason?: string } {
  if (options?.isNonCritical && options?.nonCriticalModel) {
    console.log(
      `[CloudQuotaGate] Non-critical task routed from ${provider}/${model} to ${options.nonCriticalModel}`
    );
    return {
      provider,
      model: options.nonCriticalModel,
      switched: true,
      reason: "non_critical_task",
    };
  }
  if (options?.enableFallback && options?.fallbackModel) {
    const health = getPassiveModelHealth(provider, model);
    if (health.status === "exhausted") {
      console.log(
        `[CloudQuotaGate] Opt-in fallback triggered for ${provider}/${model} -> ${options.fallbackModel}`
      );
      return { provider, model: options.fallbackModel, switched: true, reason: "opt_in_fallback" };
    }
  }
  return { provider, model, switched: false };
}

// ============================================================================
// Client Retry Dedup (in-flight + just-completed within TTL)
// ============================================================================
const recentCompleted = new Map<string, { value: unknown; expiresAt: number }>();

export async function attachOrCoalesceRequest<T>(
  key: string,
  fn: () => Promise<T>,
  ttlMs = 10_000,
  nowMs = Date.now()
): Promise<T> {
  const cached = recentCompleted.get(key);
  if (cached && cached.expiresAt > nowMs) {
    return cached.value as T;
  }
  return coalesceInflightRequest(key, async () => {
    const res = await fn();
    recentCompleted.set(key, { value: res, expiresAt: Date.now() + ttlMs });
    return res;
  });
}

export function recordUpstreamOutcome(
  provider: string,
  model: string,
  connectionId: string | null | undefined,
  status: number | null,
  retryAfterHeader?: string | null,
  error?: unknown,
  clientAborted?: boolean,
  nowMs: number = Date.now()
): void {
  if (clientAborted) return;
  const effectiveStatus = status ?? 599;
  const scopedModel = connectionId ? `${model}::${connectionId}` : model;
  const parsedSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const cooldownMs = !Number.isNaN(parsedSec) && parsedSec > 0 ? parsedSec * 1000 : 60_000;
  const errMsg =
    effectiveStatus >= 400
      ? error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : `HTTP ${effectiveStatus}`
      : null;
  recordPassiveModelHealth(provider, scopedModel, effectiveStatus, errMsg, cooldownMs, nowMs);
  recordCloudQuotaOutcome(
    provider,
    `${model}::${connectionId || "default"}`,
    effectiveStatus,
    retryAfterHeader,
    nowMs
  );
}

// ============================================================================
// TASK B.1 & B.2: 429 Classification & Per-Connection FIFO Queue
// ============================================================================
export type RateLimitClass = "burst" | "window_exhausted";

export function classify429(
  retryAfterHeader?: string | null,
  errorMsg?: string | null
): RateLimitClass {
  const parsedSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  if (!Number.isNaN(parsedSec) && parsedSec > 60) return "window_exhausted";
  if (errorMsg && /usage limit|message limit|window|resets/i.test(errorMsg))
    return "window_exhausted";
  return "burst";
}

interface ConnectionQueueState {
  active: number;
  lastDispatchAt: number;
  waiters: Array<() => void>;
}

const connectionQueues = new Map<string, ConnectionQueueState>();

export async function acquireConnectionSlot(
  provider: string,
  model: string,
  connectionId: string | null | undefined,
  options?: { maxConcurrent?: number; minIntervalMs?: number; maxWaitMs?: number }
): Promise<{ acquired: boolean; release: () => void; retryAfterMs?: number }> {
  const policy = getModelQuotaPolicy(provider, model);
  const maxConcurrent =
    options?.maxConcurrent ?? (policy as { maxConcurrent?: number }).maxConcurrent ?? 1;
  const minIntervalMs = options?.minIntervalMs ?? policy.minIntervalMs ?? 0;
  const maxWaitMs = options?.maxWaitMs ?? (policy as { maxWaitMs?: number }).maxWaitMs ?? 30_000;
  const key = `${provider.toLowerCase()}::${(connectionId || "default").toLowerCase()}`;

  let q = connectionQueues.get(key);
  if (!q) {
    q = { active: 0, lastDispatchAt: 0, waiters: [] };
    connectionQueues.set(key, q);
  }

  const startWait = Date.now();
  while (q.active >= maxConcurrent) {
    const waited = Date.now() - startWait;
    if (waited >= maxWaitMs) {
      return { acquired: false, release: () => {}, retryAfterMs: Math.max(1000, minIntervalMs) };
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(
        () => {
          const idx = q!.waiters.indexOf(onWake);
          if (idx >= 0) q!.waiters.splice(idx, 1);
          resolve();
        },
        Math.min(250, maxWaitMs - waited)
      );
      const onWake = () => {
        clearTimeout(timer);
        resolve();
      };
      q!.waiters.push(onWake);
    });
  }

  // Enforce min spacing with 0-25% jitter
  const elapsed = Date.now() - q.lastDispatchAt;
  const jitter = Math.floor(minIntervalMs * 0.25 * Math.random());
  const neededWait = minIntervalMs + jitter - elapsed;
  if (neededWait > 0) {
    if (Date.now() - startWait + neededWait > maxWaitMs) {
      return { acquired: false, release: () => {}, retryAfterMs: neededWait };
    }
    await new Promise((r) => setTimeout(r, neededWait));
  }

  q.active += 1;
  q.lastDispatchAt = Date.now();

  let released = false;
  return {
    acquired: true,
    release: () => {
      if (released) return;
      released = true;
      q!.active = Math.max(0, q!.active - 1);
      const next = q!.waiters.shift();
      if (next) next();
    },
  };
}

export function parseResetTimeMs(
  retryAfterHeader?: string | null,
  bodyText?: string | null,
  nowMs: number = Date.now()
): number | null {
  if (retryAfterHeader) {
    const sec = Number(retryAfterHeader);
    if (!Number.isNaN(sec) && sec > 0) return nowMs + sec * 1000;
    const dateMs = Date.parse(retryAfterHeader);
    if (!Number.isNaN(dateMs) && dateMs > nowMs) return dateMs;
  }
  if (bodyText) {
    const isoMatch = bodyText.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
    if (isoMatch) {
      const ms = Date.parse(isoMatch[0]);
      if (!Number.isNaN(ms) && ms > nowMs) return ms;
    }
    const epochMatch = bodyText.match(/"(?:reset|resetsAt|reset_at)"\s*:\s*(\d{10,13})/);
    if (epochMatch) {
      const raw = Number(epochMatch[1]);
      const ms = raw < 1e12 ? raw * 1000 : raw;
      if (ms > nowMs) return ms;
    }
  }
  return null;
}
