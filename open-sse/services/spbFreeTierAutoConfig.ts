/**
 * Automated free-tier model discovery and capability classification for Smart Proxy Bridge & Combos.
 *
 * Sifts through active providers and free-tier catalog budgets (FREE_MODEL_BUDGETS) to automatically
 * populate and categorize free-tier candidates into:
 *   - Apex (Tier 1): Reasoning & coding capable free models
 *   - Resilient (Tier 2): Tool calling & high-throughput free models
 *   - Local (Tier 3): Ultra fast, low-latency, and local/edge free models
 */

import { FREE_MODEL_BUDGETS, grantsFreeAccess } from "../config/freeModelCatalog";
import { createRequire } from "node:module";
import type { TierSelectionMode } from "./tierTypes";
import { parseModel } from "./model";
import { getModelPricing } from "./providerCostData";
import { isCatalogFreeModel, isFreeModel } from "@/shared/utils/freeModels";
import { NOAUTH_PROVIDERS } from "@/shared/constants/providers";
import { getResolvedModelCapabilities } from "@/lib/modelCapabilities";

const lazyRequire = createRequire(import.meta.url);

/** Map of catalog free model budgets by lowercase slug (`provider/modelId`) */
const budgetsBySlug = new Map<string, (typeof FREE_MODEL_BUDGETS)[number]>();
for (const b of FREE_MODEL_BUDGETS) {
  budgetsBySlug.set(`${b.provider.toLowerCase()}/${b.modelId.toLowerCase()}`, b);
}

/**
 * Genuine zero-auth / keyless providers supported by OmniRoute without requiring credentials.
 */
const GENUINE_NOAUTH_PROVIDERS = new Set<string>(["pollinations", "ovhcloud", "aihorde"]);

/**
 * Curated slugs of verified free models from catalog that meet strict quality and zero-cost standards:
 * - Grants free access
 * - Not marked "avoid" in TOS
 * - Not "one-time-initial" (promotional trial credits) or "discontinued"
 * - Cost verified as zero in getModelPricing (or verified non-paid)
 */
const verifiedFreeCatalogSlugs = new Set<string>();
for (const b of FREE_MODEL_BUDGETS) {
  if (!grantsFreeAccess(b.freeType)) continue;
  if (b.tos === "avoid") continue;
  if (b.freeType === "one-time-initial" || b.freeType === "discontinued") continue;

  // For models with nested provider prefixes on reseller/aggregator providers, verify underlying pricing
  if (b.modelId.includes("/") && !GENUINE_NOAUTH_PROVIDERS.has(b.provider.toLowerCase())) {
    const [subProvider, ...rest] = b.modelId.split("/");
    const subModel = rest.join("/");
    const subPricing = getModelPricing(subProvider, subModel);
    if (!subPricing.isFree && (subPricing.inputCostPer1M > 0 || subPricing.outputCostPer1M > 0)) {
      continue;
    }
  }

  const pricing = getModelPricing(b.provider, b.modelId);
  if (
    !pricing.isFree &&
    !pricing.isEstimated &&
    (pricing.inputCostPer1M > 0 || pricing.outputCostPer1M > 0)
  ) {
    continue;
  }

  verifiedFreeCatalogSlugs.add(`${b.provider.toLowerCase()}/${b.modelId.toLowerCase()}`);
}

/**
 * Checks whether a given model candidate string is a strictly verified free-tier model.
 * Inspects:
 * 1. Catalog budget entitlement regime (rejects promotional/trial one-time-initial, discontinued, and avoid TOS)
 * 2. Underlying provider pricing for reseller/aggregator paths
 * 3. Explicit model pricing (> 0 cost strictly rejected)
 * 4. Verified free catalog entries
 * 5. Genuine no-auth provider definitions
 * 6. ClassifyTier free economic assignment
 */
