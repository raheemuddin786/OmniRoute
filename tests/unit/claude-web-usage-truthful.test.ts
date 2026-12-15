import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getDbInstance } from "../../src/lib/db/core.ts";
import { __setTlsFetchOverrideForTesting } from "../../open-sse/services/claudeTlsClient.ts";
import { getClaudeWebUsage } from "../../open-sse/services/usage/claudeWeb.ts";

describe("claude-web truthful quota reporting", () => {
  it("fetches live five_hour and seven_day usage + resets_at from claude.ai/api/organizations/<org>/usage", async () => {
    const reset5h = new Date(Date.now() + 90 * 60_000).toISOString();
    const reset7d = new Date(Date.now() + 48 * 60 * 60_000).toISOString();

    __setTlsFetchOverrideForTesting(async (url) => {
      if (url.endsWith("/usage")) {
        return {
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          text: JSON.stringify({
            five_hour: { utilization: 100, resets_at: reset5h },
            seven_day: { utilization: 42, resets_at: reset7d },
          }),
          body: null,
        };
      }
      return { status: 404, headers: new Headers(), text: null, body: null };
    });

    try {
      const res = await getClaudeWebUsage("conn-live-1", {
        apiKey: "sessionKey=sk-ant-sid01-test",
        providerSpecificData: { orgId: "org-123" },
      });
      assert.ok("quotas" in res);
      const quotas = res.quotas as Record<
        string,
        { remainingPercentage?: number; resetAt?: string | null; quotaSource?: string }
      >;
      const session = quotas["session (5h)"];
      const weekly = quotas["weekly (7d)"];
      assert.ok(session);
      assert.equal(session.remainingPercentage, 0);
      assert.equal(session.resetAt, reset5h);
      assert.equal(session.quotaSource, "claudeWebApi");
      assert.ok(weekly);
      assert.equal(weekly.remainingPercentage, 58);
      assert.equal(weekly.resetAt, reset7d);
    } finally {
      __setTlsFetchOverrideForTesting(null);
    }
  });

  it("reports 0% remaining and rate_limited_until as resetAt when connection is actively rate-limited", async () => {
    const db = getDbInstance();
    const connId = `cw-truthful-${Date.now()}`;
    const resetIso = new Date(Date.now() + 120_000).toISOString();
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO provider_connections (id, provider, auth_type, name, is_active, rate_limited_until, error_code, created_at, updated_at)
       VALUES (?, 'claude-web', 'cookie', 'asher', 1, ?, '429', ?, ?)`
    ).run(connId, resetIso, nowIso, nowIso);

    try {
      const res = await getClaudeWebUsage(connId);
      assert.ok("quotas" in res);
      const quotas = res.quotas as Record<
        string,
        {
          remaining: number;
          remainingPercentage: number;
          resetAt: string | null;
          quotaSource: string;
        }
      >;
      assert.equal(quotas.rolling_5h_tokens.remaining, 0);
      assert.equal(quotas.rolling_5h_tokens.remainingPercentage, 0);
      assert.equal(quotas.rolling_5h_tokens.resetAt, resetIso);
      assert.equal(quotas.rolling_5h_tokens.quotaSource, "rateLimitState");
      assert.equal(quotas.rolling_5h_requests.remaining, 0);
      assert.equal(quotas.rolling_5h_requests.remainingPercentage, 0);
    } finally {
      db.prepare(`DELETE FROM provider_connections WHERE id = ?`).run(connId);
    }
  });
});
