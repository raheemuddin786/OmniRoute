# Issues Log

1. **Tool Failure (Resolved)**: `reports/scripts/analyze_logs.py` exited with code 1 on `proxy_payload_traffic` (`no such column: provider`). Diagnosed via `PRAGMA table_info(proxy_payload_traffic)` (`route_kind`, `upload_bytes`, `download_bytes`), updated query, re-ran to exit code 0 (`reports/evidence/item1_log_summary.txt`).
2. **Tool Failure (Resolved)**: DB inspection exited with code 1 on `jobs.status` and `provider_quota_state.provider`. Diagnosed via `PRAGMA table_info`, updated columns (`jobs.enabled`, `provider_quota_state.model`), re-ran to exit code 0 (`reports/evidence/item5_db_review.txt`).
3. **Tool Failure (Resolved)**: `request_detail_logs` had `0` rows for `claude-web` (`no such column: request_body`). Pivoted to `~/.omniroute/call_logs/` JSON files and captured 22 real `claude-web` payloads (`reports/evidence/claude_web_real_payloads.json`).
