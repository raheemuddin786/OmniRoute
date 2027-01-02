# Call Logs Rows Recheck (2027-01-02)

Re-checked `995f6d6b`, `52fc62cd`, `957dd928`, and `f44ee73d` across `~/.omniroute/call_logs/*.json`, `request_detail_logs` in `~/.omniroute/storage.sqlite`, and `~/.omniroute/app.log`.

- `995f6d6b`: NOT DETERMINABLE — `call_logs/2027-01-02T13-50-40.764Z_995f6d6b-1083-4d5a-b7d2-88b2c8d9ea67.json` has `requestBody` = `"[omitted: call log artifact size limit exceeded]"` and `pipeline.openaiRequest`/`clientRawRequest` without `messages`; `request_detail_logs` in `storage.sqlite` has 0 matching rows; `app.log` has 0 matching entries.
- `52fc62cd`: NOT DETERMINABLE — `call_logs/2027-01-02T13-54-07.029Z_52fc62cd-ec95-42af-a2b1-c4690fe5e96b.json` has `requestBody` = `"[omitted: call log artifact size limit exceeded]"` and `pipeline.openaiRequest`/`clientRawRequest` without `messages`; `request_detail_logs` in `storage.sqlite` has 0 matching rows; `app.log` has 0 matching entries.
- `957dd928`: NOT DETERMINABLE — `call_logs/2027-01-02T13-56-29.028Z_957dd928-df3b-4f82-96f2-2f21328b852f.json` has `requestBody` = `"[omitted: call log artifact size limit exceeded]"` and `pipeline.openaiRequest`/`clientRawRequest` without `messages`; `request_detail_logs` in `storage.sqlite` has 0 matching rows; `app.log` has 0 matching entries.
- `f44ee73d`: NOT DETERMINABLE — `call_logs/2027-01-02T13-58-13.931Z_f44ee73d-9e93-4b16-bf8e-5e5a8d5c5732.json` has `requestBody` = `"[omitted: call log artifact size limit exceeded]"` and `pipeline.openaiRequest`/`clientRawRequest` without `messages`; `request_detail_logs` in `storage.sqlite` has 0 matching rows; `app.log` has 0 matching entries.

**Reconciliation:** The earlier report claiming image blocks were present in the pipeline for these four rows was wrong; `pipeline` in these four `call_logs` JSON files contains no `messages` array, and `requestBody` is omitted due to the call log artifact size limit.