export function isFreeModelTarget(targetStr: string): boolean {
  if (!targetStr || typeof targetStr !== "string") return false;
  const trimmed = targetStr.trim();
  if (!trimmed) return false;

  const parsed = parseModel(trimmed);
  const provider = (parsed.provider || "").toLowerCase();
  const providerAlias = (parsed.providerAlias || "").toLowerCase();
  const model = parsed.model || trimmed;
  if (!provider && !providerAlias) return false;

  const modelLower = model.toLowerCase();
  const rawProvider = trimmed.includes("/") ? trimmed.split("/")[0].toLowerCase() : "";

  // 1. Budget entitlement check: promotional trial tokens, discontinued, or avoid TOS must NEVER pass as free
  for (const p of [provider, providerAlias, rawProvider].filter(Boolean)) {
    const budget = budgetsBySlug.get(`${p}/${modelLower}`);
    if (budget) {
      if (budget.tos === "avoid") return false;
      if (budget.freeType === "one-time-initial" || budget.freeType === "discontinued")
        return false;
    }
  }

  // 2. Underlying provider check: for reseller/aggregator path-shaped models (e.g. api-airforce/anthropic/claude-3.7-sonnet)
  if (
    model.includes("/") &&
    !GENUINE_NOAUTH_PROVIDERS.has(provider) &&
    !GENUINE_NOAUTH_PROVIDERS.has(providerAlias) &&
    !GENUINE_NOAUTH_PROVIDERS.has(rawProvider)
  ) {
    const [subProvider, ...rest] = model.split("/");
    const subModel = rest.join("/");
    const subPricing = getModelPricing(subProvider, subModel);
    if (!subPricing.isFree && (subPricing.inputCostPer1M > 0 || subPricing.outputCostPer1M > 0)) {
      return false;
    }
  }

  // 3. Strict pricing check: if any provider pricing lookup gives cost > 0 or isFree === false, reject
  for (const p of [provider, providerAlias, rawProvider].filter(Boolean)) {
    const pricing = getModelPricing(p, model);
    if (
      !pricing.isFree &&
      !pricing.isEstimated &&
      (pricing.inputCostPer1M > 0 || pricing.outputCostPer1M > 0)
    ) {
      return false;
    }
    if (
      pricing.isEstimated &&
      !GENUINE_NOAUTH_PROVIDERS.has(p) &&
      !verifiedFreeCatalogSlugs.has(`${p}/${modelLower}`)
    ) {
      return false;
    }
  }

  // 4. Check verified free catalog slugs (which exclude avoid/one-time-initial/trial credits)
  if (provider && verifiedFreeCatalogSlugs.has(`${provider}/${modelLower}`)) return true;
  if (providerAlias && verifiedFreeCatalogSlugs.has(`${providerAlias}/${modelLower}`)) return true;
  if (rawProvider && verifiedFreeCatalogSlugs.has(`${rawProvider}/${modelLower}`)) return true;

  // 5. Check genuine no-auth providers
  for (const p of [provider, providerAlias, rawProvider].filter(Boolean)) {
    if (GENUINE_NOAUTH_PROVIDERS.has(p)) {
      if (isCatalogFreeModel(p, model) || isFreeModel(p, { id: model })) {
        return true;
      }
    }
  }

  for (const p of [provider, providerAlias, rawProvider].filter(Boolean)) {
    if (p in NOAUTH_PROVIDERS) {
      return true;
    }
  }

  // 6. Check classifyTier
  try {
    const { classifyTier } = lazyRequire("./tierResolver") as {
      classifyTier: (provider: string, model: string) => { tier: string } | null;
    };
    for (const p of [provider, providerAlias, rawProvider].filter(Boolean)) {
      const classification = classifyTier(p, model);
      if (classification && classification.tier === "free") return true;
    }
  } catch {
    // ignore
  }

  return false;
}

export interface FreeTierDiscoveredModel {
  provider: string;
  model: string;
  displayName: string;
  tier: "apex" | "resilient" | "local";
  capabilities: {
    reasoning?: boolean;
    toolCall?: boolean;
    coding?: boolean;
  };
}

let cachedActiveProviders: { timestamp: number; providers: Set<string> } | null = null;
const CACHE_TTL_MS = 30_000;

