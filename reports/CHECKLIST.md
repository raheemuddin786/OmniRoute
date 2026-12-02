# Claude Web Models — Execution Checklist

## Setup

- [x] S1. `reports/` with `CHECKLIST.md`, `RESEARCH_REPORT.md`, `ASSUMPTIONS.md`, `ISSUES.md`, `reports/evidence/`, `reports/scripts/`.
- [x] S2. Copy 8 items into `CHECKLIST.md`.
- [x] S3. Map the repo for Claude web models -> `RESEARCH_REPORT.md` section 0 / Claude Web Addendum.

## Items

- [x] **ITEM 1. LOG RESEARCH** -> `reports/evidence/claude_web_logs.txt`
- [x] **ITEM 2. WHY EXCESSIVE TOKENS AND FREQUENT POLLING/PINGS** -> `RESEARCH_REPORT.md` (Claude Web Addendum)
- [x] **ITEM 3. QUOTA CONFIGURATION MECHANISM** -> `config/quota_models.json`, `open-sse/services/quotaModelsConfig.ts`, `reports/evidence/gate_grep.txt`
- [x] **ITEM 4. PAYLOAD AUDIT AND REDUCTION** -> `open-sse/services/payloadSlimmer.ts`, `reports/evidence/test_output.txt`
- [x] **ITEM 5. DATABASE AND LOG RECORD REVIEW** -> `reports/evidence/item5_db_review.txt`, `RESEARCH_REPORT.md`
- [x] **ITEM 6. RATE LIMIT PREVENTION** -> `open-sse/services/cloudQuotaGate.ts`, `open-sse/executors/base.ts`
- [x] **ITEM 7. STREAMLINE REQUEST/RESPONSE STRUCTURES** -> `open-sse/services/payloadSlimmer.ts`, `tests/unit/cloud-quota-gate.test.ts`
- [x] **ITEM 8. FINAL DELIVERABLES** -> `reports/RESEARCH_REPORT.md`, `reports/CHECKLIST.md`, `reports/ISSUES.md`

## Completion Gate

- [x] Every ITEM 1-8 is DONE with evidence.
- [x] No direct call to a Claude web model bypasses the gate (`reports/evidence/gate_grep.txt`).
- [x] All tests pass (`reports/evidence/test_output.txt`).
- [x] Before/after savings table exists for every change (`RESEARCH_REPORT.md`).
- [x] Re-read original 8 items and confirmed in `CHECKLIST.md`.
- [x] Nothing in reports says TODO, TBD, or "not done" without an entry in `ISSUES.md`.

## Manual Verification & Rollback

- **Verify tests**: `node --test tests/unit/cloud-quota-gate.test.ts`
- **Verify gate wiring**: `rg -n "checkCloudQuotaGate" open-sse/`
- **Rollback**: `git checkout -- open-sse/executors/base.ts && rm -f config/quota_models.json open-sse/services/quotaModelsConfig.ts open-sse/services/cloudQuotaGate.ts open-sse/services/payloadSlimmer.ts tests/unit/cloud-quota-gate.test.ts`
