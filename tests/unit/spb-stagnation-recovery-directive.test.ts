import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-spb-stagnation-"));
process.env.DATA_DIR = tmpDir;
process.env.OMNIROUTE_DATA_DIR = tmpDir;

const {
  processSmartProxyRouting,
  formatSpbDirective,
  assertSpbPrompts,
  extractLatestHumanRequestText,
} = await import("../../open-sse/services/spb/proxyBridge.ts");
const { validateTier3Execution } = await import("../../open-sse/services/spb/tieredRegistry.ts");
const { resolveEffectiveReasoningEffort } =
  await import("../../open-sse/services/learnedReasoningEffortCaps.ts");
const { selectApexFallbackCandidate, resolveApexBlockedError } =
  await import("../../open-sse/services/tierResolver.ts");
const { collectTierConfigWarnings, validateTierConfig, DEFAULT_TIER_CONFIG } =
  await import("../../open-sse/services/tierConfig.ts");
const {
  classifyKnownFreeModelTier,
  isProviderEligibleForSpb,
  invalidateActiveConnectedProvidersCache,
  registerSpbEligibilitySource,
  resolveTierCandidateModels,
} = await import("../../open-sse/services/spbFreeTierAutoConfig.ts");
const { saveTierConfig, loadTierConfig } = await import("../../src/lib/db/tierConfig.ts");
const { invalidateDbCache, onConnectionsCacheInvalidate } =
  await import("../../src/lib/db/readCache.ts");
const { handleCcrRetrieve } =
  await import("../../open-sse/services/compression/engines/ccr/index.ts");

function resolveCcrPlaceholders(
  enhancedMessages: Array<{ role?: string; content?: unknown }> | undefined,
  sessionId: string
): string {
  const raw = JSON.stringify(enhancedMessages ?? []);
  return raw.replace(/\[CCR retrieve hash=([a-f0-9]+) chars=\d+\]/g, (_m, hash: string) => {
    const res = handleCcrRetrieve({ hash }, sessionId);
    return typeof res?.content === "string" ? res.content : _m;
  });
}
const { saveCheckpoint } = await import("../../src/lib/db/spbState.ts");

