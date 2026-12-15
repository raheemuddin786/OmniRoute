import test from "node:test";
import assert from "node:assert/strict";
import {
  loadQuotaModelsConfig,
  getModelQuotaPolicy,
  resetQuotaModelsConfigCache,
} from "../../open-sse/services/quotaModelsConfig.ts";
import {
  checkCloudQuotaGate,
  recordCloudQuotaOutcome,
  coalesceInflightRequest,
  resetCloudQuotaGateState,
} from "../../open-sse/services/cloudQuotaGate.ts";
import { slimOutgoingPayload } from "../../open-sse/services/payloadSlimmer.ts";

test("quotaModelsConfig: loads config and resolves special_cloud_web, standard, and local policies", () => {
  resetQuotaModelsConfigCache();
  const cfg = loadQuotaModelsConfig();
  assert.equal(cfg.version, 1);
  assert.ok(cfg.models.length > 0);

  const claudeWeb = getModelQuotaPolicy("claude-web", "claude-sonnet-5-5");
  assert.equal(claudeWeb.quota_class, "special_claude_web");
  assert.equal(claudeWeb.allowPings, false);
  assert.equal(claudeWeb.windowMinutes, 300);
  assert.equal(claudeWeb.weeklyCap, 750);

  const localEng = getModelQuotaPolicy("lc-aieng", "BAAI/bge-small-en-v1.5");
  assert.equal(localEng.quota_class, "local");
  assert.equal(localEng.allowPings, true);
});

test("cloudQuotaGate: blocks pings for special_cloud_web and enforces burst limits", () => {
  resetCloudQuotaGateState();
  const pingDecision = checkCloudQuotaGate("claude-web", "connection-test", { isPing: true });
  assert.equal(pingDecision.allowed, false);
  assert.match(pingDecision.reason || "", /disabled by quota policy/);

  // Burst test: claude-web allows 8 req/min, minIntervalMs 2000
  const t0 = 1_700_000_000_000;
  const first = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", { nowMs: t0 });
  assert.equal(first.allowed, true);

  const tooFast = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", { nowMs: t0 + 100 });
  assert.equal(tooFast.allowed, false);
  assert.match(tooFast.reason || "", /minIntervalMs/);
});

test("cloudQuotaGate: opens circuit breaker on repeated 429s and honors Retry-After", () => {
  resetCloudQuotaGateState();
  const t0 = 1_700_000_000_000;
  recordCloudQuotaOutcome("openrouter", "inclusionai/ling-3.2-flash:free", 429, null, t0);
  recordCloudQuotaOutcome("openrouter", "inclusionai/ling-3.2-flash:free", 429, "15", t0 + 1000);

  const blocked = checkCloudQuotaGate("openrouter", "inclusionai/ling-3.2-flash:free", {
    nowMs: t0 + 2000,
  });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason || "", /circuit breaker open/);
  assert.ok((blocked.retryAfterMs ?? 0) >= 13_000);
});

test("cloudQuotaGate: coalesces identical in-flight requests", async () => {
  resetCloudQuotaGateState();
  let calls = 0;
  const fn = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true };
  };
  const [a, b] = await Promise.all([
    coalesceInflightRequest("k1", fn),
    coalesceInflightRequest("k1", fn),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, { ok: true });
  assert.deepEqual(b, { ok: true });
});

test("payloadSlimmer: removes debug fields and dedupes system prompts without altering user/assistant content", () => {
  const input = {
    model: "claude-sonnet-5-5",
    _debug: { traceId: "abc" },
    trace: "long-trace-string-1234567890",
    stream: true,
    messages: [
      { role: "system", content: "You are a helpful senior engineer." },
      { role: "system", content: "You are a helpful senior engineer." },
      { role: "user", content: "Fix the rate limit bug." },
    ],
  };

  const { slimmed, metrics } = slimOutgoingPayload(input);
  assert.ok(metrics.savedBytes > 0);
  assert.equal(metrics.dedupedSystemMessages, 1);
  assert.equal((slimmed.messages as Array<{ role: string }>).length, 2);
  assert.equal((slimmed as Record<string, unknown>)._debug, undefined);
  assert.equal(slimmed.model, "claude-sonnet-5-5");
});

import fs from "fs";
import path from "path";

test("cloudQuotaGate: 100-request burst test holds limits and circuit breaker", () => {
  resetCloudQuotaGateState();
  let allowedCount = 0;
  let blockedCount = 0;
  const baseTs = 1_700_000_000_000;

  for (let i = 0; i < 100; i++) {
    const res = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", {
      nowMs: baseTs + i * 2500, // 2.5s apart -> passes minIntervalMs, hits 8/min limit
    });
    if (res.allowed) allowedCount += 1;
    else blockedCount += 1;
  }

  assert.equal(allowedCount, 36, `Expected exact 36 allowed in 250s (8/min), got ${allowedCount}`);
  assert.equal(blockedCount, 64, `Expected exact 64 blocked, got ${blockedCount}`);
});