export interface SpbEligibilitySource {
  getBlockedProviders(): string[];
  getCredentialRequirement(id: string): "required" | "oauth" | "optional" | "none";
  worksWithoutCredential(req: string): boolean;
  getActiveProviders(): Set<string>;
  hasInactiveConnectionOnly(id: string): boolean;
}

let registeredEligibilitySource: SpbEligibilitySource | null = null;
let warnedMissingEligibilitySource = false;

export function registerSpbEligibilitySource(source: SpbEligibilitySource | null): void {
  registeredEligibilitySource = source;
  if (source) {
    warnedMissingEligibilitySource = false;
  }
}

export function invalidateActiveConnectedProvidersCache(): void {
  cachedActiveProviders = null;
}

export function isProviderEligibleForSpb(
  provider: string,
  options?: { blockedProviders?: Set<string> | string[] }
): boolean {
  const normalized = (provider || "").toLowerCase().trim();
  if (!normalized) return false;

  const blocked =
    options?.blockedProviders ?? registeredEligibilitySource?.getBlockedProviders() ?? undefined;
  if (blocked) {
    const blockedSet =
      blocked instanceof Set ? blocked : new Set(blocked.map((p) => p.toLowerCase().trim()));
    if (blockedSet.has(normalized)) return false;
  }

  if (registeredEligibilitySource?.hasInactiveConnectionOnly(normalized)) {
    return false;
  }

  if (GENUINE_NOAUTH_PROVIDERS.has(normalized)) {
    return true;
  }

  if (!registeredEligibilitySource) {
    if (!warnedMissingEligibilitySource) {
      warnedMissingEligibilitySource = true;
      console.warn(
        "[SPB] No SpbEligibilitySource registered; treating connection-required providers as ineligible"
      );
    }
    return false;
  }

  const req = registeredEligibilitySource.getCredentialRequirement(normalized);
  if (registeredEligibilitySource.worksWithoutCredential(req)) {
    return true;
  }

  return registeredEligibilitySource.getActiveProviders().has(normalized);
}

export function getActiveConnectedProviders(): Set<string> {
  const now = Date.now();
  if (cachedActiveProviders && now - cachedActiveProviders.timestamp < CACHE_TTL_MS) {
    return cachedActiveProviders.providers;
  }

  const providers = new Set<string>();
  try {
    const { getDbInstance } = lazyRequire("../../src/lib/db/core") as {
      getDbInstance: () => {
        prepare: (s: string) => { all: () => Array<{ provider: string }> };
      };
    };
    const db = getDbInstance();
    const rows = db
      .prepare("SELECT DISTINCT provider FROM provider_connections WHERE is_active = 1")
      .all();
    for (const row of rows) {
      if (row.provider) {
        providers.add(row.provider.toLowerCase().trim());
      }
    }
  } catch {
    // Fail-open: if DB lookup fails, allow discovery across all cataloged free providers
  }

  cachedActiveProviders = { timestamp: now, providers };
  return providers;
}

export function classifyKnownFreeModelTier(
  modelId: string,
  provider?: string
): "apex" | "resilient" | "local" | null {
  const m = modelId.toLowerCase();

  // Tier 3 (Local / Fast): Edge, lightweight, fast refactor, small parameter/context footprint
  if (
    /(^|[-_/])(mini|flash-lite|nano|micro|edge|local|ollama)([-_/]|$)/i.test(m) ||
    /[-_]([1-8]b)([-_/]|$)/i.test(m)
  ) {
    return "local";
  }

  // Capability resolution from model capabilities registry
  try {
    const caps = getResolvedModelCapabilities({ provider: provider || null, model: modelId });
    if (caps) {
      if (caps.contextWindow && caps.contextWindow <= 32768 && caps.supportsThinking !== true) {
        return "local";
      }
      if (caps.supportsThinking === true) {
        return "apex";
      }
    }
  } catch {
    // ignore
  }

  // Tier 1 (Apex): Deep reasoning, high parameter, complex coding
  if (
    m.includes("r1") ||
    m.includes("reasoning") ||
    m.includes("coder") ||
    m.includes("opus") ||
    m.includes("max") ||
    m.includes("plus") ||
    m.includes("70b") ||
    m.includes("120b") ||
    m.includes("pro")
  ) {
    return "apex";
  }

  // Tier 2 (Resilient): Default balanced, tool calling, fast execution
  return null;
}

