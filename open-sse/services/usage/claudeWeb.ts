/**
 * usage/claudeWeb.ts — Claude Web (cookie-based session) 5-hour rolling quota tracker.
 *
 * Claude Web does not expose a public read-only quota counter endpoint without risking
 * anti-bot / Cloudflare challenges or burning precious turn allowance with fake prompts.
 * This fetcher computes the truthful 5-hour rolling usage metrics directly from the local
 * telemetry in storage.sqlite (usage_history table), calculating:
 *  - 5-hour rolling requests (typical capacity: 45 messages per 5h window)
 *  - 5-hour rolling tokens (estimated ~200k tokens per 5h window)
 *  - Estimated window reset timestamp (from the oldest request in the active 5h window)
 */

import { getDbInstance } from "@/lib/db/core";
import { normalizeSessionCookieHeader } from "@/lib/providers/webCookieAuth";
import { claudeWebFingerprint } from "../../config/claudeWebFingerprint.ts";
import { tlsFetchClaude } from "../claudeTlsClient.ts";
import { DEFAULT_QUOTA_WINDOW_MS } from "../providerDefaultRateLimit.ts";
import { normalizeClaudeUsageQuotas } from "./claudeQuota.ts";

const CLAUDE_WEB_ORGS_URL = "https://claude.ai/api/organizations";
const CLAUDE_SESSION_COOKIE_NAME = "sessionKey";

function readNestedString(obj: Record<string, unknown>, key: string): string | undefined {
  const direct = obj[key];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const data = obj.providerSpecificData;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const nested = (data as Record<string, unknown>)[key];
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return undefined;
}