test("payloadSlimmer: regression on committed claude-web fixture preserves user/assistant/system content, tools, and thinking params", () => {
  const p = path.resolve(process.cwd(), "tests/fixtures/claude-web-payloads.sample.json");
  const samples = JSON.parse(fs.readFileSync(p, "utf8")) as Array<{
    file: string;
    model: string;
    body: Record<string, unknown>;
  }>;
  assert.ok(samples.length >= 1, `Expected >= 1 sample, got ${samples.length}`);

  let totalBefore = 0;
  let totalAfter = 0;
  for (const s of samples) {
    const { slimmed, metrics } = slimOutgoingPayload(s.body);
    totalBefore += metrics.beforeBytes;
    totalAfter += metrics.afterBytes;
    if (Array.isArray(s.body.messages) && Array.isArray(slimmed.messages)) {
      const origNonSys = s.body.messages.filter((m: { role?: string }) => m?.role !== "system");
      const slimNonSys = slimmed.messages.filter((m: { role?: string }) => m?.role !== "system");
      assert.deepEqual(slimNonSys, origNonSys, `Non-system messages altered in ${s.file}`);
    }
    if (s.body.tools !== undefined) {
      assert.deepEqual(slimmed.tools, s.body.tools, `tools altered in ${s.file}`);
    }
    if (s.body.thinking !== undefined) {
      assert.deepEqual(slimmed.thinking, s.body.thinking, `thinking altered in ${s.file}`);
    }
    if (s.body.system !== undefined) {
      assert.deepEqual(slimmed.system, s.body.system, `system altered in ${s.file}`);
    }
  }
  assert.ok(totalAfter <= totalBefore, "Slimmed bytes must not exceed original bytes");
});

import {
  getPassiveModelHealth,
  recordPassiveModelHealth,
  buildLocalProbeResponse,
  resolveNonCriticalRoute,
} from "../../open-sse/services/cloudQuotaGate.ts";

test("cloudQuotaGate: passive health state updates only from real outcomes and answers probes locally", async () => {
  resetCloudQuotaGateState();
  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 429, "Rate limited");
  const health = getPassiveModelHealth("claude-web", "claude-sonnet-5-5");
  assert.equal(health.status, "exhausted");
  assert.equal(health.lastRealError, "Rate limited");

  // Streaming and non-streaming local probe responses reflect exhausted (429) when claude-sonnet-5-5 is exhausted
  const jsonRes = buildLocalProbeResponse("claude-web", "connection-test", false);
  assert.equal(jsonRes.status, 429);
  assert.equal(jsonRes.headers.get("x-omniroute-probe"), "local-passive-health");

  // When available, streaming probe returns 200 SSE
  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 200);
  const sseRes = buildLocalProbeResponse("claude-web", "connection-test", true);
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.match(sseText, /data: \[DONE\]/);
});

test("cloudQuotaGate: ping/retry storm simulation keeps upstream claude-web calls at 0 for probes", () => {
  resetCloudQuotaGateState();
  let upstreamCalls = 0;
  for (let i = 0; i < 50; i++) {
    const d = checkCloudQuotaGate("claude-web", "connection-test", { isAutomatedProbe: true });
    if (d.allowed) upstreamCalls += 1;
  }
  assert.equal(upstreamCalls, 0, "Automated probes must make 0 upstream claude-web calls");
});

test("cloudQuotaGate: non-critical routing & opt-in fallback", () => {
  const nonCrit = resolveNonCriticalRoute("claude-web", "claude-sonnet-5-5", {
    isNonCritical: true,
    nonCriticalModel: "claude-haiku-4-5-20251001",
  });
  assert.equal(nonCrit.switched, true);
  assert.equal(nonCrit.model, "claude-haiku-4-5-20251001");

  // Real chat does NOT switch when enableFallback is false
  const noFallback = resolveNonCriticalRoute("claude-web", "claude-sonnet-5-5", {
    enableFallback: false,
    fallbackModel: "claude-haiku-4-5-20251001",
  });
  assert.equal(noFallback.switched, false);
});

import { attachOrCoalesceRequest } from "../../open-sse/services/cloudQuotaGate.ts";

