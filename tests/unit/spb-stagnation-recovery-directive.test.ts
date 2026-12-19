import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-spb-stagnation-"));
process.env.DATA_DIR = tmpDir;
process.env.OMNIROUTE_DATA_DIR = tmpDir;

const { processSmartProxyRouting } = await import("../../open-sse/services/spb/proxyBridge.ts");
const { saveCheckpoint } = await import("../../src/lib/db/spbState.ts");

const EXPECTED_RESUME_INSTRUCTION =
  "Do not re-read already-inspected files or restart from scratch; resume from your latest findings and act on the user's latest message.";

test("SPB stagnation recovery directive instructs not to re-read/restart and acts on latest message", async () => {
  const sessionId = `spb-stagnation-${Date.now()}`;
  const firstOnly = await processSmartProxyRouting({
    sessionId,
    messages: [{ role: "user", content: "Old task A: inspect the repo" }],
    spbProfile: "default",
  });

  saveCheckpoint({
    sessionId,
    promptAnchorHash: firstOnly.intent.promptAnchorHash,
    taskPhase: "EXPLORATION",
    modelTier: "tier_2_resilient",
    statePayload: JSON.stringify({}),
    consecutiveReads: 3,
    stagnationRecovered: 0,
    createdAt: Date.now(),
  });

  const decision = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Old task A: inspect the repo" },
      { role: "assistant", content: "Reading files..." },
      { role: "user", content: "Latest task B: check /tmp/foo and answer directly" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "read_file", input: { path: "/tmp/foo" } }],
      } as unknown as { role: string; content: string },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "File contents of /tmp/foo" }],
      } as unknown as { role: string; content: string },
    ],
    spbProfile: "default",
  });

  assert.notEqual(
    decision.intent.promptAnchorHash,
    firstOnly.intent.promptAnchorHash,
    "promptAnchorHash must follow the latest user message, not stay pinned to the first"
  );
  assert.equal(
    decision.intent.originalPrompt,
    "Latest task B: check /tmp/foo and answer directly",
    "tool_result-only last turn must still anchor to the latest real user message"
  );

  // Short continuation ("continue") keeps the earlier substantive anchor
  const continueDecision = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Old task A: inspect the repo" },
      { role: "assistant", content: "Reading files..." },
      { role: "user", content: "Latest task B: check /tmp/foo and answer directly" },
      { role: "assistant", content: "Checking..." },
      { role: "user", content: "continue" },
    ],
    spbProfile: "default",
  });
  assert.equal(
    continueDecision.intent.originalPrompt,
    "Latest task B: check /tmp/foo and answer directly",
    "short continuation 'continue' must keep the earlier substantive anchor"
  );

  // Empty latest human text does not produce an empty anchor
  const emptyDecision = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Latest task B: check /tmp/foo and answer directly" },
      { role: "assistant", content: "Checking..." },
      { role: "user", content: "" },
    ],
    spbProfile: "default",
  });
  assert.equal(
    emptyDecision.intent.originalPrompt,
    "Latest task B: check /tmp/foo and answer directly",
    "empty latest human text must not produce an empty anchor"
  );

  const outbound = JSON.stringify(decision.enhancedMessages ?? []);
  assert.ok(
    outbound.includes(EXPECTED_RESUME_INSTRUCTION),
    "Outbound payload must include anti-reread / latest-message recovery instruction"
  );
  assert.ok(
    outbound.includes("Latest task B: check /tmp/foo and answer directly"),
    "Outbound payload must preserve the latest user message"
  );

  // Planning phase also receives the shared resume instruction on stagnation
  const planSessionId = `spb-stagnation-plan-${Date.now()}`;
  saveCheckpoint({
    sessionId: planSessionId,
    promptAnchorHash: "anchor-plan",
    taskPhase: "ARCHITECTURAL_PLANNING",
    modelTier: "tier_1_apex",
    statePayload: JSON.stringify({}),
    consecutiveReads: 3,
    stagnationRecovered: 0,
    createdAt: Date.now(),
  });

  const planDecision = await processSmartProxyRouting({
    sessionId: planSessionId,
    messages: [
      { role: "user", content: "Design the architecture plan for auth" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t2", name: "read_file", input: { path: "/tmp/bar" } }],
      } as unknown as { role: string; content: string },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t2", content: "Auth file contents" }],
      } as unknown as { role: string; content: string },
    ],
    spbProfile: "default",
  });

  const planOutbound = JSON.stringify(planDecision.enhancedMessages ?? []);
  assert.ok(
    planOutbound.includes(EXPECTED_RESUME_INSTRUCTION),
    "Planning-phase stagnation directive must also include the shared resume instruction"
  );
});
