import "../_setup/isolateDataDir.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { saveCheckpoint, getCheckpoint } from "../../src/lib/db/spbState.ts";
import { processSmartProxyRouting } from "../../open-sse/services/spb/proxyBridge.ts";
import { makeCacheKey } from "../../open-sse/executors/claude-web/session.ts";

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
    stagnationRecovered: false,
  });

  const decisionB = await processSmartProxyRouting({
    sessionId,
    model: "spb/auto",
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
    model: "spb/auto",
    messages: [{ role: "user", content: "Task B: fix memory retrieval bug" }],
  });

  await processSmartProxyRouting({
    sessionId,
    model: "spb/auto",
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
    model: "spb/auto",
    messages: [{ role: "user", content: "Task B: fix memory retrieval bug" }],
  });

  await processSmartProxyRouting({
    sessionId,
    model: "spb/auto",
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

test("claude-web makeCacheKey isolates by accountScope and stabilizes on firstUserMsg", () => {
  const msgs1 = [{ role: "user" as const, content: "Hello" }];
  const msgs2 = [
    { role: "user" as const, content: "Hello" },
    { role: "assistant" as const, content: "Hi!" },
    { role: "user" as const, content: "Next turn" },
  ];
  assert.equal(makeCacheKey("scope-1", msgs1), makeCacheKey("scope-1", msgs2));
  assert.notEqual(makeCacheKey("scope-1", msgs1), makeCacheKey("scope-2", msgs1));
});
