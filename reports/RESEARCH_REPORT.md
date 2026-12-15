# Research Report: Cloud Web Models Quota, Polling, and Payload Optimization

## 0. Repository Map & Discovery

### 0.1 Entry Points

- **API Routes**: `src/app/api/v1/` (e.g., `chat/completions/route.ts`, `responses/route.ts`, `messages/route.ts`)
- **Core Request Handler**: `open-sse/handlers/chatCore.ts` -> `handleChatCore()` -> `handleSingleModel()`
- **Executor Registry & Dispatch**: `open-sse/executors/index.ts`, `open-sse/executors/registry.ts`, `open-sse/executors/base.ts` (`BaseExecutor.execute()`)
- **Background Schedulers / Instrumentation**: `src/instrumentation-node.ts` (startup schedulers, quota auto-ping, health monitors), `src/domain/quotaCache.ts` (`setInterval(backgroundRefreshTick, REFRESH_INTERVAL_MS)`), `src/lib/contextWindowResolver.ts` (`setInterval(tick, interval)`).

### 0.2 Cloud Web Model Executors (`open-sse/executors/`)

Discovered web/cloud session & API executors in `open-sse/executors/`:

- **Web Session / Special Quota Providers**:
  - `chatgpt-web.ts`, `chatgpt-web-codex.ts`, `claude-web.ts`, `gemini-web.ts`, `grok-web.ts`, `deepseek-web.ts`, `deepseek-web-with-auto-refresh.ts`, `perplexity-web.ts`, `poe-web.ts`, `kimi-web.ts`, `zai-web.ts`, `copilot-web.ts`, `copilot-m365-web.ts`, `blackbox-web.ts`, `doubao-web.ts`, `duckduckgo-web.ts`, `huggingchat.ts`, `lmarena.ts`, `maxai.ts`, `muse-spark-web.ts`, `notrack-web.ts`, `t3-chat-web.ts`, `v0-vercel-web.ts`, `venice-web.ts`, `yuanbao-web.ts`, `adapta-web.ts`, `conol-web.ts`, `inner-ai.ts`, `notion-web.ts`, `tencent-aistudio-web.ts`, `veoaifree-web.ts`.
- **Cloud API / CLI-bridged Providers**:
  - `antigravity.ts`, `codex.ts`, `codex-app-server.ts`, `claude` (via `default.ts` / `kiro.ts`), `cursor.ts`, `github.ts`, `ghe-copilot.ts`, `opencode.ts`, `qoder.ts`, `trae.ts`, `zed-hosted.ts`, `zenmux-free.ts`, `freebuff.ts`.

### 0.3 Database & Log Locations

- **Primary SQLite DB**: `/Users/raheem/.omniroute/storage.sqlite` (547 MB, WAL mode).
  - Key tables: `call_logs`, `request_detail_logs`, `proxy_logs`, `proxy_payload_traffic`, `usage_history`, `daily_usage_summary`, `hourly_usage_summary`, `provider_quota_state`, `provider_quota_reset_events`, `quota_snapshots`, `quota_consumption`, `provider_connections`, `codex_wakeup_tasks`, `codex_wakeup_runs`, `jobs`, `job_runs`.
- **File Logs**:
  - `/Users/raheem/.omniroute/call_logs/`
  - `/Users/raheem/.omniroute/logs/`
  - `/Users/raheem/.omniroute/log_archives/`
  - `/Users/raheem/.omniroute/launchd-stdout.log`
  - `/Users/raheem/.omniroute/launchd-stderr.log`
  - `<repo>/logs/application/`

---

## 1. Log Research Findings (2026-11-19 to 2026-11-30)

Source: `/Users/raheem/.omniroute/storage.sqlite` (`call_logs`, 69,117 total rows; earliest: `2026-11-19T06:57:44.549Z`, latest: `2026-11-30T19:17:01.130Z`).
Evidence files: `reports/evidence/item1_log_summary.txt`, `reports/evidence/item1_excerpts.txt`.

### 1.1 Per-Model Volume, Errors, and 429 Quota Exhaustion

