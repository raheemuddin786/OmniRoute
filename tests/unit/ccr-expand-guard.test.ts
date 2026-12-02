import test from "node:test";
import assert from "node:assert/strict";
import {
  hasUnresolvedCcrMarkers,
  assertNoUnresolvedCcrMarkers,
} from "../../open-sse/services/compression/engines/ccr/expandCcr.ts";

test("expandCcr: detects and rejects unresolved CCR markers on fresh install", () => {
  const unresolved = "Please review [CCR retrieve hash=abcdef0123456789abcdef01 chars=500]";
  assert.equal(hasUnresolvedCcrMarkers(unresolved), true);
  assert.throws(
    () => assertNoUnresolvedCcrMarkers([{ role: "user", content: unresolved }]),
    /Unresolved CCR compression marker/
  );
});

test("expandCcr: allows normal text and image_url parts without false positives", () => {
  assert.equal(hasUnresolvedCcrMarkers("Normal prompt text"), false);
  assert.doesNotThrow(() =>
    assertNoUnresolvedCcrMarkers([
      {
        role: "user",
        content: [
          { type: "text", text: "Describe this image" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ])
  );
});

test("expandCcr: detects unresolved [dedup:ref sha=<24hex>] and ignores non-matching user text", () => {
  assert.equal(hasUnresolvedCcrMarkers("See [dedup:ref sha=a1b2c3d4e5f60718293a4b5c]"), true);
  assert.throws(
    () => assertNoUnresolvedCcrMarkers([{ role: "user", content: "[dedup:ref sha=deadbeef0123456789abcdef]" }]),
    /Unresolved CCR compression marker/
  );
  // User text that merely resembles a marker (wrong length / non-hex) must not trigger
  assert.equal(hasUnresolvedCcrMarkers("Example: [dedup:ref sha=not-hex] or [CCR retrieve hash=123]"), false);
});

import { expandTextCcrMarkers } from "../../open-sse/services/compression/engines/ccr/expandCcr.ts";

test("expandCcr: base64 PNG survives byte-for-byte in OpenAI and Anthropic shapes", () => {
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const openaiUrl = `data:image/png;base64,${pngB64}`;
  assert.equal(expandTextCcrMarkers(openaiUrl), openaiUrl);
  assert.doesNotThrow(() =>
    assertNoUnresolvedCcrMarkers([
      { role: "user", content: [{ type: "image_url", image_url: { url: openaiUrl } }] },
      { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } }] },
    ])
  );
});

test("expandCcr: detects unresolved 24-hex [dedup:ref sha=51bc33e4bfef6cbe1fcb130f] marker", () => {
  assert.equal(hasUnresolvedCcrMarkers("Text\n[dedup:ref sha=51bc33e4bfef6cbe1fcb130f]"), true);
  assert.throws(
    () => assertNoUnresolvedCcrMarkers([{ role: "user", content: "[dedup:ref sha=51bc33e4bfef6cbe1fcb130f]" }]),
    /Unresolved CCR compression marker/
  );
});
