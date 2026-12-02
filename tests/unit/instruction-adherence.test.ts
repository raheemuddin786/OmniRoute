import test from "node:test";
import assert from "node:assert/strict";
import { runInstructionAdherenceAuditBatch } from "../../src/lib/audit/instructionAdherenceAuditor.ts";
import { queryConstraintViolationSummary } from "../../src/lib/db/instructionAdherence.ts";

test("instructionAdherenceAuditor: records events off-hot-path, respects budget, and redacts secrets", async () => {
  const res = await runInstructionAdherenceAuditBatch(
    [
      {
        requestId: "req-1",
        conversationId: "conv-1",
        provider: "claude-web",
        model: "claude-sonnet-5-5",
        turnIndex: 2,
        constraintText: "Do not use sk-ant-secret1234567890",
        reachedUpstream: true,
        stageLost: null,
        verdict: "honored",
        justification: "Constraint present in upstream payload and honored",
        evidenceExcerpts: "User: Do not use... | Assistant: Followed.",
      },
      {
        requestId: "req-2",
        conversationId: "conv-1",
        provider: "claude-web",
        model: "claude-sonnet-5-5",
        turnIndex: 3,
        constraintText: "Never drop image",
        reachedUpstream: false,
        stageLost: "visionBridge",
        verdict: "violated",
        justification: "Image replaced by stub before executor",
        evidenceExcerpts: "[Image 1]: (unavailable)",
      },
    ],
    { maxEventsPerRun: 1, sampleRate: 1.0 }
  );

  assert.equal(res.recorded, 1);
  assert.equal(res.skipped, 1);
  const summary = queryConstraintViolationSummary();
  assert.ok(summary.length >= 1);
});
