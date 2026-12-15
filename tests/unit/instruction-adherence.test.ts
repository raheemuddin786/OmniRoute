import test from "node:test";
import assert from "node:assert/strict";
import { runInstructionAdherenceAuditBatch } from "../../src/lib/audit/instructionAdherenceAuditor.ts";
import { queryConstraintViolationSummary, recordConstraintEvent } from "../../src/lib/db/instructionAdherence.ts";
import { getDbInstance } from "../../src/lib/db/core.ts";

test("instructionAdherence: migration creates instruction_adherence_events table", () => {
  const db = getDbInstance();
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='instruction_adherence_events'")
    .get() as { name?: string } | undefined;
  assert.equal(row?.name, "instruction_adherence_events");
});

test("instructionAdherence: records honored, violated, and unclear events and summarizes by stage/provider/verdict", () => {
  recordConstraintEvent({
    requestId: "r-honored",
    conversationId: "c-1",
    constraintText: "Only output JSON",
    turnIndex: 1,
    reachedUpstream: true,
    stageLost: null,
    verdict: "honored",
    justification: "Model returned valid JSON",
    evidenceExcerpts: "User: Only output JSON | Assistant: {}",
    provider: "claude-web",
    model: "claude-sonnet-5-5",
  });
  recordConstraintEvent({
    requestId: "r-violated",
    conversationId: "c-1",
    constraintText: "Describe attached PNG",
    turnIndex: 2,
    reachedUpstream: false,
    stageLost: "visionBridge",
    verdict: "violated",
    justification: "Image replaced by stub before executor",
    evidenceExcerpts: "[Image 1]: (unavailable)",
    provider: "claude-web",
    model: "claude-sonnet-5-5",
  });

  const summary = queryConstraintViolationSummary();
  assert.ok(summary.some((s) => s.provider === "claude-web" && s.verdict === "honored"));
  assert.ok(summary.some((s) => s.provider === "claude-web" && s.stage_lost === "visionBridge" && s.verdict === "violated"));
});

test("instructionAdherenceAuditor: enforces budget limit and redacts secrets", async () => {
  const res = await runInstructionAdherenceAuditBatch(
    [
      {
        requestId: "req-redact",
        conversationId: "conv-redact",
        provider: "claude-web",
        model: "claude-sonnet-5-5",
        turnIndex: 1,
        constraintText: "Do not leak sk-ant-secret1234567890 or sessionKey=abc123",
        reachedUpstream: true,
        stageLost: null,
        verdict: "honored",
        justification: "Redacted",
        evidenceExcerpts: "sk-ant-secret1234567890",
      },
      {
        requestId: "req-skip",
        conversationId: "conv-redact",
        provider: "claude-web",
        model: "claude-sonnet-5-5",
        turnIndex: 2,
        constraintText: "Second item",
        reachedUpstream: true,
        stageLost: null,
        verdict: "honored",
        justification: "Skipped by budget",
        evidenceExcerpts: "ok",
      },
    ],
    { maxEventsPerRun: 1, sampleRate: 1.0 }
  );

  assert.equal(res.recorded, 1);
  assert.equal(res.skipped, 1);

  const db = getDbInstance();
  const row = db
    .prepare("SELECT constraint_text, evidence_excerpts FROM instruction_adherence_events WHERE request_id = 'req-redact'")
    .get() as { constraint_text: string; evidence_excerpts: string } | undefined;
  assert.ok(row);
  assert.equal(row.constraint_text.includes("sk-ant-secret1234567890"), false);
  assert.equal(row.constraint_text.includes("sessionKey=abc123"), false);
  assert.equal(row.evidence_excerpts.includes("sk-ant-secret1234567890"), false);
});
