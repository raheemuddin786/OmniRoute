import test from "node:test";
import assert from "node:assert/strict";
import { checkFallbackError } from "../../open-sse/services/accountFallback.ts";

test("claude-web 401 Session expired or invalid is marked as permanent auth/deactivated error", () => {
  const result = checkFallbackError(401, "Session expired or invalid", 0, null, "claude-web");
  assert.equal(result.shouldFallback, true);
  assert.ok(result.cooldownMs > 0, `expected cooldownMs > 0, got ${result.cooldownMs}`);
});
