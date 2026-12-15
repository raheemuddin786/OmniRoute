# Consolidated Audit & Release Report

- **Branch**: `feat/consolidated-release`
- **Base History**: Includes `3143e785f6`, `cad25a3eab`, `9ed849b4ee`, `1643f03018`, and `6815b46129`.

---

## Step 1: Vision Leftovers (P2, P3, P4)

### P3: `claude-opus-5`, `claude-sonnet-5`, `claude-haiku-5` Evidence

- `claude-opus-5`: `open-sse/services/syntxModels.ts:42-49` (`id: "claude-opus-5"`, `vision: true`).
- `claude-sonnet-5`: `open-sse/services/syntxModels.ts:96-103` (`id: "claude-sonnet-5"`, `vision: true`).
- `claude-haiku-5`: `open-sse/config/providers/registry/claude/web/index.ts:94` (`"claude-haiku-5"`), `open-sse/services/chatplaygroundModels.ts:105` (`"claude-haiku-5-5"`).
- **Result**: All 3 entries retained; unit test `P3: claude-opus-5, claude-sonnet-5, and claude-haiku-5 are recognized as vision-capable` passes.

### P4: `lc-aieng` Embedding / Reranker Guard

- **Finding**: `isNonChatModalityModel()` was defined in `src/shared/constants/visionModels.ts:123` but was not wired into `src/lib/guardrails/visionBridge.ts`.
- **Before**: `VisionBridgeGuardrail.preCall` rerouted `lc-aieng/BAAI/bge-reranker-base` to `ddgw/gpt-5.4-mini` (test `P4` failed).
- **Fix**: Added `if (isNonChatModalityModel(model)) { return undefined; }` at the entry of `VisionBridgeGuardrail.preCall` in `src/lib/guardrails/visionBridge.ts`.
- **After**: `P4` test passes (`res === undefined`).

### P2: User-Visible Notice When Image Is Stubbed

- **Before**: `VisionBridgeGuardrail.preCall` replaced unavailable images with `[Image i]: (unavailable — no vision-capable provider connected)` in the prompt only; `res.meta.stubbedImageCount` was `undefined` (test `P2` failed).
- **Fix**: Tracked `stubbedImageCount` in `src/lib/guardrails/visionBridge.ts` and emitted `meta.gatewayWarning` and `meta.stubbedImageCount` when `stubbedImageCount > 0`.
- **After**: `P2` test passes (`stubbedImageCount === 1`, `gatewayWarning` matches `/unavailable placeholder/i`).

---

## Step 2 & Step 3: Instruction Adherence (P1)

- **Judgeable rows**: **32** (`honored: 21`, `violated: 5`, `unclear: 6`; 3 tool-call-only turns excluded as `not judgeable`) across **23 distinct sessions**.
- **Full Step 2 & Step 3 tables**: Recorded verbatim in `docs/audit/P1_FINDINGS.md`.
- **Counts by Category**: `present-but-ignored: 11`, `gateway-lost: 0`, `client-side: 0`.
- **Counts by Stage**: `upstream-model (deferred/tool-only): 6`, `upstream-model: 3`, `upstream-model (empty response): 2`.

---

## Step 4: Gateway-Caused Losses

- **Result**: `0` `gateway-lost` rows were found in Step 3; all 11 `violated`/`unclear` constraints were present verbatim in `requestBody`. No gateway compression/dedup/trimming code changes were needed.

---

## Step 5: Auditor DB Summary

Loaded `adherence_ledger_v3.jsonl` (32 rows) via `recordConstraintEvent` and queried `queryConstraintViolationSummary()`:

- `claude-web` (`honored`, `null`): `12`
- `antigravity` (`honored`, `null`): `5`
- `antigravity` (`unclear`, `present-but-ignored`): `5`
- `openrouter` (`honored`, `null`): `3`
- `antigravity` (`violated`, `present-but-ignored`): `2`
- `cloudflare-playground` (`violated`, `present-but-ignored`): `1`
- `kilocode` (`unclear`, `present-but-ignored`): `1`
- `kilocode` (`violated`, `present-but-ignored`): `1`
- `nvidia` (`honored`, `null`): `1`
- `nvidia` (`violated`, `present-but-ignored`): `1`
- **Total**: `21 honored + 5 violated + 6 unclear = 32` (exact match with Step 2).

---

## Step 6: Verification

- `eslint` on `src/lib/guardrails/visionBridge.ts` and `tests/unit/vision-bridge-claude-web.test.ts`: exit `0`
- `npm run typecheck:core`: exit `0`
- Unit tests (`vision-bridge-claude-web.test.ts`, `claude-web-image-attachments.test.ts`, `ccr-expand-guard.test.ts`, `instruction-adherence.test.ts`): **17/17 passing**

---

## Remaining Risks

1. Low-end / free-tier upstream models (`gemini-3.5-flash-lite`, `kilo-auto/free`, `zai-org/glm-5.2`) continue to exhibit tool-only deferral loops, format violations, and empty responses even when constraints are present verbatim in `requestBody`.
2. `meta.gatewayWarning` is surfaced in guardrail metadata; downstream HTTP/SSE response headers can optionally forward `meta.gatewayWarning` if clients do not inspect guardrail metadata.
