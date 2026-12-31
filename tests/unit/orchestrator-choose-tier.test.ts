import test from "node:test";
import assert from "node:assert/strict";
import { chooseTier } from "../../src/lib/orchestrator/dagPlanner.ts";

test("chooseTier routes fix/bug/error prompts with large contextLength (> 12000) to reasoning", () => {
  const result = chooseTier(
    "code",
    "fix the bug causing an error in auth",
    false,
    false,
    12001,
    null
  );
  assert.equal(result.tier, "reasoning");
});

test("chooseTier routes fix/bug/error prompts with long prompt (> 400 chars) to reasoning", () => {
  const longPrompt = "fix this failing test: " + "a".repeat(400);
  const result = chooseTier("code", longPrompt, false, false, 500, null);
  assert.equal(result.tier, "reasoning");
});

test("chooseTier routes hasTools=true with long prompt (> 400 chars) to reasoning", () => {
  const longPrompt = "Run diagnostics on the cluster: " + "x".repeat(400);
  const result = chooseTier("general", longPrompt, true, false, 500, null);
  assert.equal(result.tier, "reasoning");
});

test("chooseTier routes hasTools=true with large contextLength (> 12000) to reasoning", () => {
  const result = chooseTier("general", "check status", true, false, 15000, null);
  assert.equal(result.tier, "reasoning");
});

test("chooseTier routes hasTools=true with reasoning intent to reasoning", () => {
  const result = chooseTier("reasoning", "analyze the trade-offs", true, false, 200, null);
  assert.equal(result.tier, "reasoning");
});

test("chooseTier routes small code prompt without complexity to coding", () => {
  const result = chooseTier("code", "fix typo in function name", false, false, 200, null);
  assert.equal(result.tier, "coding");
});

test("chooseTier routes small tool-enabled general prompt to coding", () => {
  const result = chooseTier("general", "list files", true, false, 200, null);
  assert.equal(result.tier, "coding");
});

test("chooseTier routes short plain request to basic", () => {
  const result = chooseTier("general", "hello", false, false, 50, null);
  assert.equal(result.tier, "basic");
});