async function fetchClaudeWebUsagePayload(
  connection: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const rawCookie =
    readNestedString(connection, "cookie") ??
    readNestedString(connection, "accessToken") ??
    readNestedString(connection, "apiKey") ??
    "";
  if (!rawCookie) {
    console.warn(
      "[CLAUDE_WEB_USAGE] No cookie/accessToken on connection; falling back to localTelemetry"
    );
    return null;
  }
  const cookieHeader = normalizeSessionCookieHeader(rawCookie, CLAUDE_SESSION_COOKIE_NAME);
  if (!cookieHeader) {
    console.warn("[CLAUDE_WEB_USAGE] Normalized cookie is empty; falling back to localTelemetry");
    return null;
  }

  const deviceId = readNestedString(connection, "deviceId");
  const fp = claudeWebFingerprint();
  const baseHeaders: Record<string, string> = {
    Accept: "application/json",
    Origin: "https://claude.ai",
    "User-Agent": fp.userAgent,
    Cookie: cookieHeader,
    "anthropic-client-platform": "web_claude_ai",
    ...(deviceId ? { "anthropic-device-id": deviceId } : {}),
  };

  let orgId =
    readNestedString(connection, "orgId") ?? readNestedString(connection, "organizationId");
  try {
    if (!orgId) {
      const orgRes = await tlsFetchClaude(CLAUDE_WEB_ORGS_URL, {
        method: "GET",
        headers: baseHeaders,
      });
      if (orgRes.status !== 200 || !orgRes.text) return null;
      const orgs: unknown = JSON.parse(orgRes.text);
      if (Array.isArray(orgs) && orgs[0] && typeof orgs[0] === "object") {
        const uuid = (orgs[0] as Record<string, unknown>).uuid;
        if (typeof uuid === "string" && uuid.trim()) orgId = uuid.trim();
      }
    }
    if (!orgId) return null;

    const usageRes = await tlsFetchClaude(
      `${CLAUDE_WEB_ORGS_URL}/${encodeURIComponent(orgId)}/usage`,
      { method: "GET", headers: baseHeaders }
    );
    if (usageRes.status !== 200 || !usageRes.text) {
      console.warn(
        `[CLAUDE_WEB_USAGE] /usage returned status=${usageRes.status} for org=${orgId}; falling back to localTelemetry`
      );
      return null;
    }
    const parsed: unknown = JSON.parse(usageRes.text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (err) {
    console.warn(
      `[CLAUDE_WEB_USAGE] Live /usage fetch error: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

export interface ClaudeWebUsageResult {
  plan: string;
  quotas: Record<string, unknown>;
  modelQuotas?: Record<string, unknown>;
  message?: string | null;
}

const CLAUDE_WEB_ESTIMATED_WINDOW_REQUESTS = 45;
const CLAUDE_WEB_ESTIMATED_WINDOW_TOKENS = 200_000;

export async function getClaudeWebUsage(
  connectionId: string | undefined,
  connection?: Record<string, unknown>
): Promise<ClaudeWebUsageResult | { message: string }> {
  if (!connectionId) {
    return { message: "Connection ID required to calculate Claude Web rolling quota" };
  }

  try {
    if (connection) {
      const livePayload = await fetchClaudeWebUsagePayload(connection);
      if (livePayload) {
        const normalized = normalizeClaudeUsageQuotas(livePayload);
        if (Object.keys(normalized.quotas).length > 0) {
          for (const entry of Object.values(normalized.quotas)) {
            if (entry && typeof entry === "object") {
              (entry as Record<string, unknown>).quotaSource = "claudeWebApi";
            }
          }
          return {
            plan: "Claude Web (Pro/Team)",
            quotas: normalized.quotas,
            modelQuotas: normalized.modelQuotas,
          };
        }
      }
    }

    const db = getDbInstance();
    const windowStartMs = Date.now() - DEFAULT_QUOTA_WINDOW_MS;
    const windowStartIso = new Date(windowStartMs).toISOString();

    const sql = `
      SELECT
        COUNT(*) AS requestCount,
        COALESCE(SUM(tokens_input + tokens_output), 0) AS totalTokens,
        MIN(timestamp) AS earliestInWindow
      FROM usage_history
      WHERE connection_id = ?
        AND timestamp >= ?
        AND success = 1
    `;

    const row = db.prepare(sql).get(connectionId, windowStartIso) as
      | {
          requestCount?: number;
          totalTokens?: number;
          earliestInWindow?: string | null;
        }
      | undefined;

    const usedRequests = Number(row?.requestCount ?? 0);
    const usedTokens = Number(row?.totalTokens ?? 0);

    const connRow = db
      .prepare(
        `SELECT rate_limited_until AS rateLimitedUntil, error_code AS errorCode
         FROM provider_connections WHERE id = ?`
      )
      .get(connectionId) as
      { rateLimitedUntil?: string | null; errorCode?: string | null } | undefined;

    const rateLimitedUntilMs = connRow?.rateLimitedUntil
      ? Date.parse(connRow.rateLimitedUntil)
      : NaN;
    const isActivelyRateLimited =
      Number.isFinite(rateLimitedUntilMs) && rateLimitedUntilMs > Date.now();

    let resetAtIso: string | null = null;
    if (isActivelyRateLimited) {
      resetAtIso = new Date(rateLimitedUntilMs).toISOString();
    } else if (row?.earliestInWindow) {
      const earliestMs = Date.parse(row.earliestInWindow);
      if (Number.isFinite(earliestMs)) {
        resetAtIso = new Date(earliestMs + DEFAULT_QUOTA_WINDOW_MS).toISOString();
      }
    }

    const remainingRequests = isActivelyRateLimited
      ? 0
      : Math.max(0, CLAUDE_WEB_ESTIMATED_WINDOW_REQUESTS - usedRequests);
    const remainingReqPct = isActivelyRateLimited
      ? 0
      : Math.round((remainingRequests / CLAUDE_WEB_ESTIMATED_WINDOW_REQUESTS) * 100);

    const remainingTokens = isActivelyRateLimited
      ? 0
      : Math.max(0, CLAUDE_WEB_ESTIMATED_WINDOW_TOKENS - usedTokens);
    const remainingTokenPct = isActivelyRateLimited
      ? 0
      : Math.round((remainingTokens / CLAUDE_WEB_ESTIMATED_WINDOW_TOKENS) * 100);

    const quotaSource = isActivelyRateLimited ? "rateLimitState" : "localTelemetry";

    return {
      plan: "Claude Web (Pro/Team)",
      quotas: {
        rolling_5h_requests: {
          used: isActivelyRateLimited
            ? Math.max(usedRequests, CLAUDE_WEB_ESTIMATED_WINDOW_REQUESTS)
            : usedRequests,
          total: CLAUDE_WEB_ESTIMATED_WINDOW_REQUESTS,
          remaining: remainingRequests,
          remainingPercentage: remainingReqPct,
          resetAt: resetAtIso,
          unlimited: false,
          fractionReported: true,
          quotaSource,
        },
        rolling_5h_tokens: {
          used: isActivelyRateLimited
            ? Math.max(usedTokens, CLAUDE_WEB_ESTIMATED_WINDOW_TOKENS)
            : usedTokens,
          total: CLAUDE_WEB_ESTIMATED_WINDOW_TOKENS,
          remaining: remainingTokens,
          remainingPercentage: remainingTokenPct,
          resetAt: resetAtIso,
          unlimited: false,
          fractionReported: true,
          quotaSource,
        },
      },
    };
  } catch (error) {
    return {
      message: `Failed to compute Claude Web usage: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