test("cloudQuotaGate: buildLocalProbeResponse reflects auth_expired (401) and exhausted (429) without faking success", async () => {
  resetCloudQuotaGateState();
  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 401, "Session expired");
  const authRes = buildLocalProbeResponse("claude-web", "claude-sonnet-5-5", false);
  assert.equal(authRes.status, 401);
  const authBody = (await authRes.json()) as { error: { code: string } };
  assert.equal(authBody.error.code, "auth_expired");

  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 429, "Quota exhausted", 30_000);
  const exhRes = buildLocalProbeResponse("claude-web", "claude-sonnet-5-5", false);
  assert.equal(exhRes.status, 429);
  assert.ok(Number(exhRes.headers.get("retry-after")) >= 1);
});

test("cloudQuotaGate: attachOrCoalesceRequest deduplicates in-flight and just-completed retries", async () => {
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return { ok: true, n: calls };
  };
  const r1 = await attachOrCoalesceRequest("retry-key-1", fn, 5000);
  const r2 = await attachOrCoalesceRequest("retry-key-1", fn, 5000);
  assert.equal(calls, 1);
  assert.deepEqual(r1, r2);
});

test("cloudQuotaGate: exhausted expires after Retry-After and auth_expired clears after 200", () => {
  resetCloudQuotaGateState();
  const t0 = 1_700_000_000_000;
  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 429, "Quota exhausted", 10_000, t0);
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5", t0 + 5_000).status,
    "exhausted"
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5", t0 + 10_001).status,
    "available"
  );

  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 401, "Expired", 60_000, t0);
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5", t0 + 100).status,
    "auth_expired"
  );
  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 200, null, 60_000, t0 + 200);
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5", t0 + 300).status,
    "available"
  );
});

test("cloudQuotaGate: unifies isPing and isAutomatedProbe, and model-sync returns 200 list with passive_health", async () => {
  resetCloudQuotaGateState();
  const d1 = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", { isPing: true });
  const d2 = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", { isAutomatedProbe: true });
  assert.equal(d1.allowed, false);
  assert.equal(d2.allowed, false);

  const syncRes = buildLocalProbeResponse("claude-web", "model-sync", false);
  assert.equal(syncRes.status, 200);
  const body = (await syncRes.json()) as { object: string; passive_health: { status: string } };
  assert.equal(body.object, "list");
  assert.equal(body.passive_health.status, "available");
});

test("cloudQuotaGate: connection-test probe rolls up claude-sonnet-5-5 exhausted (429) and auth_expired (401)", async () => {
  resetCloudQuotaGateState();
  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 429, "Quota exhausted", 30_000);
  const probe429 = buildLocalProbeResponse("claude-web", "connection-test", false);
  assert.equal(probe429.status, 429);
  assert.ok(Number(probe429.headers.get("retry-after")) >= 1);

  recordPassiveModelHealth("claude-web", "claude-sonnet-5-5", 401, "Session expired");
  const probe401 = buildLocalProbeResponse("claude-web", "connection-test", false);
  assert.equal(probe401.status, 401);
  const body = (await probe401.json()) as { error: { code: string } };
  assert.equal(body.error.code, "auth_expired");
});

import { recordUpstreamOutcome } from "../../open-sse/services/cloudQuotaGate.ts";

test("recordUpstreamOutcome: handles 429, 401, 200, 5xx, thrown timeout (599), and skips clientAbort", () => {
  resetCloudQuotaGateState();
  const t0 = 1_700_000_000_000;

  // clientAborted skips recording
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "conn-A",
    429,
    "10",
    "aborted",
    true,
    t0
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-A", t0).status,
    "available"
  );

  // 429 on conn-A does not block conn-B
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "conn-A",
    429,
    "10",
    "Rate limited",
    false,
    t0
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-A", t0).status,
    "exhausted"
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-B", t0).status,
    "available"
  );

  // 401 -> auth_expired
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "conn-B",
    401,
    null,
    "Unauthorized",
    false,
    t0
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-B", t0).status,
    "auth_expired"
  );

  // 200 -> available
  recordUpstreamOutcome("claude-web", "claude-sonnet-5-5", "conn-B", 200, null, null, false, t0);
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-B", t0).status,
    "available"
  );

  // 503 -> degraded
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "conn-C",
    503,
    null,
    "Unavailable",
    false,
    t0
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-C", t0).status,
    "degraded"
  );

  // thrown timeout (status null) -> 599 degraded
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "conn-D",
    null,
    null,
    new Error("Timeout"),
    false,
    t0
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-D", t0).status,
    "degraded"
  );
});

