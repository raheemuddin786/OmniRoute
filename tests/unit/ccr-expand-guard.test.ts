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

test("expandCcr: detects unresolved [dedup:ref sha=<8hex>] and ignores non-matching user text", () => {
  assert.equal(hasUnresolvedCcrMarkers("See [dedup:ref sha=a1b2c3d4]"), true);
  assert.throws(
    () => assertNoUnresolvedCcrMarkers([{ role: "user", content: "[dedup:ref sha=deadbeef]" }]),
    /Unresolved CCR compression marker/
  );
  // User text that merely resembles a marker (wrong length / non-hex) must not trigger
  assert.equal(hasUnresolvedCcrMarkers("Example: [dedup:ref sha=not-hex] or [CCR retrieve hash=123]"), false);
});
