CREATE TABLE IF NOT EXISTS instruction_adherence_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  constraint_text TEXT NOT NULL,
  turn_index INTEGER NOT NULL DEFAULT 0,
  reached_upstream INTEGER NOT NULL DEFAULT 1,
  stage_lost TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('honored', 'violated', 'unclear')),
  justification TEXT NOT NULL,
  evidence_excerpts TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  timestamp TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_iae_conversation ON instruction_adherence_events(conversation_id);
CREATE INDEX IF NOT EXISTS idx_iae_provider_verdict ON instruction_adherence_events(provider, verdict);
CREATE INDEX IF NOT EXISTS idx_iae_stage_lost ON instruction_adherence_events(stage_lost);