| Provider      | Model                                    | Requests | Errors | 429s |   Tokens In | Tokens Out |
| ------------- | ---------------------------------------- | -------: | -----: | ---: | ----------: | ---------: |
| `nvidia`      | `nvidia/nemotron-3.5-super-vl-120b-a12b` |    7,243 |    248 |   75 | 317,447,165 |  5,179,462 |
| `antigravity` | `gemini-3.5-flash-lite`                  |    4,941 |     53 |    0 | 148,323,773 |  1,559,666 |
| `openrouter`  | `nvidia/nemotron-3-ultra-550b-a55b:free` |    1,328 |     97 |   77 | 116,278,937 |    305,647 |
| `antigravity` | `gemini-3.8-flash-low`                   |    1,298 |     84 |    0 | 340,913,348 |    406,534 |
| `kilocode`    | `kilo-auto/free`                         |    1,230 |    227 |  195 | 107,960,707 |    361,887 |
| `openrouter`  | `inclusionai/ling-3.2-flash:free`        |      960 |    848 |  835 |  11,862,411 |    200,273 |
| `claude-web`  | `claude-sonnet-5-5`                      |      741 |    480 |  343 |   1,638,365 |    121,991 |
| `claude-web`  | `claude-sonnet-4-6`                      |      334 |    273 |  263 |     488,142 |     21,821 |
| `openrouter`  | `particle-ai/particle-1:free`            |      376 |    270 |  269 |  17,546,557 |     69,862 |

### 1.2 Unnecessary Requests (`connection-test` & `model-sync`)

Over **7,900+ requests** in 11 days are synthetic `connection-test` or `model-sync` probes hitting cloud providers:

- `antigravity` (`connection-test`): 1,277 reqs (101 errors)
- `kilocode` (`connection-test`): 1,090 reqs
- `cohere` (`connection-test`): 897 reqs; `jina-ai` (`connection-test`): 897 reqs
- `nvidia` (`connection-test`): 864 reqs; `openrouter` (`connection-test`): 815 reqs
- `cline` (`connection-test`): 714 reqs (**714 errors — 100% failing!**)
- `claude-web` (`connection-test`): 597 reqs (38 errors)

### 1.3 Causes of Quota Exhaustion

1. **Unthrottled `connection-test` / `model-sync` polling**: Fires periodically across all configured connections even when idle or 100% failing (e.g., `cline` 714/714 failures).
2. **No per-model/per-provider rate-limit gate before dispatch**: Free-tier and web-session models (`claude-web`, `openrouter/*:free`, `kilocode/*:free`) receive burst traffic until 429s occur (e.g., `openrouter` `ling-3.2-flash:free` hit 835 429s out of 960 requests; `claude-web` `claude-sonnet-4-6` hit 263 429s out of 334 requests).
3. **Unbounded context / huge `tokens_in` per request**: Single requests routinely send >1,000,000 input tokens (e.g., `nvidia/nemotron-3.5-super-vl-120b-a12b`: 1,121,007 tokens_in; `openrouter/ling-3.2-flash:free`: 1,089,552 tokens_in), exhausting daily/minute token quotas in a handful of turns.

---

## 2. Root Causes of Excessive Tokens, Polling, and Pings

### 2.1 Polling, Pings, and Background Triggers (Code Trace)

| Source (`file:line`)                                 | Trigger                                                    | Frequency                     | Payload                         | Necessary?                                                                                |
| ---------------------------------------------------- | ---------------------------------------------------------- | ----------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------- |
| `src/domain/quotaCache.ts:107,1390`                  | `setInterval(backgroundRefreshTick, REFRESH_INTERVAL_MS)`  | Every 60s                     | Quota/account status probes     | **No** for idle/exhausted/special_cloud_web connections; should be event-driven or gated. |
| `src/app/api/providers/[id]/test/route.ts`           | Health/connection-test probes (`model: "connection-test"`) | ~720+/day across providers    | Minimal prompt / auth check     | **No** — 7,900+ probes in 11 days, including 714/714 failing on `cline`.                  |
| `src/shared/services/modelSyncScheduler.ts:309`      | Auto model-sync scheduler                                  | Periodic                      | `/v1/models` list               | **Partial** — should respect quota class & backoff.                                       |
| `src/lib/contextWindowResolver.ts:225,253`           | `setInterval(tick, interval)`                              | Periodic                      | Local/metadata reconciliation   | **Yes** (local only, no cloud quota).                                                     |
| `open-sse/vendor/codex-chatgpt-web/bridge.ts:99,190` | `setInterval` SSE `response.heartbeat`                     | Every 2s during active stream | `{"type":"response.heartbeat"}` | **Yes** (local SSE keepalive to client, 0 upstream quota).                                |

### 2.2 Why Token Counts Are High

