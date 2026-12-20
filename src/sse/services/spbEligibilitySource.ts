import { getSettings } from "@/lib/db/settings";
import { getDbInstance } from "@/lib/db/core";
import { onConnectionsCacheInvalidate } from "@/lib/db/readCache";
import {
  getCredentialRequirement,
  worksWithoutCredential,
} from "@/shared/utils/providerCredentialRequirement";
import {
  getActiveConnectedProviders,
  invalidateActiveConnectedProvidersCache,
  registerSpbEligibilitySource,
} from "@omniroute/open-sse/services/spbFreeTierAutoConfig";

registerSpbEligibilitySource({
  getBlockedProviders(): string[] {
    const settings = getSettings() as { blockedProviders?: string[] } | undefined;
    return Array.isArray(settings?.blockedProviders) ? settings.blockedProviders : [];
  },
  getCredentialRequirement(id: string) {
    return getCredentialRequirement(id);
  },
  worksWithoutCredential(req: string) {
    return worksWithoutCredential(req as "required" | "oauth" | "optional" | "none");
  },
  getActiveProviders() {
    return getActiveConnectedProviders();
  },
  hasInactiveConnectionOnly(id: string): boolean {
    const db = getDbInstance();
    const rows = db
      .prepare("SELECT is_active FROM provider_connections WHERE LOWER(provider) = ?")
      .all(id.toLowerCase().trim()) as Array<{ is_active?: number }>;
    return rows.length > 0 && rows.every((r) => Number(r.is_active) === 0);
  },
});

onConnectionsCacheInvalidate(invalidateActiveConnectedProvidersCache);
