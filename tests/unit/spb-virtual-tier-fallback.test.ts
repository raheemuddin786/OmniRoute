import assert from "node:assert/strict";
import test from "node:test";

import { handleComboChat } from "../../open-sse/services/combo.ts";

test("handleComboChat falls back to second candidate when first returns 429 for spb virtual tier", async () => {
  const attempted: string[] = [];

  const res = await handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    combo: {
      name: "spb:tier_3_local",
      strategy: "priority",
      models: ["openrouter/first-rate-limited:free", "openrouter/second-healthy:free"],
    },
    handleSingleModel: async (_body, targetModel) => {
      attempted.push(targetModel);
      if (targetModel === "openrouter/first-rate-limited:free") {
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: "ok", model: targetModel }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as Parameters<typeof handleComboChat>[0]);

  assert.equal(res.status, 200);
  assert.ok(attempted.includes("openrouter/first-rate-limited:free"));
  assert.equal(attempted[attempted.length - 1], "openrouter/second-healthy:free");
});

import { resolveTierCandidateModels } from "../../open-sse/services/spbFreeTierAutoConfig.ts";

test("resolveTierCandidateModels returns empty when tierProviders has no matching synced models", () => {
  const res = resolveTierCandidateModels("local", [], {
    onlyFreeTierModels: true,
    tierMode: "user",
    tierProviders: ["nonexistent-provider-xyz"],
  });
  assert.deepEqual(res, []);
});

import { getDbInstance } from "../../src/lib/db/core.ts";

test("resolveTierCandidateModels excludes static models missing from syncedAvailableModels while keeping unsynced providers", () => {
  const db = getDbInstance();
  db.prepare(
    "INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES ('syncedAvailableModels', 'openrouter:test-conn', ?)"
  ).run(JSON.stringify([{ id: "liquid/lfm-3-1.7b:free" }]));

  const res = resolveTierCandidateModels("local", [], {
    onlyFreeTierModels: true,
    tierMode: "free",
  });

  // Static openrouter entries not in syncedAvailableModels (e.g. stealth/ox-alpha) are excluded
  assert.ok(!res.includes("openrouter/stealth/ox-alpha"));
  // Providers with no syncedAvailableModels rows are not silently dropped
  assert.ok(res.some((m) => !m.startsWith("openrouter/")));
});