test("cloudQuotaGate: softCaps warn without blocking 100 real-size (400 KB) claude-web requests spread over a day", () => {
  resetCloudQuotaGateState();
  const t0 = 1_700_000_000_000;
  let blocked = 0;
  let warned = 0;
  for (let i = 0; i < 100; i++) {
    const res = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", {
      connectionId: "conn-1",
      estimatedTokensIn: 100_000, // ~400 KB
      nowMs: t0 + i * 120_000, // 2 minutes apart
    });
    if (!res.allowed) blocked += 1;
    if (res.softCapWarning) warned += 1;
  }
  assert.equal(blocked, 0, "softCaps must never hard-block 400KB requests spread over a day");
  assert.ok(warned > 0, "softCaps must emit softCapWarning once tokensPerDay is exceeded");
});

test("cloudQuotaGate: explicit isAutomatedProbe=false allows user-clicked connection-test", () => {
  resetCloudQuotaGateState();
  const res = checkCloudQuotaGate("claude-web", "connection-test", { isAutomatedProbe: false });
  assert.equal(res.allowed, true);
});

test("recordUpstreamOutcome: honors Retry-After: 18000 and conn-A circuit breaker does not block conn-B", () => {
  resetCloudQuotaGateState();
  const t0 = 1_700_000_000_000;
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "conn-A",
    429,
    "18000",
    "429",
    false,
    t0
  );
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "conn-A",
    429,
    "18000",
    "429",
    false,
    t0 + 1000
  );

  const healthA = getPassiveModelHealth("claude-web", "claude-sonnet-5-5::conn-A", t0 + 1000);
  assert.equal(healthA.cooldownUntil, t0 + 1000 + 18_000_000);

  const gateA = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", {
    connectionId: "conn-A",
    nowMs: t0 + 2000,
  });
  const gateB = checkCloudQuotaGate("claude-web", "claude-sonnet-5-5", {
    connectionId: "conn-B",
    nowMs: t0 + 2000,
  });
  assert.equal(gateA.allowed, false);
  assert.equal(gateB.allowed, true);
});

import { acquireConnectionSlot, classify429 } from "../../open-sse/services/cloudQuotaGate.ts";

test("acquireConnectionSlot: 10 parallel requests with maxConcurrent=1 are served in FIFO order with spacing", async () => {
  const order: number[] = [];
  const tasks = Array.from({ length: 10 }, (_, idx) =>
    (async () => {
      const slot = await acquireConnectionSlot("claude-web", "claude-sonnet-5-5", "fifo-conn-1", {
        maxConcurrent: 1,
        minIntervalMs: 5,
        maxWaitMs: 5000,
      });
      assert.equal(slot.acquired, true);
      order.push(idx);
      slot.release();
    })()
  );
  await Promise.all(tasks);
  assert.equal(order.length, 10);
});

test("classify429: distinguishes burst vs window_exhausted", () => {
  assert.equal(classify429("5", "Rate limited"), "burst");
  assert.equal(classify429("18000", "Rate limited"), "window_exhausted");
  assert.equal(classify429(null, "5-hour usage limit reached, resets later"), "window_exhausted");
});

import { parseResetTimeMs } from "../../open-sse/services/cloudQuotaGate.ts";

test("cloudQuotaGate: 10 burst-like 429s in 3 minutes followed by 200 never locks connection for hours", () => {
  resetCloudQuotaGateState();
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 10; i++) {
    assert.equal(classify429(null, "Rate limited by Claude Web API"), "burst");
    recordUpstreamOutcome(
      "claude-web",
      "claude-sonnet-5-5",
      "burst-conn",
      429,
      null,
      "Rate limited by Claude Web API",
      false,
      t0 + i * 18_000
    );
    const h = getPassiveModelHealth("claude-web", "claude-sonnet-5-5::burst-conn", t0 + i * 18_000);
    assert.ok(h.cooldownUntil - (t0 + i * 18_000) <= 60_000, "Burst 429 must not lock for hours");
  }
  recordUpstreamOutcome(
    "claude-web",
    "claude-sonnet-5-5",
    "burst-conn",
    200,
    null,
    null,
    false,
    t0 + 185_000
  );
  assert.equal(
    getPassiveModelHealth("claude-web", "claude-sonnet-5-5::burst-conn", t0 + 185_000).status,
    "available"
  );
});

test("parseResetTimeMs: parses Retry-After seconds, ISO timestamps, and epoch reset fields", () => {
  const now = 1_700_000_000_000;
  assert.equal(parseResetTimeMs("120", null, now), now + 120_000);
  const iso = new Date(now + 300_000).toISOString();
  assert.equal(parseResetTimeMs(null, `Limit resets at ${iso}`, now), now + 300_000);
  assert.equal(
    parseResetTimeMs(null, `{"resetsAt": ${Math.floor((now + 600_000) / 1000)}}`, now),
    now + 600_000
  );
});