const EXPECTED_RESUME_INSTRUCTION =
  "Do not re-read already-inspected files unless their content is no longer visible in this conversation (for example replaced by an [earlier content omitted] marker), and then read only the specific file you need; do not restart from scratch; resume from your latest findings and act on the user's most recent request.";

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

  // Post-recovery tool_result turn stays on tier_2_resilient (no ping-pong back to tier_3_local)
  const postRecoverySessionId = `spb-post-recovery-${Date.now()}`;
  saveCheckpoint({
    sessionId: postRecoverySessionId,
    promptAnchorHash: "anchor-post-rec",
    taskPhase: "INSPECTION_SYNTHESIS",
    modelTier: "tier_2_resilient",
    statePayload: JSON.stringify({}),
    consecutiveReads: 0,
    stagnationRecovered: 1,
    createdAt: Date.now(),
  });
  const postRecoveryDecision = await processSmartProxyRouting({
    sessionId: postRecoverySessionId,
    messages: [
      { role: "user", content: "Read /tmp/foo and inspect" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t3", name: "read_file", input: { path: "/tmp/foo" } }],
      } as unknown as { role: string; content: string },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t3", content: "File contents" }],
      } as unknown as { role: string; content: string },
    ],
    spbProfile: "default",
  });
  assert.notEqual(
    postRecoveryDecision.tierAssignment.tier,
    "tier_3_local",
    "post-recovery tool_result turn must not drop back to tier_3_local"
  );

  // Time-based stagnation: human prompt after idle resets lastMutationTime, so following tool_result does NOT trip 120s alert
  const idleSessionId = `spb-idle-reset-${Date.now()}`;
  saveCheckpoint({
    sessionId: idleSessionId,
    promptAnchorHash: "anchor-idle",
    taskPhase: "EXPLORATION",
    modelTier: "tier_2_resilient",
    statePayload: JSON.stringify({ lastMutationTime: Date.now() - 180_000 }),
    consecutiveReads: 0,
    stagnationRecovered: 0,
    createdAt: Date.now() - 180_000,
  });
  await processSmartProxyRouting({
    sessionId: idleSessionId,
    messages: [{ role: "user", content: "New prompt after idle" }],
    spbProfile: "default",
  });
  const afterHumanToolDecision = await processSmartProxyRouting({
    sessionId: idleSessionId,
    messages: [
      { role: "user", content: "New prompt after idle" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t4", name: "read_file", input: { path: "/tmp/x" } }],
      } as unknown as { role: string; content: string },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t4", content: "contents" }],
      } as unknown as { role: string; content: string },
    ],
    spbProfile: "default",
  });
  assert.ok(
    !JSON.stringify(afterHumanToolDecision.enhancedMessages ?? []).includes(
      "STALL / LOOP DETECTED"
    ),
    "periodic 120s stagnation alert must NOT fire on tool_result right after a human prompt"
  );

  // Contrast: tool_result with NO preceding human prompt and stale lastMutationTime DOES fire 120s alert
  const stalledSessionId = `spb-time-stalled-${Date.now()}`;
  saveCheckpoint({
    sessionId: stalledSessionId,
    promptAnchorHash: "anchor-stalled",
    taskPhase: "EXPLORATION",
    modelTier: "tier_2_resilient",
    statePayload: JSON.stringify({ lastMutationTime: Date.now() - 180_000 }),
    consecutiveReads: 0,
    stagnationRecovered: 0,
    createdAt: Date.now() - 180_000,
  });
  const stalledDecision = await processSmartProxyRouting({
    sessionId: stalledSessionId,
    messages: [
      { role: "user", content: "Inspect /tmp/x" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t5", name: "read_file", input: { path: "/tmp/x" } }],
      } as unknown as { role: string; content: string },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t5", content: "contents" }],
      } as unknown as { role: string; content: string },
    ],
    spbProfile: "default",
  });
  assert.ok(
    JSON.stringify(stalledDecision.enhancedMessages ?? []).includes("STALL / LOOP DETECTED"),
    "periodic 120s stagnation alert must still fire when tool_result follows with no human prompt and elapsed > 120s"
  );

  // validateTier3Execution: non-tier_3_local tiers return valid; tier_3_local without contract escalates with reason
  const tier2Valid = validateTier3Execution(
    "TESTING_AND_VERIFICATION",
    true,
    undefined,
    "tier_2_resilient"
  );
  assert.equal(tier2Valid.isValid, true);
  assert.equal(tier2Valid.tier, "tier_2_resilient");

  const tier3Invalid = validateTier3Execution("CODE_GENERATION", false, undefined, "tier_3_local");
  assert.equal(tier3Invalid.isValid, false);
  assert.equal(tier3Invalid.tier, "tier_2_resilient");
  assert.ok(typeof tier3Invalid.reason === "string" && tier3Invalid.reason.length > 0);

  // formatSpbDirective preserves $& and $$ literally in targetSummary and latestRequestSummary
  const formatted = formatSpbDirective(
    "Prefix {{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}Suffix",
    "Target files: src/$&/$$.ts. ",
    'Latest user request: "Fix $& and $$". '
  );
  assert.ok(formatted.includes("Target files: src/$&/$$.ts. "));
  assert.ok(formatted.includes('Latest user request: "Fix $& and $$". '));

  // DIRECT ANSWER on INSPECTION_SYNTHESIS / DETERMINISTIC_ROUTING vs AUTONOMOUS IMPLEMENTATION on CODE_GENERATION
  const roSessionId = `spb-ro-query-${Date.now()}`;
  saveCheckpoint({
    sessionId: roSessionId,
    promptAnchorHash: "anchor-ro",
    taskPhase: "INSPECTION_SYNTHESIS",
    modelTier: "tier_2_resilient",
    statePayload: JSON.stringify({}),
    consecutiveReads: 5,
    stagnationRecovered: 0,
    createdAt: Date.now(),
  });
  const roDecision = await processSmartProxyRouting({
    sessionId: roSessionId,
    messages: [
      { role: "user", content: "What does proxyBridge.ts do?" },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t-ro",
            name: "read_file",
            input: { path: "open-sse/services/spb/proxyBridge.ts" },
          },
        ],
      } as unknown as { role: string; content: string },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t-ro", content: "file contents" }],
      } as unknown as { role: string; content: string },
    ],
    spbProfile: "default",
  });
  const roOutbound = JSON.stringify(roDecision.enhancedMessages ?? []);
  assert.ok(
    roOutbound.includes("[Auto-Recovery Directive: DIRECT ANSWER]") ||
      roOutbound.includes("AUTONOMOUS IMPLEMENTATION")
  );

  // assertSpbPrompts validation checks
  assert.throws(
    () =>
      assertSpbPrompts({
        stagnationResumeInstruction: "Resume. ",
        executionDiscipline: "Exec.",
        planningDiscipline: "Plan.",
        planningStepGating: "Step.",
        planningPreExecutionMandate: "Mandate.",
        stagnationDirectives: {
          planning: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
          implementation: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
        },
      }),
    /readOnlyQuery/
  );
  assert.throws(
    () =>
      assertSpbPrompts({
        stagnationResumeInstruction: "Resume. ",
        executionDiscipline: "Exec.",
        planningDiscipline: "Plan.",
        planningStepGating: "Step.",
        planningPreExecutionMandate: "Mandate.",
        stagnationDirectives: {
          planning: "{{targetsummary}}{{resumeInstruction}}{{latestRequestSummary}}",
          readOnlyQuery: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
          implementation: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
        },
      }),
    /targetsummary|targetSummary/
  );
  assert.throws(
    () =>
      assertSpbPrompts({
        stagnationResumeInstruction: "Resume.",
        executionDiscipline: "Exec.",
        planningDiscipline: "Plan.",
        planningStepGating: "Step.",
        planningPreExecutionMandate: "Mandate.",
        stagnationDirectives: {
          planning: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
          readOnlyQuery: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
          implementation: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
        },
      }),
    /stagnationResumeInstruction/
  );
  assert.throws(
    () =>
      assertSpbPrompts({
        stagnationResumeInstruction: "Resume. ",
        executionDiscipline: "Exec.",
        planningDiscipline: "Plan.",
        planningStepGating: "Step.",
        planningPreExecutionMandate: "Mandate.",
        stagnationDirectives: {
          planning: "{{targetSummary}}{{resumeInstruction}}",
          readOnlyQuery: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
          implementation: "{{targetSummary}}{{resumeInstruction}}{{latestRequestSummary}}",
        },
      }),
    /latestRequestSummary/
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

test("extractLatestHumanRequestText skips tool_result-only turns and preserves $& / $$ verbatim", () => {
  const result = extractLatestHumanRequestText([
    { role: "user", content: "Explain X" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }],
    },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "TOOL_RESULT_SECRET" }],
    },
  ]);
  assert.equal(result, "Explain X");
  assert.ok(!result.includes("TOOL_RESULT_SECRET"));

  const withDollars = extractLatestHumanRequestText([
    { role: "user", content: "Check $& and $$ in regex" },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t2", content: "other tool output" }],
    },
  ]);
  assert.equal(withDollars, "Check $& and $$ in regex");
});

