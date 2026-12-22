import test from "node:test";
import assert from "node:assert/strict";
import { isTpdRateLimit, parseTpdLimitFromText } from "../../open-sse/services/dailyQuotaReset.ts";
import {
  isDailyQuotaExhausted,
  checkFallbackError,
} from "../../open-sse/services/accountFallback.ts";

test("tokensPerDay 429 is classified as TPD rate limit and daily quota exhausted", () => {
  const msg = "tokensPerDay (2000000) exceeded for kilocode/nvidia/nemotron-3.5-super-vl:free";
  assert.equal(isTpdRateLimit(msg), true);
  assert.equal(isDailyQuotaExhausted(msg), true);
  assert.equal(isTpdRateLimit("rate limit exceeded"), false);
  assert.equal(isDailyQuotaExhausted("rate limit exceeded"), false);
});

test("checkFallbackError marks tokensPerDay 429 as dailyQuotaExhausted with daily reset cooldown", () => {
  const dailyReset = { timezone: "UTC", hour: 0, nowMs: Date.UTC(2026, 11, 22, 20, 0, 0) };
  const tpdRes = checkFallbackError(
    429,
    JSON.stringify({
      error: {
        message: "tokensPerDay (2000000) exceeded for kilocode/nvidia/nemotron-3.5-super-vl:free",
        type: "rate_limit_error",
      },
    }),
    0,
    null,
    "kilocode",
    null,
    null,
    null,
    null,
    dailyReset
  );
  assert.equal(tpdRes.shouldFallback, true);
  assert.equal(tpdRes.dailyQuotaExhausted, true);
  assert.equal(tpdRes.cooldownMs, 4 * 3600 * 1000);

  const genericRes = checkFallbackError(
    429,
    JSON.stringify({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }),
    0,
    null,
    "kilocode",
    null,
    null,
    null,
    null,
    dailyReset
  );
  assert.equal(genericRes.shouldFallback, true);
  assert.notEqual(genericRes.dailyQuotaExhausted, true);
  assert.ok((genericRes.cooldownMs ?? 0) < 4 * 3600 * 1000);
});

test("parseTpdLimitFromText extracts limit from tokensPerDay (N) format", () => {
  assert.equal(
    parseTpdLimitFromText(
      "tokensPerDay (2000000) exceeded for kilocode/nvidia/nemotron-3.5-super-vl:free"
    ),
    2000000
  );
  assert.equal(parseTpdLimitFromText("limit: 500000"), 500000);
  assert.equal(parseTpdLimitFromText("rate limit exceeded"), null);
});
