import { recordConstraintEvent, type AdherenceVerdict } from "../db/instructionAdherence";

export interface AuditBudgetConfig {
  maxEventsPerRun: number;
  sampleRate: number;
}

export interface AuditLogInput {
  requestId: string;
  conversationId: string;
  provider: string;
  model: string;
  turnIndex: number;
  constraintText: string;
  reachedUpstream: boolean;
  stageLost?: string | null;
  verdict: AdherenceVerdict;
  justification: string;
  evidenceExcerpts: string;
}

function redactSecrets(text: string): string {
  return text.replace(/(sk-[a-zA-Z0-9_-]{10,}|sessionKey=[^;\s]+)/g, "[REDACTED]");
}

const DEFAULT_MAX_EVENTS_PER_RUN = 50;
const DEFAULT_SAMPLE_RATE = 0.1;

/** Off-hot-path asynchronous auditor with bounded budget & sampling. */
export async function runInstructionAdherenceAuditBatch(
  entries: AuditLogInput[],
  config: AuditBudgetConfig = {
    maxEventsPerRun: DEFAULT_MAX_EVENTS_PER_RUN,
    sampleRate: DEFAULT_SAMPLE_RATE,
  }
): Promise<{ recorded: number; skipped: number }> {
  let recorded = 0;
  let skipped = 0;
  for (const entry of entries) {
    if (recorded >= config.maxEventsPerRun || Math.random() > config.sampleRate) {
      skipped += 1;
      continue;
    }
    recordConstraintEvent({
      ...entry,
      constraintText: redactSecrets(entry.constraintText),
      evidenceExcerpts: redactSecrets(entry.evidenceExcerpts),
    });
    recorded += 1;
  }
  return { recorded, skipped };
}