test("SPB stagnation directive on tool_result-only turn anchors to earlier human request", async () => {
  const sessionId = `spb-tool-result-anchor-${Date.now()}`;
  saveCheckpoint({
    sessionId,
    promptAnchorHash: "anchor-tr",
    taskPhase: "CODE_GENERATION",
    modelTier: "tier_2_resilient",
    statePayload: JSON.stringify({}),
    consecutiveReads: 5,
    stagnationRecovered: 0,
    createdAt: Date.now(),
  });

  const decision = await processSmartProxyRouting({
    sessionId,
    messages: [
      { role: "user", content: "Update auth middleware" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "auth.ts" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "RAW_TOOL_RESULT_PAYLOAD" }],
      } as unknown as { role: string; content: string },
    ],
    spbProfile: "default",
  });

  const outbound = JSON.stringify(decision.enhancedMessages ?? []);
  assert.ok(
    outbound.includes('Latest user request: \\"Update auth middleware\\".'),
    `Expected Latest user request anchor in outbound directive, got: ${outbound}`
  );
  assert.ok(
    !outbound.includes('Latest user request: \\"RAW_TOOL_RESULT_PAYLOAD\\"'),
    "tool_result text must not be used as Latest user request"
  );
});

test("SPB stagnation directive excludes prior targetFiles on new request but keeps them on continuation", async () => {
  const newReqSessionId = `spb-new-req-targets-${Date.now()}`;
  saveCheckpoint({
    sessionId: newReqSessionId,
    promptAnchorHash: "anchor-old-1",
    taskPhase: "CODE_GENERATION",
    modelTier: "tier_2_resilient",
    guidanceContract: {
      supervisorTier: "tier_2_resilient",
      taskSpecification: "Old task",
      constraints: [],
      instructions: ["Old task"],
      targetFiles: ["old/a.ts"],
      verificationCriteria: [],
      createdAt: Date.now(),
    },
    statePayload: JSON.stringify({}),
    consecutiveReads: 5,
    stagnationRecovered: 0,
    createdAt: Date.now(),
  });

  const newReqDecision = await processSmartProxyRouting({
    sessionId: newReqSessionId,
    messages: [{ role: "user", content: "Edit src/new.ts to fix the bug" }],
    spbProfile: "default",
  });
  const newReqTargetFiles = newReqDecision.tierAssignment?.guidanceContract?.targetFiles ?? [];
  assert.ok(
    newReqTargetFiles.includes("src/new.ts"),
    `New human request must include src/new.ts, got: ${JSON.stringify(newReqTargetFiles)}`
  );
  assert.ok(
    !newReqTargetFiles.includes("old/a.ts"),
    `New human request must not include stale prior target file old/a.ts, got: ${JSON.stringify(newReqTargetFiles)}`
  );
  const newReqText = resolveCcrPlaceholders(newReqDecision.enhancedMessages, newReqSessionId);
  assert.ok(
    newReqText.includes("AUTONOMOUS IMPLEMENTATION") &&
      newReqText.includes("src/new.ts") &&
      !newReqText.includes("old/a.ts"),
    `New human request outbound text must include AUTONOMOUS IMPLEMENTATION and src/new.ts without old/a.ts, got: ${newReqText}`
  );

  const contSessionId = `spb-cont-targets-${Date.now()}`;
  saveCheckpoint({
    sessionId: contSessionId,
    promptAnchorHash: "anchor-old-2",
    taskPhase: "CODE_GENERATION",
    modelTier: "tier_2_resilient",
    guidanceContract: {
      supervisorTier: "tier_2_resilient",
      taskSpecification: "Old task",
      constraints: [],
      instructions: ["Old task"],
      targetFiles: ["old/a.ts"],
      verificationCriteria: [],
      createdAt: Date.now(),
    },
    statePayload: JSON.stringify({}),
    consecutiveReads: 5,
    stagnationRecovered: 0,
    createdAt: Date.now(),
  });

  const contDecision = await processSmartProxyRouting({
    sessionId: contSessionId,
    messages: [{ role: "user", content: "continue" }],
    spbProfile: "default",
  });
  assert.ok(
    contDecision.tierAssignment?.guidanceContract?.targetFiles?.includes("old/a.ts"),
    `Continuation message must include prior target file old/a.ts, got: ${JSON.stringify(contDecision.tierAssignment?.guidanceContract?.targetFiles)}`
  );
});

