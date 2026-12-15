# CCR, Session-Dedup & SPB-IR Corruption Audit Report

## Root Causes & Fixes

1. **S1 & S6 — Latest user turn compressed by CCR**
   - **Root Cause**: `processMessages()` in `open-sse/services/compression/engines/ccr/index.ts:800-850` only skipped `system`, `tool`, and pure-`tool_result` user messages, allowing the latest `user` text message to be replaced with `[CCR retrieve hash=<24hex> chars=N]`.
   - **Fix**: Updated `processMessages()` in `open-sse/services/compression/engines/ccr/index.ts` to skip only `lastUserTextIdx` (the latest non-`tool_result` user message), preserving first-turn compression and older history compression.

2. **S3 & S4 — `[dedup:ref sha=<24hex>]` replacing assistant responses**
   - **Root Cause**: `processMessages()` in `open-sse/services/compression/engines/session-dedup/index.ts:412-414` only skipped `system`, allowing earlier `assistant` turns to be rewritten with `[dedup:ref sha=<24hex>]`.
   - **Fix**: Updated `processMessages()` in `open-sse/services/compression/engines/session-dedup/index.ts` to skip `role === "assistant"`.

3. **S5 — Plain question classified as `DATA`, `API`, `TEST` in SPB-IR**
   - **Root Cause**: `decomposeRequestIntoLedger()` in `open-sse/services/spb/contextPartition.ts:628-675` inferred `DATA`/`API`/`TEST` items even for single-item/plain requests.
   - **Fix**: Gated `Infer required-implied items` on `MIN_EXPLICIT_ITEMS_FOR_INFERENCE = 2`, preserving `PRE-EXECUTION MANDATE` and full inference for genuine multi-layer tasks.

## Verification Evidence

- `npm run typecheck:core`: exit `0`
- `npx eslint` on changed files: 0 new errors/warnings (1 pre-existing `droppedDurableWrites` at `ccr/index.ts:228` proven present at `310d889c96`)
- `node --import tsx/esm --test tests/unit/ccr-dedup-spb-regression.test.ts`: `4/4` passing
- Token measurement (`ccrEngine.apply` on 3-turn payload): `2347` -> `1838` tokens (`21.69%` savings)
