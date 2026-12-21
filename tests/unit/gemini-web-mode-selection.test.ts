import test from "node:test";
import assert from "node:assert/strict";
import { resolveGeminiModelMode } from "../../open-sse/executors/gemini-web/modeSelection.ts";

test("resolveGeminiModelMode resolves gemini-4-helium and gemini-4-neon strictly", () => {
  const helium = resolveGeminiModelMode("gemini-4-helium");
  assert.ok(helium);
  assert.equal(helium.isDefault, false);
  assert.ok(helium.expectedIndicatorPattern?.test("Helium"));
  assert.equal(helium.expectedIndicatorPattern?.test("Neon"), false);

  const neon = resolveGeminiModelMode("gemini-4-neon");
  assert.ok(neon);
  assert.equal(neon.isDefault, false);
  assert.ok(neon.expectedIndicatorPattern?.test("Neon"));
  assert.equal(neon.expectedIndicatorPattern?.test("Helium"), false);
});