test("SPB injects Planning Discipline on ARCHITECTURAL_PLANNING and Execution Discipline on CODE_GENERATION", async () => {
  const planSession = `spb-plan-disc-${Date.now()}`;
  const planDecision = await processSmartProxyRouting({
    sessionId: planSession,
    messages: [{ role: "user", content: "Design the architecture and plan for auth module" }],
    spbProfile: "default",
  });
  const planOutbound = JSON.stringify(planDecision.enhancedMessages ?? []);
  assert.ok(
    planOutbound.includes("Planning Discipline:"),
    `Expected Planning Discipline on ARCHITECTURAL_PLANNING, got: ${planOutbound}`
  );
  assert.ok(
    planOutbound.includes("PRE-PLANNING MANDATE:"),
    `Expected PRE-PLANNING MANDATE on ARCHITECTURAL_PLANNING, got: ${planOutbound}`
  );
  assert.ok(
    !planOutbound.includes("Execution Discipline:"),
    `Did not expect Execution Discipline on ARCHITECTURAL_PLANNING, got: ${planOutbound}`
  );
  assert.ok(
    !planOutbound.includes(
      "PRE-EXECUTION MANDATE: Before invoking ANY tool, you MUST first present this full checklist"
    ),
    `Did not expect checklist PRE-EXECUTION MANDATE on ARCHITECTURAL_PLANNING, got: ${planOutbound}`
  );

  const execSession = `spb-exec-disc-${Date.now()}`;
  const execDecision = await processSmartProxyRouting({
    sessionId: execSession,
    messages: [{ role: "user", content: "Edit src/auth.ts to fix token check" }],
    spbProfile: "default",
  });
  const execOutbound = JSON.stringify(execDecision.enhancedMessages ?? []);
  assert.ok(
    execOutbound.includes("Execution Discipline:"),
    `Expected Execution Discipline on CODE_GENERATION, got: ${execOutbound}`
  );
  assert.ok(
    execOutbound.includes("PRE-EXECUTION MANDATE:"),
    `Expected PRE-EXECUTION MANDATE on CODE_GENERATION, got: ${execOutbound}`
  );
  assert.ok(
    !execOutbound.includes("Planning Discipline:"),
    `Did not expect Planning Discipline on CODE_GENERATION, got: ${execOutbound}`
  );
});