export function classifyFreeModelTier(
  modelId: string,
  provider?: string
): "apex" | "resilient" | "local" {
  return classifyKnownFreeModelTier(modelId, provider) ?? "resilient";
}

/**
 * Discovers and returns all strictly verified free-tier models across active provider connections.
 * Applies stringent verification:
 * - Reject models with tos: "avoid"
 * - Reject models with freeType: "one-time-initial" (promotional trial credits) or "discontinued"
 * - Reject models with positive input/output token pricing (> 0)
 * - Match against connected providers or genuine no-auth providers
 */
export function discoverAvailableFreeTierModels(): FreeTierDiscoveredModel[] {
  const activeProviders = getActiveConnectedProviders();
  const results: FreeTierDiscoveredModel[] = [];
  const seen = new Set<string>();

  for (const budget of FREE_MODEL_BUDGETS) {
    if (!grantsFreeAccess(budget.freeType)) continue;
    if (budget.tos === "avoid") continue;
    if (budget.freeType === "one-time-initial" || budget.freeType === "discontinued") continue;

    const providerLower = budget.provider.toLowerCase();
    const isConnected = activeProviders.has(providerLower);
    const isNoAuth = GENUINE_NOAUTH_PROVIDERS.has(providerLower);

    // If user has active connections in DB, require connected provider OR genuine noauth provider
    if (activeProviders.size > 0) {
      if (!isConnected && !isNoAuth) {
        continue;
      }
    } else {
      // If no active connections configured, only discover genuine zero-auth providers
      if (!isNoAuth) {
        continue;
      }
    }

    // For reseller/aggregator path-shaped models, verify underlying provider pricing
    if (budget.modelId.includes("/") && !GENUINE_NOAUTH_PROVIDERS.has(providerLower)) {
      const [subProvider, ...rest] = budget.modelId.split("/");
      const subModel = rest.join("/");
      const subPricing = getModelPricing(subProvider, subModel);
      if (!subPricing.isFree && (subPricing.inputCostPer1M > 0 || subPricing.outputCostPer1M > 0)) {
        continue;
      }
    }

    // Verify model pricing is free
    const pricing = getModelPricing(budget.provider, budget.modelId);
    if (
      !pricing.isFree &&
      !pricing.isEstimated &&
      (pricing.inputCostPer1M > 0 || pricing.outputCostPer1M > 0)
    ) {
      continue;
    }
    if (pricing.isEstimated && !GENUINE_NOAUTH_PROVIDERS.has(providerLower)) {
      continue;
    }

    const fullModelSlug = `${budget.provider}/${budget.modelId}`;
    if (seen.has(fullModelSlug)) continue;
    seen.add(fullModelSlug);

    const tier = classifyFreeModelTier(budget.modelId, budget.provider);
    const mLower = budget.modelId.toLowerCase();

    let reasoningCap = mLower.includes("r1") || mLower.includes("reason") || mLower.includes("pro");
    let toolCallCap = !mLower.includes("base") && !mLower.includes("preview");
    let codingCap = mLower.includes("code") || mLower.includes("coder") || mLower.includes("plus");

    try {
      const caps = getResolvedModelCapabilities({
        provider: budget.provider,
        model: budget.modelId,
      });
      if (caps) {
        if (typeof caps.reasoning === "boolean") reasoningCap = caps.reasoning;
        if (typeof caps.toolCalling === "boolean") toolCallCap = caps.toolCalling;
      }
    } catch {
      // ignore
    }

    results.push({
      provider: budget.provider,
      model: budget.modelId,
      displayName: budget.displayName || budget.modelId,
      tier,
      capabilities: {
        reasoning: reasoningCap,
        toolCall: toolCallCap,
        coding: codingCap,
      },
    });
  }

  // Also discover free models from active provider connections' synchronized catalogs
  // and model capabilities whose IDs or display names contain "free".
  try {
    const { getDbInstance } = lazyRequire("../../src/lib/db/core") as {
      getDbInstance: () => {
        prepare: (s: string) => {
          all: () => Array<{ key?: string; value?: string; provider?: string; model_id?: string }>;
        };
      };
    };
    const db = getDbInstance();

    // 1. From syncedAvailableModels
    const syncedRows = db
      .prepare("SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels'")
      .all();

    for (const row of syncedRows) {
      if (!row.key || !row.value) continue;
      const provider = row.key.split(":")[0].toLowerCase().trim();
      if (!activeProviders.has(provider)) continue;

      let list: Array<{ id?: string; name?: string }> = [];
      try {
        list = JSON.parse(row.value);
      } catch {
        continue;
      }

      for (const m of list) {
        const modelId = m.id || "";
        const modelName = m.name || modelId;
        const mLower = modelId.toLowerCase();
        const nameLower = modelName.toLowerCase();

        // Must explicitly denote free
        if (
          mLower.includes("free") ||
          nameLower.includes("free") ||
          mLower.endsWith(":free") ||
          isCatalogFreeModel(provider, modelId) ||
          isFreeModel(provider, { id: modelId })
        ) {
          const fullModelSlug = `${provider}/${modelId}`;
          if (seen.has(fullModelSlug)) continue;
          seen.add(fullModelSlug);

          const tier = classifyFreeModelTier(modelId, provider);
          let reasoningCap =
            mLower.includes("r1") || mLower.includes("reason") || mLower.includes("pro");
          let toolCallCap = !mLower.includes("base") && !mLower.includes("preview");
          let codingCap =
            mLower.includes("code") || mLower.includes("coder") || mLower.includes("plus");

          try {
            const caps = getResolvedModelCapabilities({ provider, model: modelId });
            if (caps) {
              if (typeof caps.reasoning === "boolean") reasoningCap = caps.reasoning;
              if (typeof caps.toolCalling === "boolean") toolCallCap = caps.toolCalling;
            }
          } catch {}

          results.push({
            provider,
            model: modelId,
            displayName: modelName,
            tier,
            capabilities: {
              reasoning: reasoningCap,
              toolCall: toolCallCap,
              coding: codingCap,
            },
          });
        }
      }
    }

    // 2. From model_capabilities table for active providers
    const capRows = db
      .prepare("SELECT provider, model_id FROM model_capabilities WHERE model_id LIKE '%free%'")
      .all();

    for (const r of capRows) {
      if (!r.provider || !r.model_id) continue;
      const provLower = r.provider.toLowerCase().trim();
      if (!activeProviders.has(provLower)) continue;

      const fullModelSlug = `${provLower}/${r.model_id}`;
      if (seen.has(fullModelSlug)) continue;
      seen.add(fullModelSlug);

      const tier = classifyFreeModelTier(r.model_id, provLower);
      const mLower = r.model_id.toLowerCase();
      let reasoningCap =
        mLower.includes("r1") || mLower.includes("reason") || mLower.includes("pro");
      let toolCallCap = !mLower.includes("base") && !mLower.includes("preview");
      let codingCap =
        mLower.includes("code") || mLower.includes("coder") || mLower.includes("plus");

      try {
        const caps = getResolvedModelCapabilities({ provider: provLower, model: r.model_id });
        if (caps) {
          if (typeof caps.reasoning === "boolean") reasoningCap = caps.reasoning;
          if (typeof caps.toolCalling === "boolean") toolCallCap = caps.toolCalling;
        }
      } catch {}

      results.push({
        provider: provLower,
        model: r.model_id,
        displayName: r.model_id,
        tier,
        capabilities: {
          reasoning: reasoningCap,
          toolCall: toolCallCap,
          coding: codingCap,
        },
      });
    }
  } catch {
    // Non-fatal if DB queries fail
  }

  // Also discover live :free / free-tier models from active syncedAvailableModels (e.g. cline, kilocode)
  try {
    const getDbInstance = lazyRequire("../../src/lib/db/core").getDbInstance;
    const db = getDbInstance();
    const activeConnRows = db
      .prepare("SELECT id FROM provider_connections WHERE is_active = 1")
      .all() as Array<{ id?: string }>;
    const activeConnIds = new Set(activeConnRows.map((r) => r.id).filter(Boolean));
    const syncedRows = db
      .prepare("SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels'")
      .all() as Array<{ key?: string; value?: string }>;
    for (const row of syncedRows) {
      if (!row.key || !row.value) continue;
      const [rawProvider, connId] = row.key.split(":");
      const prov = rawProvider.toLowerCase().trim();
      if (!activeProviders.has(prov)) continue;
      if (connId && !activeConnIds.has(connId)) continue;
      let list: Array<{ id?: string; name?: string }> = [];
      try {
        list = JSON.parse(row.value);
      } catch {
        continue;
      }
      for (const item of list) {
        if (!item.id) continue;
        const key = `${prov}/${item.id}`;
        if (seen.has(key)) continue;
        if (!isFreeModelTarget(key)) continue;
        seen.add(key);
        results.push({
          provider: prov,
          model: item.id,
          displayName: item.name || item.id,
          tier: classifyFreeModelTier(item.id, prov),
          capabilities: { toolCall: true },
        });
      }
    }
  } catch {
    // Ignore DB errors when discovering live synced free models
  }

  return results;
}

