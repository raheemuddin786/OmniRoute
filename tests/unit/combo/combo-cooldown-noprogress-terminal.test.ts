/**
 * Regression coverage for stopping combo cooldown re-dispatch spin when
 * consecutive cooldown waits make no forward progress (the same target set
 * remains blocked by transient model lockouts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omr-combo-noprogress-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "test-combo-noprogress-secret";

const core = await import("../../../src/lib/db/core.ts");
const { handleComboChat } = await import("../../../open-sse/services/combo.ts");
const { clearAllModelLockouts } = await import("../../../open-sse/services/accountFallback.ts");

function createLog() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function rateLimit(retryAfterMs: number) {
  return new Response(
    JSON.stringify({
      error: { message: "rate limited (429)" },
      retryAfter: new Date(Date.now() + retryAfterMs).toISOString(),
    }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
}

test.beforeEach(() => {
  clearAllModelLockouts();
});

test.after(() => {
  clearAllModelLockouts();
  try {
    core.resetDbInstance();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* best effort */
  }
});

test("stops cooldown re-dispatch spin on first no-progress pass for persistently locked target", async () => {
  let calls = 0;
  const res = await handleComboChat({
    body: { model: "default" },
    combo: {
      name: `noprogress-${Math.random().toString(16).slice(2, 8)}`,
      strategy: "priority",
      models: ["openai/gpt-4"],
      config: {
        maxRetries: 0,
        retryDelayMs: 0,
        fallbackDelayMs: 0,
        maxSetRetries: 0,
        setRetryDelayMs: 0,
      },
    },
    handleSingleModel: async () => {
      calls += 1;
      return rateLimit(5_000);
    },
    isModelAvailable: async () => true,
    log: createLog() as never,
    settings: {
      modelLockout: {
        enabled: true,
        errorCodes: [403, 429],
        baseCooldownMs: 5_000,
        maxCooldownMs: 60_000,
        maxBackoffSteps: 0,
        useExponentialBackoff: false,
      },
      resilienceSettings: {
        comboCooldownWait: {
          enabled: true,
          maxWaitMs: 100,
          maxAttempts: 5,
          budgetMs: 30_000,
        },
      },
    },
    allCombos: null,
  });

  assert.ok(
    calls >= 1 && calls <= 2,
    `expected 1-2 dispatch attempts before no-progress stop, got ${calls}`
  );
  assert.equal(res.status, 429, `expected terminal 429, got ${res.status}`);
});
