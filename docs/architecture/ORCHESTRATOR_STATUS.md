---
title: "Orchestrator Feature: Architecture, Status and RCA Log"
---

# OmniRoute Orchestrator Feature — Architecture, Status & RCA Log

## 1. Goals

The Orchestrator layer (`orchestrate` strategy) was built to close the gap between **per-request model routing** (`smart-auto-decision`) and **multi-step agent orchestration**:

1. **Dynamic Tool & Context Selection:** Send only the tools and context slices relevant to each task within token budgets.
2. **Response Inspection & Adaptation:** Inspect each step's output (valid, empty, truncated, error, `watchdog_timeout`) and decide whether to advance, retry, escalate to a fallback model, or abort.
3. **Task DAG Planning:** Convert prompts into a dependency-aware task DAG (`TaskNode[]`), while keeping interactive `/v1/messages` tool-use turns as a single task to avoid unnecessary fan-out.
4. **Parallel Execution, Watchdog & Checkpoint/Resume:** Run independent tasks concurrently with `AbortController` watchdog timeouts, mid-task model escalation, and durable checkpoints.

---

## 2. End-to-End Architecture & Files

| File                                                                                                                                                                                                                                                   | Purpose & Logic                                                                                                                                                                                                                                                                                         |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [src/lib/orchestrator/types.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/lib/orchestrator/types.ts)                                                                                                                              | Zod schemas & TypeScript types (`TaskNode`, `ToolSpec`, `StepResponse`, `CheckpointRecord`, `OrchestratorRunResult`).                                                                                                                                                                                   |
| [src/lib/orchestrator/toolContextSelector.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/lib/orchestrator/toolContextSelector.ts)                                                                                                  | `selectToolsAndContext()` filters `availableTools` by `requiredTools` / `intent` and packs `contextChunks` within `maxContextTokens`.                                                                                                                                                                   |
| [src/lib/orchestrator/responseAdapter.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/lib/orchestrator/responseAdapter.ts)                                                                                                          | `inspectAndAdapt()` returns `advance`, `retry_same`, `escalate_model` (immediate on `watchdog_timeout`), or `abort`.                                                                                                                                                                                    |
| [src/lib/orchestrator/checkpointStore.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/lib/orchestrator/checkpointStore.ts)                                                                                                          | `InMemoryCheckpointStore` and `FileCheckpointStore` persist per-task state so resumed runs skip completed tasks.                                                                                                                                                                                        |
| [src/lib/orchestrator/orchestratorRunner.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/lib/orchestrator/orchestratorRunner.ts)                                                                                                    | `runTaskDag()` schedules ready DAG nodes in parallel (`maxConcurrency`), enforces `AbortController` watchdog timers, and iterates `modelCandidates` on failure.                                                                                                                                         |
| [src/lib/orchestrator/dagPlanner.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/lib/orchestrator/dagPlanner.ts)                                                                                                                    | `planDag()` builds the `TaskNode[]` list from incoming `messages` and `tools`.                                                                                                                                                                                                                          |
| [src/app/api/v1/orchestrate/route.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/app/api/v1/orchestrate/route.ts) & [handler.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/app/api/v1/orchestrate/handler.ts) | Dedicated `POST /api/v1/orchestrate` endpoint for explicit DAG payloads with `FileCheckpointStore` persistence.                                                                                                                                                                                         |
| [src/sse/handlers/chat.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/src/sse/handlers/chat.ts)                                                                                                                                        | Attaches `clientRawRequest` onto `body._clientRawRequest` before calling `handleComboChat()`.                                                                                                                                                                                                           |
| [open-sse/services/combo.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/open-sse/services/combo.ts)                                                                                                                                    | Calls `tryOrchestrateDispatch()` when the combo strategy is `orchestrate`, passing `body._clientRawRequest`.                                                                                                                                                                                            |
| [open-sse/services/combo/dispatchPrelude.ts](file:///Users/raheem/work/tools/rashizun-omni/rashiza-omni/open-sse/services/combo/dispatchPrelude.ts)                                                                                                    | `tryOrchestrateDispatch()` expands wildcards, filters healthy targets (circuit breaker, expired/cooldown, model lockouts), runs `runTaskDag()`, preserves `body.tools` schemas, forwards `tool_calls`, and formats Anthropic (`Message` JSON / SSE) or OpenAI (`chat.completion` JSON / SSE) responses. |

---

## 3. Issues Encountered & Resolutions

1. **`Unable to determine provider for model 'orchestrate'`:**
   - _Cause:_ Wildcard combos had empty `resolvedTargets` before expansion, so `preferredModel` fell back to `combo.strategy` (`"orchestrate"`).
   - _Fix:_ Expanded wildcards in `tryOrchestrateDispatch()` before resolving targets.
2. **`Write tool failing with "content is missing"`:**
   - _Cause:_ `tryOrchestrateDispatch()` reconstructed `stepBody.tools` with `parameters: { type: "object", properties: {} }` and dropped `tool_calls` from responses.
   - _Fix:_ Preserved original `body.tools` schemas for selected tools and forwarded `tool_calls` + `finish_reason`.
3. **`[502] Orchestrator run ... finished with status partial`:**
   - _Cause:_ `planDag()` split single `/v1/messages` turns into 14 tasks, `tryOrchestrateDispatch()` bypassed health/cooldown filtering, only tried 2 models, and masked upstream errors as `502`.
   - _Fix:_ Kept interactive tool-use turns as 1 task, filtered targets by circuit breaker/connection health, passed all `modelCandidates`, and propagated actual upstream error status/message.
4. **MITM Typecheck `TS2345` (`string` vs `Record<string, unknown>`):**
   - _Cause:_ `getCachedProviderPoolConnections(parsed.provider)` was called synchronously inside `.filter()` without `await` or `{ provider }`.
   - _Fix:_ Replaced with an `async` `for...of` loop and per-provider `Map` cache.
5. **Claude Code `body is JSON but not a Message` / `0 stream events received`:**
   - _Cause:_ `tryOrchestrateDispatch()` returned OpenAI `chat.completion` JSON because `clientRawRequest` was not passed from `chat.ts` → `combo.ts` → `dispatchPrelude.ts`, so `isAnthropic` was always `false`.
   - _Fix:_ Wired `clientRawRequest` through `body._clientRawRequest` and added Anthropic `Message` JSON + Anthropic SSE formatting.

---

## 4. Current Status & Pending Items

- **Verified:** `npx tsc -p tsconfig.mitm.json` (0 errors) and **18/18** orchestrator unit/integration tests pass.
- **Pending:**
  1. **Rebuild & Restart:** The latest `clientRawRequest` / Anthropic SSE fix must be built and restarted in the running OmniRoute service.
  2. **Pre-existing Lint/Typecheck:** `src/sse/handlers/chat.ts` has 8 pre-existing `@typescript-eslint/no-unused-vars` errors unrelated to orchestration.
  3. **Full-Repo CI Gate:** Run `npm run test:all` and `npm run build` before merging.
