import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { resolveSessionDedupMarkers } from "../../open-sse/executors/claude-web/session.ts";
import { extractClaudeWebImages } from "../../open-sse/executors/claude-web/attachments.ts";
import { sessionDedupEngine } from "../../open-sse/services/compression/engines/session-dedup/index.ts";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("resolveSessionDedupMarkers restores markers produced by sessionDedupEngine when dedupMap is absent", () => {
  const repeatedBlock = [
    "function verifyDeduplicatedPayload(input: string): boolean {",
    "  const normalized = input.trim().toLowerCase();",
    "  if (normalized.length === 0) return false;",
    "  if (normalized.includes('invalid')) return false;",
    "  return normalized.startsWith('ok') || normalized.length > 10;",
    "}",
  ].join("\n");

  const originalMessages = [
    { role: "user", content: `First turn:\n${repeatedBlock}` },
    { role: "assistant", content: "Acknowledged." },
    { role: "user", content: `Second turn:\n${repeatedBlock}` },
    { role: "assistant", content: "Done." },
    { role: "user", content: "Final question." },
  ];

  const compressed = sessionDedupEngine.apply(
    { messages: originalMessages },
    { stepConfig: { minBlockChars: 80 } }
  );

  assert.equal(compressed.compressed, true);
  const compressedMessages = (
    compressed.body as { messages: Array<{ role: string; content: string }> }
  ).messages;
  assert.ok(compressedMessages[2].content.includes("[dedup:ref sha="));

  const resolved = resolveSessionDedupMarkers(compressedMessages, undefined);
  assert.equal(resolved[2].content, originalMessages[2].content);
  assert.ok(!resolved[2].content.includes("[dedup:ref"));
});

test("extractClaudeWebImages accepts images inside OMNIROUTE_CLAUDE_WEB_ALLOWED_ROOTS and rejects outside or escaping symlinks", () => {
  const baseDir = fs.mkdtempSync(path.join("/var/tmp", "omniroute-img-test-"));
  const allowedDir = path.join(baseDir, "allowed");
  const outsideDir = path.join(baseDir, "outside");
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const allowedImg = path.join(allowedDir, "allowed.png");
  const outsideImg = path.join(outsideDir, "outside.png");
  const escapingSymlink = path.join(allowedDir, "escape.png");

  const pngBuf = Buffer.from(PNG_1X1_BASE64, "base64");
  fs.writeFileSync(allowedImg, pngBuf);
  fs.writeFileSync(outsideImg, pngBuf);
  fs.symlinkSync(outsideImg, escapingSymlink);

  const prevEnv = process.env.OMNIROUTE_CLAUDE_WEB_ALLOWED_ROOTS;
  process.env.OMNIROUTE_CLAUDE_WEB_ALLOWED_ROOTS = allowedDir;

  try {
    const okRes = extractClaudeWebImages([
      { role: "user", content: `Check [Image: source: ${allowedImg}]` },
    ]);
    assert.equal(okRes.length, 1);

    const outRes = extractClaudeWebImages([
      { role: "user", content: `Check [Image: source: ${outsideImg}]` },
    ]);
    assert.equal(outRes.length, 0);

    const symRes = extractClaudeWebImages([
      { role: "user", content: `Check [Image: source: ${escapingSymlink}]` },
    ]);
    assert.equal(symRes.length, 0);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.OMNIROUTE_CLAUDE_WEB_ALLOWED_ROOTS;
    } else {
      process.env.OMNIROUTE_CLAUDE_WEB_ALLOWED_ROOTS = prevEnv;
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
