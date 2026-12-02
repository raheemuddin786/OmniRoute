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
    event.constraintText.slice(0, 1000),
    event.turnIndex,
    event.reachedUpstream ? 1 : 0,
    event.stageLost ?? null,
    event.verdict,
    event.justification.slice(0, 1000),
    event.evidenceExcerpts.slice(0, 2000),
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
    .all() as Array<{ provider: string; stage_lost: string | null; verdict: string; count: number }>;
}