/**
 * Resolves models for a tier based on user-configured models, tier mode, provider selection, and global free toggle.
 * When tierProviders are configured for this tier, models are dynamically resolved from active provider catalogs
 * matching the tier's required capabilities (Apex = reasoning/planning, Resilient = execution/tools, Local = fast/edge/free),
 * automatically skipping dead or 404 models without manual model selection.
 */
export function resolveTierCandidateModels(
  tierKey: "apex" | "resilient" | "local",
  configuredModels: string[],
  options: {
    onlyFreeTierModels?: boolean;
    tierMode?: TierSelectionMode;
    tierProviders?: string[];
  } = {}
): string[] {
  const { onlyFreeTierModels = false, tierMode = "both", tierProviders = [] } = options;

  // 1. Dynamic Provider-to-Tier Mapping:
  // If specific providers are assigned to this tier, dynamically fetch eligible models from their live catalogs
  let dynamicProviderModels: string[] = [];
  if (Array.isArray(tierProviders) && tierProviders.length > 0) {
    const selectedProvSet = new Set(tierProviders.map((p) => p.toLowerCase().trim()));
    try {
      const getDbInstance = lazyRequire("../../src/lib/db/core").getDbInstance;
      const db = getDbInstance();
      const activeConnRows = db
        .prepare("SELECT id FROM provider_connections WHERE is_active = 1")
        .all() as Array<{ id?: string }>;
      const activeConnIds = new Set(activeConnRows.map((r) => r.id).filter(Boolean));
      const syncedRows = db
        .prepare("SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels'")
        .all();

      for (const row of syncedRows) {
        if (!row.key || !row.value) continue;
        const [rawProvider, connId] = row.key.split(":");
        const provider = rawProvider.toLowerCase().trim();
        if (!selectedProvSet.has(provider)) continue;
        if (connId && !activeConnIds.has(connId)) continue;

        let list: Array<{ id?: string; name?: string }> = [];
        try {
          list = JSON.parse(row.value);
        } catch {
          continue;
        }

        for (const item of list) {
          if (!item.id) continue;
          const fullId = `${provider}/${item.id}`;
          // Check capability match for the tier
          const tierMatch = classifyFreeModelTier(item.id, provider);
          const isEligible =
            tierKey === "apex"
              ? tierMatch === "apex" || /reason|deep-think|pro|r1|claude-3-7|o1|o3/i.test(item.id)
              : tierKey === "resilient"
                ? tierMatch === "resilient" || /flash|plus|code|coder|instruct/i.test(item.id)
                : tierMatch === "local" || /mini|flash|lite|small|edge|free/i.test(item.id);

          if (isEligible) {
            if (onlyFreeTierModels && !isFreeModelTarget(fullId)) {
              continue;
            }
            if (!dynamicProviderModels.includes(fullId)) {
              dynamicProviderModels.push(fullId);
            }
          }
        }
      }
    } catch {
      // Fallback cleanly if synced catalog lookup fails
    }
  }

  // Use dynamically resolved provider models as the configured baseline if present
  const effectiveConfiguredModels =
    dynamicProviderModels.length > 0 ? dynamicProviderModels : configuredModels;

  // Filter static freeModels against syncedAvailableModels when a provider has synced rows
  const syncedByProvider = new Map<string, Set<string>>();
  try {
    const getDbInstance = lazyRequire("../../src/lib/db/core").getDbInstance;
    const db = getDbInstance();
    const activeConnRows = db
      .prepare("SELECT id FROM provider_connections WHERE is_active = 1")
      .all() as Array<{ id?: string }>;
    const activeConnIds = new Set(activeConnRows.map((r) => r.id).filter(Boolean));
    const syncedRows = db
      .prepare("SELECT key, value FROM key_value WHERE namespace = 'syncedAvailableModels'")
      .all() as Array<{ key?: string; value?: string }>;
    for (const row of syncedRows) {
      if (!row.key || !row.value) continue;
      const [rawProvider, connId] = row.key.split(":");
      const prov = rawProvider.toLowerCase().trim();
      if (connId && !activeConnIds.has(connId)) continue;
      try {
        const list = JSON.parse(row.value) as Array<{ id?: string }>;
        const set = syncedByProvider.get(prov) ?? new Set<string>();
        for (const item of list) {
          if (item.id) set.add(item.id);
        }
        syncedByProvider.set(prov, set);
      } catch {
        // ignore malformed row
      }
    }
  } catch {
    // fail open if DB unavailable
  }

  const selectedProvSet =
    Array.isArray(tierProviders) && tierProviders.length > 0
      ? new Set(tierProviders.map((p) => p.toLowerCase().trim()))
      : null;

  const allVerifiedFreeModels = discoverAvailableFreeTierModels()
    .filter((m) => isProviderEligibleForSpb(m.provider))
    .filter((m) => !selectedProvSet || selectedProvSet.has(m.provider.toLowerCase()))
    .filter((m) => {
      const liveSet = syncedByProvider.get(m.provider.toLowerCase());
      if (liveSet && liveSet.size > 0 && !liveSet.has(m.model)) {
        console.warn(
          `[SPB] Dropping stale static free model ${m.provider}/${m.model} (not in active syncedAvailableModels)`
        );
        return false;
      }
      return true;
    });

  const freeModels = allVerifiedFreeModels
    .filter((m) => m.tier === tierKey)
    .map((m) => `${m.provider}/${m.model}`);

  if (tierMode === "user") {
    // When tierMode is "user", strictly adhere to user-configured models only.
    // User-configured models take precedence and must NEVER be filtered out or fall back to free models.
    return effectiveConfiguredModels;
  }

  // When onlyFreeTierModels is enabled, user-configured models MUST be strictly filtered
  // so paid models are NEVER included.
  const safeConfiguredModels = onlyFreeTierModels
    ? effectiveConfiguredModels.filter(isFreeModelTarget)
    : effectiveConfiguredModels;

  if (onlyFreeTierModels || tierMode === "free") {
    if (tierMode === "free") {
      if (freeModels.length > 0) return freeModels;
      if (safeConfiguredModels.length > 0) return safeConfiguredModels;
      return allVerifiedFreeModels.map((m) => `${m.provider}/${m.model}`);
    }
    // tierMode === "both" with onlyFreeTierModels
    const combinedFree = [...safeConfiguredModels];
    for (const fm of freeModels) {
      if (!combinedFree.includes(fm)) {
        combinedFree.push(fm);
      }
    }
    if (combinedFree.length === 0) {
      return allVerifiedFreeModels.map((m) => `${m.provider}/${m.model}`);
    }
    return combinedFree;
  }

  // Mode "both": Union of user configured models + free auto-discovered models
  const combined = [...effectiveConfiguredModels];
  for (const fm of freeModels) {
    if (!combined.includes(fm)) {
      combined.push(fm);
    }
  }

  if (combined.length === 0) {
    return allVerifiedFreeModels.map((m) => `${m.provider}/${m.model}`);
  }
  return combined;
}
