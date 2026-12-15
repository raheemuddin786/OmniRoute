import { getDbInstance } from "./core";

export type AdherenceVerdict = "honored" | "violated" | "unclear";

export interface InstructionAdherenceEvent {
  requestId: string;
  conversationId: string;
  constraintText: string;
  turnIndex: number;
  reachedUpstream: boolean;
  stageLost?: string | null;
  verdict: AdherenceVerdict;
  justification: string;
  evidenceExcerpts: string;
  provider: string;
  model: string;
  timestamp?: string;
}

const MAX_CONSTRAINT_TEXT_LEN = 1000;
const MAX_JUSTIFICATION_LEN = 1000;
const MAX_EVIDENCE_EXCERPTS_LEN = 2000;

export function recordConstraintEvent(event: InstructionAdherenceEvent): void {
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO instruction_adherence_events (
      request_id, conversation_id, constraint_text, turn_index,
      reached_upstream, stage_lost, verdict, justification,
      evidence_excerpts, provider, model, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    event.requestId,
    event.conversationId,
    event.constraintText.slice(0, MAX_CONSTRAINT_TEXT_LEN),
    event.turnIndex,
    event.reachedUpstream ? 1 : 0,
    event.stageLost ?? null,
    event.verdict,
    event.justification.slice(0, MAX_JUSTIFICATION_LEN),
    event.evidenceExcerpts.slice(0, MAX_EVIDENCE_EXCERPTS_LEN),
    event.provider,
    event.model,
    event.timestamp ?? new Date().toISOString()
  );
}

export function queryConstraintViolationSummary(): Array<{
  provider: string;
  stage_lost: string | null;
  verdict: string;
  count: number;
}> {
  const db = getDbInstance();
  return db
    .prepare(
      `SELECT provider, stage_lost, verdict, COUNT(*) AS count
       FROM instruction_adherence_events
       GROUP BY provider, stage_lost, verdict
       ORDER BY count DESC`
    )
    .all() as Array<{
    provider: string;
    stage_lost: string | null;
    verdict: string;
    count: number;
  }>;
}
