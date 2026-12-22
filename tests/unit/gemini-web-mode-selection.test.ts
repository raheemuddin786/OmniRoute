import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveGeminiModelMode,
  selectGeminiUiMode,
} from "../../open-sse/executors/gemini-web/modeSelection.ts";

test("resolveGeminiModelMode resolves gemini-helium and gemini-neon strictly", () => {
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

test("selectGeminiUiMode clicks matching menu item and still rejects indicator_mismatch", async () => {
  const neon = resolveGeminiModelMode("gemini-4-neon");
  assert.ok(neon);

  let activeText = "Auto";
  const page = {
    async waitForSelector(selector: string) {
      if (selector.includes("bard-mode-menu-button") && selector.includes(".mode-title")) {
        return {
          async click() {},
          async innerText() {
            return activeText;
          },
        };
      }
      return {
        async click() {},
        async innerText() {
          return activeText;
        },
      };
    },
    async $$() {
      return [
        {
          async innerText() {
            return "Everyday help\nHelium";
          },
          async click() {
            activeText = "Helium";
          },
        },
        {
          async innerText() {
            return "Deeper analysis\nNeon";
          },
          async click() {
            activeText = "Neon";
          },
        },
      ];
    },
  };

  const okResult = await selectGeminiUiMode(page as never, neon);
  assert.equal(okResult.confirmed, true);

  activeText = "Auto";
  const mismatchPage = {
    ...page,
    async $$() {
      return [];
    },
  };
  const failResult = await selectGeminiUiMode(mismatchPage as never, neon);
  assert.equal(failResult.confirmed, false);
  if (!failResult.confirmed) {
    assert.equal(failResult.reason, "indicator_mismatch");
  }
});
