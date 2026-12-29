# ADR 0001: Smart Orchestrator Layer on Top of `smart-auto-decision`

- **Status:** Accepted
- **Date:** 2026-12-29
- **Context:** `smart-auto-decision` (`auto` + `DecisionStrategyImpl` in `open-sse/services/autoCombo/decisionStrategy.ts`) is a stateless per-request model router. It does not select tools/data, inspect responses to adapt multi-turn plans, build task DAGs, or run parallel workers with watchdog timeouts and checkpoint/resume.

## Decision

Implement a **pluggable Smart Orchestrator module** (`src/lib/orchestrator/`) layered **on top of** OmniRoute's model-routing layer:

1. **Tool & Context Selector (`toolContextSelector.ts`)** — Chooses which tools and context slices to send on each step based on task intent, token budget, and tool-calling capability.
2. **Response Inspector & Adapter (`responseAdapter.ts`)** — Inspects each step's response (tool calls, structured output, truncation/stall, errors) and decides whether to advance, retry with a stronger model, or adapt the next step.
3. **Task DAG Planner (`dagPlanner.ts`)** — Builds a deterministic task checklist / DAG with dependencies, assigned capability tiers, and per-task timeouts.
4. **Parallel Runner, Watchdog & Checkpoint/Resume (`orchestratorRunner.ts`, `checkpointStore.ts`)** — Executes independent DAG nodes in parallel, enforces per-task `AbortController` watchdog timeouts, persists step checkpoints, and resumes from the last valid checkpoint across model switches or restarts.

## Rejected Alternatives

- **Embedding multi-turn agent loops inside `open-sse/services/combo.ts`:** Rejected because `combo.ts` is a stateless per-request router; coupling stateful DAGs and tool execution into the hot path increases latency, memory, and regression risk.
- **Replacing `smart-auto-decision`:** Rejected because `smart-auto-decision` already handles per-request model selection, provider wildcards, and resilience/fallback cleanly.

## Consequences

- Zero regression risk to `smart-auto-decision` and the `/v1/chat/completions` hot path.
- Fully reversible and testable in isolation (`tests/unit/orchestrator/`).