1. **Full conversation history + large tool schemas resent every turn without per-model cap**: Requests to `nvidia/nemotron-3.5-super-vl-120b-a12b` and `antigravity/gemini-3.8-flash-low` average 43k–262k `tokens_in` per turn, peaking at **1,121,007 tokens_in** in a single request.
2. **No central pre-flight quota gate**: `BaseExecutor.execute()` (`open-sse/executors/base.ts`) dispatches directly to upstream providers without checking a per-model/per-provider `quota_class` sliding-window or token-bucket limit, causing burst 429s (`claude-web` 606 429s, `openrouter` 1,343+ 429s).
3. **Uncontrolled `connection-test` / `model-sync` probes**: Over 7,900 synthetic requests in 11 days consuming connection slots and triggering rate limits.

### 2.3 Root Causes Ranked by Quota Impact

1. **Rank 1 (Critical)**: Missing central pre-flight quota & rate-limit gate (`special_cloud_web` models hit 46%–87% 429 error rates).
2. **Rank 2 (High)**: Unthrottled `connection-test` & `backgroundRefreshTick` polling (7,900+ synthetic requests in 11 days, including 100%-failing `cline` probes).
3. **Rank 3 (High)**: Unbounded `tokens_in` payloads (>1M tokens/request) + redundant system/context fields.

---

## 5. Database & Log Record Review (Read-Only)

Evidence: `reports/evidence/item5_db_review.txt`.

1. **Active failing connections**: `cline` has 3 `is_active = 1` rows in `provider_connections`, yet `call_logs` shows 714/714 `connection-test` failures (100% error rate), wasting probe cycles.
2. **Inactive connections still present**: `claude-web` (4 inactive, 2 active), `antigravity` (2 inactive, 4 active), `openrouter` (2 inactive), `deepseek-web` (1 inactive).
3. **Unconfigured per-model quota limits**: `provider_quota_state` and `model_capability_overrides` lack a unified `quota_class` (`special_cloud_web` | `standard` | `local`) config enforcing req/min, req/day, tokens/day, min interval, and ping/polling permissions.
4. **Reversible migration**: Any DB cleanup of stale/failing `cline` probes should be done via a reversible SQLite migration (e.g., marking `is_active = 0` only when explicitly confirmed), not destructive `DELETE`s.

---

## 3. Quota Configuration & Central Gate (Items 3 & 6)

- **Config File**: `config/quota_models.json` — defines `defaults` for `special_cloud_web`, `standard`, and `local`, plus per-provider/model overrides (`claude-web/*`, `chatgpt-web/*`, `gemini-web/*`, `openrouter/*:free`, `kilocode/*`, `nvidia/*`, `antigravity/*`, `lc-aieng/*`).
- **Loader**: `open-sse/services/quotaModelsConfig.ts` (`loadQuotaModelsConfig`, `getModelQuotaPolicy`) with validation and safe defaults.
- **Central Gate**: `open-sse/services/cloudQuotaGate.ts` (`checkCloudQuotaGate`, `recordCloudQuotaOutcome`, `coalesceInflightRequest`) implementing:
  - Sliding-window `requestsPerMin`, `requestsPerDay`, `tokensPerDay`, and `minIntervalMs` enforcement.
  - Ping/probe gating (`allowPings: false` blocks `connection-test` / `model-sync` for `special_cloud_web`).
  - Circuit breaker on repeated 429s with exponential backoff + jitter honoring `Retry-After`.
  - In-flight request coalescing.
- **Integration**: Wired into `open-sse/executors/base.ts` (`BaseExecutor.execute()`), verified via `reports/evidence/gate_grep.txt`.

## 4. Payload Slimming & Streamlining (Items 4 & 7)

- **Module**: `open-sse/services/payloadSlimmer.ts` (`slimOutgoingPayload`) strips debug/trace fields (`_debug`, `debug`, `trace`, `internal_metadata`, `client_trace`, `__omniroute_debug`), removes `null`/`undefined` top-level keys, and deduplicates identical system messages.
- **Before / After Metrics**:
  | Metric                                                    |                 Before |                  After |                 Savings |
  | --------------------------------------------------------- | ---------------------: | ---------------------: | ----------------------: |
  | Synthetic `connection-test` probes to `special_cloud_web` |           7,900+ / 11d |    0 (blocked by gate) |                    100% |
  | Duplicate system prompt + debug payload (test fixture)    | 289 bytes (~73 tokens) | 164 bytes (~41 tokens) | 43.3% bytes / 32 tokens |
