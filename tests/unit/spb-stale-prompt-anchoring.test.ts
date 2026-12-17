import "../_setup/isolateDataDir.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { saveCheckpoint, getCheckpoint } from "../../src/lib/db/spbState.ts";
import { processSmartProxyRouting } from "../../open-sse/services/spb/proxyBridge.ts";

test("SPB anchors to new user prompt B even when a user-role system-reminder follows it", async () => {
  const sessionId = `spb-stale-b-${Date.now()}`;
  saveCheckpoint({
    sessionId,
    promptAnchorHash: "sha256:spb_old_anchor",
    taskPhase: "CODE_GENERATION",
    modelTier: "tier_2_resilient",
    statePayload: JSON.stringify({ messagesCount: 10 }),
    guidanceContract: {
      supervisorTier: "tier_2_resilient",
      taskSpecification: "Task A: refactor old auth module",
      instructions: ["Task A: refactor old auth module"],
      constraints: ["do not commit without approval"],
    },
    consecutiveReads: 0,
    stagnationRecovered: 0,
    createdAt: Date.now(),
  });

  const decisionB = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "system", content: "<system-reminder>Rule: do not commit</system-reminder>" },
      { role: "user", content: "Task A: refactor old auth module" },
      { role: "assistant", content: "Done with Task A." },
      { role: "user", content: "Task B: fix memory retrieval bug" },
      { role: "user", content: "<system-reminder>Standing rule: do not commit</system-reminder>" },
    ],
  });

  const outboundB = JSON.stringify(decisionB.enhancedMessages ?? []);
  assert.ok(outboundB.includes("do not commit"), "Standing rule 'do not commit' must survive");

  const gcAfterB = getCheckpoint(sessionId)?.guidanceContract as
    { taskSpecification?: string; instructions?: string[] } | undefined;
  assert.ok(
    gcAfterB?.taskSpecification?.includes("Task B: fix memory retrieval bug"),
    `Expected Task B, got: ${gcAfterB?.taskSpecification}`
  );
  assert.ok(
    !gcAfterB?.instructions?.some((i) => i.includes("Task A")),
    "Stale Task A must not remain in priorInstructions"
  );
});

test("SPB keeps current task B on 'ok'/'continue' even with trailing system-reminder", async () => {
  const sessionId = `spb-stale-cont-${Date.now()}`;
  await processSmartProxyRouting({
    sessionId,
    messages: [{ role: "user", content: "Task B: fix memory retrieval bug" }],
  });

  await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Task B: fix memory retrieval bug" },
      { role: "assistant", content: "Checking retrieval.ts..." },
      { role: "user", content: "ok" },
      { role: "user", content: "<system-reminder>Standing rule: do not commit</system-reminder>" },
    ],
  });

  const gc = getCheckpoint(sessionId)?.guidanceContract as
    { taskSpecification?: string } | undefined;
  assert.ok(
    gc?.taskSpecification?.includes("Task B: fix memory retrieval bug"),
    "Continuation ('ok') with trailing reminder must keep Task B"
  );
});

test("SPB keeps current task B on OpenAI and Anthropic tool_result turns", async () => {
  const sessionId = `spb-stale-tool-${Date.now()}`;
  await processSmartProxyRouting({
    sessionId,
    messages: [{ role: "user", content: "Task B: fix memory retrieval bug" }],
  });

  await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Task B: fix memory retrieval bug" },
      { role: "assistant", content: "" },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] as unknown as string,
      },
    ],
  });

  const gc = getCheckpoint(sessionId)?.guidanceContract as
    { taskSpecification?: string } | undefined;
  assert.ok(
    gc?.taskSpecification?.includes("Task B: fix memory retrieval bug"),
    "Anthropic tool_result turn must keep Task B"
  );
});

test("SPB sequence: 'Fix X, do not commit' -> 'Now fix Y' -> system-reminder -> 'ok' keeps 'do not commit' and 'fix Y'", async () => {
  const sessionId = `spb-seq-${Date.now()}`;
  const keepsRule = (messages: unknown) =>
    JSON.stringify(messages ?? [])
      .toLowerCase()
      .replaceAll("fix x, do not commit", "")
      .includes("do not commit");

  // Step 1: "Fix X, do not commit"
  await processSmartProxyRouting({
    sessionId,
    messages: [{ role: "user", content: "Fix X, do not commit" }],
  });

  // Step 2: "Now fix Y"
  const d2 = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Fix X, do not commit" },
      { role: "assistant", content: "Fixed X." },
      { role: "user", content: "Now fix Y" },
    ],
  });
  const gc2 = getCheckpoint(sessionId)?.guidanceContract as
    { taskSpecification?: string; constraints?: string[] } | undefined;
  assert.ok(
    gc2?.taskSpecification?.toLowerCase().includes("fix y"),
    `Step 2 checkpoint expected 'fix Y', got: ${gc2?.taskSpecification}`
  );
  assert.ok(
    keepsRule(d2.enhancedMessages),
    "Step 2 outbound payload must still include 'do not commit'"
  );
  assert.ok(
    JSON.stringify(gc2).toLowerCase().includes("do not commit"),
    "Step 2 checkpoint must still include 'do not commit'"
  );

  // Step 3: system-reminder only
  const d3 = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Fix X, do not commit" },
      { role: "assistant", content: "Fixed X." },
      { role: "user", content: "Now fix Y" },
      { role: "user", content: "<system-reminder>Check carefully</system-reminder>" },
    ],
  });
  const gc3 = getCheckpoint(sessionId)?.guidanceContract as
    { taskSpecification?: string } | undefined;
  assert.ok(
    gc3?.taskSpecification?.toLowerCase().includes("fix y"),
    `Step 3 checkpoint expected 'fix Y', got: ${gc3?.taskSpecification}`
  );
  assert.ok(
    keepsRule(d3.enhancedMessages),
    "Step 3 outbound payload must still include 'do not commit'"
  );
  assert.ok(
    JSON.stringify(gc3).toLowerCase().includes("do not commit"),
    "Step 3 checkpoint must still include 'do not commit'"
  );

  // Step 4: "ok"
  const d4 = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Fix X, do not commit" },
      { role: "assistant", content: "Fixed X." },
      { role: "user", content: "Now fix Y" },
      { role: "user", content: "<system-reminder>Check carefully</system-reminder>" },
      { role: "assistant", content: "Ready to proceed with Y." },
      { role: "user", content: "ok" },
    ],
  });
  const gc4 = getCheckpoint(sessionId)?.guidanceContract as
    { taskSpecification?: string } | undefined;
  assert.ok(
    gc4?.taskSpecification?.toLowerCase().includes("fix y"),
    `Step 4 checkpoint expected 'fix Y', got: ${gc4?.taskSpecification}`
  );
  assert.ok(
    keepsRule(d4.enhancedMessages),
    "Step 4 outbound payload must still include 'do not commit'"
  );
  assert.ok(
    JSON.stringify(gc4).toLowerCase().includes("do not commit"),
    "Step 4 checkpoint must still include 'do not commit'"
  );
});
