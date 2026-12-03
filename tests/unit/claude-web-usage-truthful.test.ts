import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getDbInstance } from "../../src/lib/db/core.ts";
import { getClaudeWebUsage } from "../../open-sse/services/usage/claudeWeb.ts";

describe("claude-web truthful quota reporting", () => {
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
      assert.equal(res.quotas.rolling_5h_tokens.remaining, 0);
      assert.equal(res.quotas.rolling_5h_tokens.remainingPercentage, 0);
      assert.equal(res.quotas.rolling_5h_tokens.resetAt, resetIso);
      assert.equal(res.quotas.rolling_5h_tokens.quotaSource, "rateLimitState");
      assert.equal(res.quotas.rolling_5h_requests.remaining, 0);
      assert.equal(res.quotas.rolling_5h_requests.remainingPercentage, 0);
    } finally {
      db.prepare(`DELETE FROM provider_connections WHERE id = ?`).run(connId);
    }
  });
});