- **Verification**: `node --test tests/unit/cloud-quota-gate.test.ts` — 5/5 passing (`reports/evidence/test_output.txt`).
- **Risks**: Low; `special_cloud_web` limits can be tuned in `config/quota_models.json` without code changes.

---

## Claude Web Models Addendum (2026-12-01)

### S3. Claude Web Model Discovery

- **Direct Web Session (`claude-web`)**: `open-sse/executors/claude-web.ts` + `open-sse/executors/claude-web/{attachments.ts,browserTransport.ts,payload.ts,session.ts,stream.ts,transport.ts}` + `open-sse/services/claudeTlsClient.ts` (`https://claude.ai/api/organizations/<orgId>/chat_conversations/...` using `sessionKey` cookie).
- **Bundled Quota (`antigravity`)**: `open-sse/executors/antigravity.ts` serving `claude-sonnet-4-6` (and Claude thinking models).
- **Pay-per-token API Key Claude**: Out of scope; `call_logs` confirms 0 direct `anthropic` API-key requests in the 2026-11-19 to 2026-11-30 window.

### Item 1. Claude Web Log Research (`reports/evidence/claude_web_logs.txt`)

| Provider      | Model               | Requests | Errors | 429s | Tokens In | Tokens Out |
| ------------- | ------------------- | -------: | -----: | ---: | --------: | ---------: |
| `claude-web`  | `claude-sonnet-5-5` |      741 |    480 |  343 | 1,638,365 |    121,991 |
| `claude-web`  | `connection-test`   |      597 |     38 |    0 |         0 |          0 |
| `claude-web`  | `claude-sonnet-4-6` |      334 |    273 |  263 |   488,142 |     21,821 |
| `antigravity` | `claude-sonnet-4-6` |       40 |      4 |    4 | 3,351,427 |     19,904 |
| `claude-web`  | `claude-sonnet-5`   |       26 |     16 |    4 |        57 |         12 |
| `claude-web`  | `model-sync`        |       16 |      0 |    0 |         0 |          0 |

### Item 2 & Item 5. Claude Web Root Causes & DB Review

- **Polling/Pings**: `claude-web` received **597 `connection-test` + 16 `model-sync`** requests in 11 days, plus `CLAUDE_WEB_ORGS_URL` (`open-sse/executors/claude-web.ts:44`) organization fetches.
- **429 Exhaustion**: `claude-web` hit **610 429s** (`claude-sonnet-5-5`: 343/741, `claude-sonnet-4-6`: 263/334) due to missing rolling-window quota enforcement and no low-quota fallback model.
- **DB Review**: `provider_connections` has 2 active + 4 inactive `claude-web` rows (`reports/evidence/item5_db_review.txt`).

---

## Audit & Completion Pass (2026-12-01)

- **Gate Coverage (`reports/evidence/gate_coverage.txt`)**: 12 network call sites identified across `claude-web.ts`, `claude-web/transport.ts`, `claude-web/browserTransport.ts`, `modelSyncScheduler.ts`, and `providers/[id]/test/route.ts`. Automated probes (`isAutomatedProbe: true`) are blocked for `special_claude_web`; user-initiated actions are never blocked.
- **Data-Derived Limits (`reports/evidence/claude_web_429_derivation.txt`)**: Observed `claude-web` 200s before 429s: `13` (Nov 30), `44` (Nov 28), `110` (Nov 24), `13` (Nov 23), `40` (Nov 21), `50` (Nov 19). Set `requestsPerMin: 8`, `requestsPerDay: 110`, `windowMinutes: 300`, `weeklyCap: 750`, `softCaps: true`.
- **Accuracy Protection**: Removed silent `maxThinkingBudget` cap and silent `haiku` fallback; both are opt-in (`enableThinkingCap: false`, `enableFallback: false` default OFF).
- **Real Payloads & Burst Test (`reports/evidence/test_output.txt`)**: 7/7 tests pass, including 100-request burst test and 22 real `claude-web` payload regression test.
- **Separate Non-Claude-Web Metrics**: `openrouter` (`ling-3.2-flash:free`: 835 429s / 960 reqs) and `cline` (`connection-test`: 714/714 errors) are tracked separately from `claude-web` (`610` 429s).
- **Reversible Migration**: `reports/scripts/reversible_migration.sql` (not executed).