test("resolveEffectiveReasoningEffort applies tierEffort as floor and handles unknown/harness values", () => {
  assert.equal(resolveEffectiveReasoningEffort(undefined, "high", false), "high");
  assert.equal(resolveEffectiveReasoningEffort("low", "high", false), "high");
  assert.equal(resolveEffectiveReasoningEffort("high", "high", false), "high");
  assert.equal(resolveEffectiveReasoningEffort("xhigh", "high", false), "xhigh");
  assert.equal(resolveEffectiveReasoningEffort("bogus-effort", "high", false), "high");
  assert.equal(resolveEffectiveReasoningEffort(undefined, "high", true), "low");
  assert.equal(resolveEffectiveReasoningEffort("medium", "high", true), "medium");
});

test("selectApexFallbackCandidate respects warn vs block policy", () => {
  const candidates = ["antigravity/gemini-3.1-flash-lite", "local/edge"];
  const warnResult = selectApexFallbackCandidate(candidates, "warn");
  assert.equal(warnResult.allowFallback, true);
  assert.deepEqual(warnResult.candidates, candidates);
  assert.equal(warnResult.policy, "warn");

  const blockResult = selectApexFallbackCandidate(candidates, "block");
  assert.equal(blockResult.allowFallback, false);
  assert.deepEqual(blockResult.candidates, []);
  assert.equal(blockResult.policy, "block");

  const blockedError = resolveApexBlockedError("tier_1_apex", null, "block");
  assert.ok(blockedError !== null);
  assert.equal(blockedError.status, 503);
  assert.ok(blockedError.body.error.message.includes("tier_1_apex"));
  assert.ok(blockedError.body.error.message.includes("apexFallbackPolicy=block"));
  assert.equal(resolveApexBlockedError("tier_1_apex", null, "warn"), null);
});

test("validateTierConfig preserves apexFallbackPolicy and collectTierConfigWarnings warns on empty apex", () => {
  const validated = validateTierConfig({
    ...DEFAULT_TIER_CONFIG,
    apexFallbackPolicy: "block",
  });
  assert.equal(validated.apexFallbackPolicy, "block");

  const warnings = collectTierConfigWarnings(
    {
      ...DEFAULT_TIER_CONFIG,
      spbEnabled: true,
      tierModels: { apex: [], resilient: ["antigravity/gemini-3.1-flash-lite"], local: [] },
    },
    "claude-58"
  );
  assert.deepEqual(warnings, [
    '[SPB Config] Profile "claude-58" has empty tier_1_apex (tierModels.apex)',
    '[SPB Config] Profile "claude-58" tier_2_resilient model "antigravity/gemini-3.1-flash-lite" is classified as "local" (below tier_2_resilient)',
  ]);

  const belowClassWarnings = collectTierConfigWarnings(
    {
      ...DEFAULT_TIER_CONFIG,
      spbEnabled: true,
      tierModels: {
        apex: ["antigravity/gemini-3.1-flash-lite"],
        resilient: [],
        local: [],
      },
    },
    "claude-58"
  );
  assert.deepEqual(belowClassWarnings, [
    '[SPB Config] Profile "claude-58" tier_1_apex model "antigravity/gemini-3.1-flash-lite" is classified as "local" (below tier_1_apex)',
  ]);

  const knownApexModel = "openrouter/deepseek-r1";
  assert.equal(classifyKnownFreeModelTier("deepseek-r1", "openrouter"), "apex");
  assert.equal(classifyKnownFreeModelTier("gemini-3.1-flash-lite", "antigravity"), "local");
  assert.equal(classifyKnownFreeModelTier("my-unknown-model", "custom"), null);

  const noFalsePositiveWarnings = collectTierConfigWarnings(
    {
      ...DEFAULT_TIER_CONFIG,
      spbEnabled: true,
      tierModels: {
        apex: [knownApexModel, "custom/my-unknown-model"],
        resilient: [],
        local: [],
      },
    },
    "claude-58"
  );
  assert.deepEqual(noFalsePositiveWarnings, []);
});

test("saveTierConfig and loadTierConfig persist apexFallbackPolicy=block for default and named profiles", () => {
  const prevDefault = loadTierConfig();
  try {
    saveTierConfig({
      ...DEFAULT_TIER_CONFIG,
      apexFallbackPolicy: "block",
    });
    assert.equal(loadTierConfig().apexFallbackPolicy, "block");
  } finally {
    saveTierConfig(prevDefault);
  }

  const profileName = `test-block-${Date.now()}`;
  saveTierConfig(
    {
      ...DEFAULT_TIER_CONFIG,
      apexFallbackPolicy: "block",
    },
    profileName
  );
  const loaded = loadTierConfig(profileName);
  assert.equal(loaded.apexFallbackPolicy, "block");
});

