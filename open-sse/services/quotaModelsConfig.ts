import fs from "fs";
import path from "path";

export type QuotaClass =
  "special_claude_web" | "special_cloud_web" | "api_key" | "standard" | "local";

export interface ModelQuotaPolicy {
  id: string;
  provider: string;
  quota_class: QuotaClass;
  requestsPerMin: number;
  requestsPerDay: number;
  windowMinutes?: number;
  weeklyCap?: number;
  tokensPerDay: number;
  minIntervalMs: number;
  maxRetries: number;
  backoffBaseMs: number;
  maxThinkingBudget?: number;
  fallbackModel?: string;
  allowPings: boolean;
  allowPolling: boolean;
}

export interface QuotaModelsConfig {
  version: number;
  defaults: Record<QuotaClass, Omit<ModelQuotaPolicy, "id" | "provider">>;
  models: ModelQuotaPolicy[];
}

const FALLBACK_DEFAULTS: QuotaModelsConfig["defaults"] = {
  special_claude_web: {
    quota_class: "special_claude_web",
    requestsPerMin: 8,
    requestsPerDay: 110,
    tokensPerDay: 1_500_000,
    minIntervalMs: 2000,
    maxRetries: 1,
    backoffBaseMs: 3000,
    allowPings: false,
    allowPolling: false,
  },
  special_cloud_web: {
    quota_class: "special_cloud_web",
    requestsPerMin: 12,
    requestsPerDay: 400,
    tokensPerDay: 2_000_000,
    minIntervalMs: 1500,
    maxRetries: 2,
    backoffBaseMs: 2000,
    allowPings: false,
    allowPolling: false,
  },
  api_key: {
    quota_class: "api_key",
    requestsPerMin: 60,
    requestsPerDay: 5000,
    tokensPerDay: 20_000_000,
    minIntervalMs: 100,
    maxRetries: 3,
    backoffBaseMs: 1000,
    allowPings: true,
    allowPolling: true,
  },
  standard: {
    quota_class: "standard",
    requestsPerMin: 60,
    requestsPerDay: 5000,
    tokensPerDay: 20_000_000,
    minIntervalMs: 100,
    maxRetries: 3,
    backoffBaseMs: 1000,
    allowPings: true,
    allowPolling: true,
  },
  local: {
    quota_class: "local",
    requestsPerMin: 600,
    requestsPerDay: 100_000,
    tokensPerDay: 500_000_000,
    minIntervalMs: 0,
    maxRetries: 1,
    backoffBaseMs: 250,
    allowPings: true,
    allowPolling: true,
  },
};

let cachedConfig: QuotaModelsConfig | null = null;

export function resetQuotaModelsConfigCache(): void {
  cachedConfig = null;
}

export function loadQuotaModelsConfig(configPath?: string): QuotaModelsConfig {
  if (cachedConfig && !configPath) return cachedConfig;

  const resolvedPath = configPath || path.resolve(process.cwd(), "config", "quota_models.json");

  let parsed: Partial<QuotaModelsConfig> = {};
  try {
    if (fs.existsSync(resolvedPath)) {
      const raw = fs.readFileSync(resolvedPath, "utf8");
      parsed = JSON.parse(raw) as Partial<QuotaModelsConfig>;
    }
  } catch {
    // Fall back to safe defaults if config is unreadable or malformed
    parsed = {};
  }

  const defaults: QuotaModelsConfig["defaults"] = {
    special_claude_web: {
      ...FALLBACK_DEFAULTS.special_cloud_web,
      quota_class: "special_claude_web",
      ...(parsed.defaults?.special_claude_web || {}),
    },
    special_cloud_web: {
      ...FALLBACK_DEFAULTS.special_cloud_web,
      ...(parsed.defaults?.special_cloud_web || {}),
    },
    api_key: {
      ...FALLBACK_DEFAULTS.standard,
      quota_class: "api_key",
      ...(parsed.defaults?.api_key || {}),
    },
    standard: { ...FALLBACK_DEFAULTS.standard, ...(parsed.defaults?.standard || {}) },
    local: { ...FALLBACK_DEFAULTS.local, ...(parsed.defaults?.local || {}) },
  };

  const models: ModelQuotaPolicy[] = Array.isArray(parsed.models)
    ? parsed.models
        .filter((m): m is ModelQuotaPolicy =>
          Boolean(m && typeof m.id === "string" && typeof m.provider === "string")
        )
        .map((m) => {
          const qc: QuotaClass =
            m.quota_class === "special_claude_web" ||
            m.quota_class === "special_cloud_web" ||
            m.quota_class === "api_key" ||
            m.quota_class === "local"
              ? m.quota_class
              : "standard";
          const base = defaults[qc];
          return {
            ...base,
            ...m,
            quota_class: qc,
            requestsPerMin: Math.max(1, Number(m.requestsPerMin ?? base.requestsPerMin)),
            requestsPerDay: Math.max(1, Number(m.requestsPerDay ?? base.requestsPerDay)),
            tokensPerDay: Math.max(1000, Number(m.tokensPerDay ?? base.tokensPerDay)),
            minIntervalMs: Math.max(0, Number(m.minIntervalMs ?? base.minIntervalMs)),
            maxRetries: Math.max(0, Number(m.maxRetries ?? base.maxRetries)),
            backoffBaseMs: Math.max(50, Number(m.backoffBaseMs ?? base.backoffBaseMs)),
            allowPings: typeof m.allowPings === "boolean" ? m.allowPings : base.allowPings,
            allowPolling: typeof m.allowPolling === "boolean" ? m.allowPolling : base.allowPolling,
          };
        })
    : [];

  const result: QuotaModelsConfig = {
    version: typeof parsed.version === "number" ? parsed.version : 1,
    defaults,
    models,
  };

  if (!configPath) cachedConfig = result;
  return result;
}

function wildcardMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

const WEB_PROVIDER_HINT_RE =
  /-web$|^(claude-web|chatgpt-web|gemini-web|grok-web|deepseek-web|perplexity-web|poe-web|kimi-web|zai-web|copilot-web|openrouter|kilocode)$/i;

export function getModelQuotaPolicy(
  provider: string,
  model: string,
  configPath?: string
): ModelQuotaPolicy {
  const cfg = loadQuotaModelsConfig(configPath);
  const fullId = `${provider}/${model}`;

  for (const entry of cfg.models) {
    if (
      entry.provider.toLowerCase() === provider.toLowerCase() &&
      (wildcardMatch(entry.id, fullId) || wildcardMatch(entry.id, model))
    ) {
      return entry;
    }
  }

  const inferredClass: QuotaClass =
    provider === "lc-aieng" || provider.startsWith("ollama-local")
      ? "local"
      : WEB_PROVIDER_HINT_RE.test(provider) || model.includes(":free")
        ? "special_cloud_web"
        : "standard";

  return {
    id: fullId,
    provider,
    ...cfg.defaults[inferredClass],
  };
}
