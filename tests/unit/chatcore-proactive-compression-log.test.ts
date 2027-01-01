import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const provider = "kiro";
const model = "claude-opus-5.5";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatcore-compression-log-"));
process.env.DATA_DIR = dir;

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error("offline test: network forbidden");
};

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { KiroExecutor } = await import("../../open-sse/executors/kiro.ts");
const { createCombo } = await import("../../src/lib/db/combos.ts");
const { updateCompressionSettings } = await import("../../src/lib/db/compression.ts");
const { resetDbInstance } = await import("../../src/lib/db/core.ts");

const comboName = "proactive-log-test-combo";
const originalExecute = KiroExecutor.prototype.execute;

test.before(async () => {
  await updateCompressionSettings({ enabled: true, defaultMode: "lite", autoTriggerTokens: 0 });
  await createCombo({
    name: comboName,
    models: [`${provider}/${model}`],
    context_length: 2000,
  } as never);
  KiroExecutor.prototype.execute = async function ({ body }) {
    return {
      url: "https://example.invalid",
      headers: {},
      transformedBody: body,
      response: new Response(
        JSON.stringify({
          id: "test",
          object: "chat.completion",
          model,
          choices: [
            { index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
    };
  };
});

test.after(async () => {
  KiroExecutor.prototype.execute = originalExecute;
  globalThis.fetch = originalFetch;
  resetDbInstance();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("proactive compression: when triggered but not compressed, log does not say 'already fits within target'", async () => {
  const infoLines: string[] = [];
  const debugLines: string[] = [];
  const log = {
    info: (tag: string, msg: string) => infoLines.push(`[${tag}] ${msg}`),
    debug: (tag: string, msg: string) => debugLines.push(`[${tag}] ${msg}`),
    warn: () => {},
    error: () => {},
  };

  // With context_length = 2000, proactive threshold is 1400, while compressContext
  // targetTokens is 1700 (2000 - 300 reserve). A ~1500-token message triggers
  // proactive compression (1500 > 1400), but compressContext returns compressed: false
  // because currentTokens <= targetTokens.
  const body = {
    model,
    stream: false,
    max_tokens: 64,
    messages: [{ role: "user", content: "word ".repeat(1190) }],
  };

  await handleChatCore({
    body,
    modelInfo: { provider, model, extendedContext: false },
    credentials: { accessToken: "offline-placeholder" },
    isCombo: true,
    comboName,
    userAgent: "unit-test",
    log,
  } as never);

  const triggered = infoLines.some((line) => line.includes("Proactive compression triggered:"));
  assert.ok(
    triggered,
    `Expected 'Proactive compression triggered:' in info logs, got info=${JSON.stringify(infoLines)} debug=${JSON.stringify(debugLines)}`
  );

  const hasContradictoryLog = debugLines.some((line) =>
    line.includes("Compression not applied: context already fits within target")
  );
  assert.equal(
    hasContradictoryLog,
    false,
    `Contradictory log emitted after trigger: ${JSON.stringify(debugLines)}`
  );

  const hasAccurateLog = debugLines.some((line) =>
    line.includes("Compression not applied: compression did not reduce context below target")
  );
  assert.ok(
    hasAccurateLog,
    `Expected accurate 'Compression not applied' reason in debug logs, got: ${JSON.stringify(debugLines)}`
  );
});

test("proactive compression: when compression succeeds, logs 'Context compressed:'", async () => {
  const infoLines: string[] = [];
  const log = {
    info: (tag: string, msg: string) => infoLines.push(`[${tag}] ${msg}`),
    debug: () => {},
    warn: () => {},
    error: () => {},
  };

  const history = Array.from({ length: 12 }, (_, index) => [
    { role: "user", content: `Question ${index}: ${"context ".repeat(60)}` },
    { role: "assistant", content: `Answer ${index}: ${"history ".repeat(60)}` },
  ]).flat();

  const body = {
    model,
    stream: false,
    max_tokens: 64,
    messages: [
      { role: "system", content: "You are helpful." },
      ...history,
      { role: "user", content: "Final question?" },
    ],
  };

  await handleChatCore({
    body,
    modelInfo: { provider, model, extendedContext: false },
    credentials: { accessToken: "offline-placeholder" },
    isCombo: true,
    comboName,
    userAgent: "unit-test",
    log,
  } as never);

  assert.ok(
    infoLines.some((line) => line.includes("Proactive compression triggered:")),
    `Expected 'Proactive compression triggered:' in info logs, got: ${JSON.stringify(infoLines)}`
  );
  assert.ok(
    infoLines.some((line) => line.includes("Context compressed:")),
    `Expected 'Context compressed:' in info logs, got: ${JSON.stringify(infoLines)}`
  );
});