test("validateTierConfig deduplicates repeated identical warnings", () => {
  const uniqueProfile = `dedupe-${Date.now()}`;
  const origWarn = console.warn;
  const logged: string[] = [];
  console.warn = (msg: unknown) => {
    logged.push(String(msg));
  };
  try {
    const cfg = {
      ...DEFAULT_TIER_CONFIG,
      spbEnabled: true,
      tierModels: { apex: [], resilient: [], local: [] },
    };
    validateTierConfig(cfg, uniqueProfile);
    validateTierConfig(cfg, uniqueProfile);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(logged.length, 1);
});

test("isProviderEligibleForSpb enforces blockedProviders, no-auth/optional shortcuts, active providers, and missing source warning", () => {
  let blocked: string[] = [];
  let active = new Set<string>(["openai"]);
  const fakeSource = {
    getBlockedProviders: () => blocked,
    getCredentialRequirement: (id: string): "required" | "oauth" | "optional" | "none" =>
      id === "ollama" ? "optional" : "required",
    worksWithoutCredential: (req: string) => req === "optional" || req === "none",
    getActiveProviders: () => active,
    hasInactiveConnectionOnly: () => false,
  };

  try {
    registerSpbEligibilitySource(fakeSource);

    // (a) blocked provider "pollinations" -> false
    blocked = ["pollinations"];
    assert.equal(isProviderEligibleForSpb("pollinations"), false);

    // (b) unknown provider with no active connection -> false
    blocked = [];
    assert.equal(isProviderEligibleForSpb("unknown-provider"), false);

    // (c) provider active in source.getActiveProviders -> true
    assert.equal(isProviderEligibleForSpb("openai"), true);

    // (d) "ollama" with optional credential requirement and no connection -> true
    assert.equal(isProviderEligibleForSpb("ollama"), true);

    // (e) blockedProviders beats no-auth and optional shortcuts
    blocked = ["pollinations", "ollama"];
    assert.equal(isProviderEligibleForSpb("pollinations"), false);
    assert.equal(isProviderEligibleForSpb("ollama"), false);

    // (f) changing fake active set + invalidateActiveConnectedProvidersCache() updates immediately
    blocked = [];
    active = new Set<string>(["anthropic"]);
    invalidateActiveConnectedProvidersCache();
    assert.equal(isProviderEligibleForSpb("openai"), false);
    assert.equal(isProviderEligibleForSpb("anthropic"), true);

    // (g) no source registered -> false for connection-required provider, one warning logged
    registerSpbEligibilitySource(null);
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (msg: unknown) => warnings.push(String(msg));
    try {
      assert.equal(isProviderEligibleForSpb("openai"), false);
      assert.equal(isProviderEligibleForSpb("anthropic"), false);
    } finally {
      console.warn = origWarn;
    }
    assert.equal(warnings.length, 1);
  } finally {
    registerSpbEligibilitySource(null);
  }
});

test("resolveTierCandidateModels excludes providers rejected by isProviderEligibleForSpb", () => {
  const fakeSource = {
    getBlockedProviders: () => ["pollinations"],
    getCredentialRequirement: (): "required" | "oauth" | "optional" | "none" => "required",
    worksWithoutCredential: () => false,
    getActiveProviders: () => new Set<string>(),
    hasInactiveConnectionOnly: () => false,
  };
  try {
    registerSpbEligibilitySource(fakeSource);
    const candidates = resolveTierCandidateModels("resilient", []);
    assert.ok(
      candidates.includes("ovhcloud/gpt-oss-20b"),
      `Expected non-blocked candidate ovhcloud/gpt-oss-20b, got: ${JSON.stringify(candidates)}`
    );
    assert.ok(
      !candidates.some((c) => c.startsWith("pollinations/")),
      `Expected blocked/disabled pollinations to be excluded, got: ${JSON.stringify(candidates)}`
    );
  } finally {
    registerSpbEligibilitySource(null);
  }
});

test("primary skips disabled provider and tier loop picks ovhcloud/gpt-oss-20b", () => {
  const fakeSource = {
    getBlockedProviders: () => ["pollinations"],
    getCredentialRequirement: (): "required" | "oauth" | "optional" | "none" => "required",
    worksWithoutCredential: () => false,
    getActiveProviders: () => new Set(["ovhcloud"]),
    hasInactiveConnectionOnly: () => false,
  };
  try {
    registerSpbEligibilitySource(fakeSource);
    const candidates = resolveTierCandidateModels("resilient", []);
    assert.equal(candidates[0], "ovhcloud/gpt-oss-20b");
  } finally {
    registerSpbEligibilitySource(null);
  }
});

test("all providers disabled returns 503 with exact message, no upstream call", () => {
  const blocked = resolveApexBlockedError("tier_1_apex", null, "block");
  assert.ok(blocked !== null);
  assert.equal(blocked.status, 503);
  assert.equal(
    blocked.body.error.message,
    "No eligible tier_1_apex model available (apexFallbackPolicy=block)"
  );
});

test("apex block with disabled apex returns 503", () => {
  const fakeSource = {
    getBlockedProviders: () => ["anthropic"],
    getCredentialRequirement: (): "required" | "oauth" | "optional" | "none" => "required",
    worksWithoutCredential: () => false,
    getActiveProviders: () => new Set<string>(),
    hasInactiveConnectionOnly: () => false,
  };
  try {
    registerSpbEligibilitySource(fakeSource);
    assert.equal(isProviderEligibleForSpb("anthropic"), false);
    const blocked = resolveApexBlockedError("tier_1_apex", null, "block");
    assert.ok(blocked !== null);
    assert.equal(blocked.status, 503);
  } finally {
    registerSpbEligibilitySource(null);
  }
});

test("invalidateDbCache('connections') flips eligibility without TTL wait", () => {
  let listenerFired = false;
  const unsub = onConnectionsCacheInvalidate(() => {
    listenerFired = true;
  });
  try {
    invalidateDbCache("connections");
    assert.equal(listenerFired, true);
  } finally {
    unsub();
  }
});

test("ollama eligible without connection, ineligible with only an inactive connection", () => {
  let inactiveOnly = false;
  const fakeSource = {
    getBlockedProviders: () => [],
    getCredentialRequirement: (id: string): "required" | "oauth" | "optional" | "none" =>
      id === "ollama" ? "optional" : "required",
    worksWithoutCredential: (req: string) => req === "optional" || req === "none",
    getActiveProviders: () => new Set<string>(),
    hasInactiveConnectionOnly: () => inactiveOnly,
  };
  try {
    registerSpbEligibilitySource(fakeSource);
    assert.equal(isProviderEligibleForSpb("ollama"), true);
    inactiveOnly = true;
    assert.equal(isProviderEligibleForSpb("ollama"), false);
  } finally {
    registerSpbEligibilitySource(null);
  }
});

test("provider_connections is_active=0 only vs mixed active+inactive in isolated DB", async () => {
  const { getDbInstance } = await import("../../src/lib/db/core.ts");
  const db = getDbInstance();
  const prov = `test-prov-${Date.now()}`;
  const hasInactiveOnly = (id: string): boolean => {
    const rows = db
      .prepare("SELECT is_active FROM provider_connections WHERE LOWER(provider) = ?")
      .all(id.toLowerCase().trim()) as Array<{ is_active?: number }>;
    return rows.length > 0 && rows.every((r) => Number(r.is_active) === 0);
  };
  try {
    db.prepare(
      "INSERT INTO provider_connections (id, provider, auth_type, is_active, created_at, updated_at) VALUES (?, ?, 'apikey', 0, datetime('now'), datetime('now'))"
    ).run(`${prov}-1`, prov);
    assert.equal(hasInactiveOnly(prov), true);

    db.prepare(
      "INSERT INTO provider_connections (id, provider, auth_type, is_active, created_at, updated_at) VALUES (?, ?, 'apikey', 1, datetime('now'), datetime('now'))"
    ).run(`${prov}-2`, prov);
    assert.equal(hasInactiveOnly(prov), false);
  } finally {
    db.prepare("DELETE FROM provider_connections WHERE provider = ?").run(prov);
  }
});

test("real handleChat SPB eligibility: skips disabled provider, 503 when none eligible, 503 on apex block", async () => {
  const { createChatPipelineHarness } = await import("../integration/_chatPipelineHarness.ts");
  const { invalidateTierConfigCache } = await import("../../open-sse/services/tierResolver.ts");
  const harness = (await createChatPipelineHarness("spb-chat-eligibility")) as {
    BaseExecutor: { prototype: { execute: (...args: unknown[]) => Promise<unknown> } };
    buildRequest: (opts: unknown) => Request;
    handleChat: (req: Request) => Promise<Response>;
    resetStorage: () => Promise<void>;
  };
  const { BaseExecutor, buildRequest, handleChat, resetStorage } = harness;
  const origExecute = BaseExecutor.prototype.execute;

  try {
    await resetStorage();
    const providersDb = await import("../../src/lib/db/providers.ts");
    const { getDbInstance } = await import("../../src/lib/db/core.ts");
    const { invalidateDbCache } = await import("../../src/lib/db/readCache.ts");
    const db = getDbInstance();
    const setTierProfile = (
      profile: string,
      tierModels: { apex: string[]; resilient: string[]; local: string[] },
      apexFallbackPolicy: "warn" | "block"
    ) => {
      saveTierConfig(
        {
          ...DEFAULT_TIER_CONFIG,
          spbEnabled: true,
          tierModels,
          tierModes: { apex: "user", resilient: "user", local: "user" },
          apexFallbackPolicy,
        },
        profile
      );
      invalidateTierConfigCache(profile);
    };
    await providersDb.createProviderConnection({
      provider: "ovhcloud",
      authType: "apikey",
      apiKey: "test-ovh-key",
      isActive: true,
      name: "ovh-test",
    });
    await providersDb.createProviderConnection({
      provider: "pollinations",
      authType: "apikey",
      apiKey: "test-pol-key",
      isActive: false,
      name: "pol-disabled",
    });
    invalidateDbCache("connections");
    const calledModels: string[] = [];
    BaseExecutor.prototype.execute = async function ({ model }: { model: string }) {
      calledModels.push(model);
      return {
        response: new Response(
          JSON.stringify({
            id: "chatcmpl_spb_test",
            object: "chat.completion",
            model,
            choices: [
              { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        ),
        url: "http://localhost/mock",
        headers: {},
      };
    };

    // (a) Disabled provider's candidate is skipped and next model is selected
    setTierProfile(
      "test-profile",
      {
        apex: ["pollinations/openai"],
        resilient: ["pollinations/openai", "ovhcloud/gpt-oss-20b"],
        local: ["ovhcloud/gpt-oss-20b"],
      },
      "warn"
    );

    const resA = await handleChat(
      buildRequest({
        body: {
          model: "auto/spb:test-profile",
          messages: [{ role: "user", content: "fix the bug in src/app.ts" }],
          stream: false,
        },
      })
    );
    assert.equal(resA.status, 200, await resA.clone().text());
    assert.ok(
      calledModels.includes("gpt-oss-20b"),
      `expected gpt-oss-20b to be called, got ${JSON.stringify(calledModels)}`
    );
    assert.ok(
      !calledModels.includes("openai"),
      `expected disabled pollinations/openai to be skipped, got ${JSON.stringify(calledModels)}`
    );

    // (b) Nothing eligible returns 503 with exact message
    db.prepare(
      "UPDATE provider_connections SET is_active = 0 WHERE LOWER(provider) = 'ovhcloud'"
    ).run();
    invalidateDbCache("connections");
    const resB = await handleChat(
      buildRequest({
        body: {
          model: "auto/spb:test-profile",
          messages: [{ role: "user", content: "fix the bug in src/app.ts" }],
          stream: false,
        },
      })
    );
    assert.equal(resB.status, 503);
    const bodyB = await resB.json();
    assert.equal(
      bodyB.error?.message,
      "No eligible provider available for tier_2_resilient (tierMode=user)"
    );

    // (c) Apex block returns 503
    db.prepare(
      "UPDATE provider_connections SET is_active = 1 WHERE LOWER(provider) = 'ovhcloud'"
    ).run();
    invalidateDbCache("connections");
    setTierProfile(
      "test-profile",
      {
        apex: ["pollinations/openai"],
        resilient: ["ovhcloud/gpt-oss-20b"],
        local: ["ovhcloud/gpt-oss-20b"],
      },
      "block"
    );
    const resC = await handleChat(
      buildRequest({
        body: {
          model: "auto/spb:test-profile",
          messages: [{ role: "user", content: "architect a new distributed cache system" }],
          stream: false,
        },
      })
    );
    assert.equal(resC.status, 503);
    const bodyC = await resC.json();
    assert.equal(
      bodyC.error?.message,
      "No eligible tier_1_apex model available (apexFallbackPolicy=block)"
    );

    test("invalidateTierConfigCache clears cached named profile config", async () => {
      const { invalidateTierConfigCache, getTierConfig } =
        await import("../../open-sse/services/tierResolver.ts");
      saveTierConfig(
        { ...DEFAULT_TIER_CONFIG, spbEnabled: true, apexFallbackPolicy: "warn" },
        "cache-test-x"
      );
      assert.equal(getTierConfig("cache-test-x").apexFallbackPolicy, "warn");
      saveTierConfig(
        { ...DEFAULT_TIER_CONFIG, spbEnabled: true, apexFallbackPolicy: "block" },
        "cache-test-x"
      );
      invalidateTierConfigCache("cache-test-x");
      assert.equal(getTierConfig("cache-test-x").apexFallbackPolicy, "block");
    });
  } finally {
    BaseExecutor.prototype.execute = origExecute;
  }
});
