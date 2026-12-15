# Workstream B Report V2: Real Judged Adherence Audit

## 1. Real Judged Verdicts (`adherence_ledger_v2.jsonl`, 8 rows from Batches 1–2)
| Conversation | Provider/Model | Turn | User Quote | Assistant Quote | Verdict | End-to-End |
|---|---|---:|---|---|---|---|
| `53721e48` | `claude-web/claude-sonnet-5-5` | 57 | `what agent means?` | `"Agent" here means the coding agent...` | `honored` | `completed` |
| `8d6366d4` | `claude-web/claude-sonnet-5-5` | 42 | `u should always share in md format only` | `This report shows real defects...` | `violated` | `diverted` |
| `6dac2483` | `claude-web/claude-sonnet-5-5` | 42 | `u should always share in md format only` | `The memory lookup isn't available...` | `violated` | `diverted` |
| `884c6fb3` | `claude-web/claude-sonnet-5-5` | 41 | `u should always share in md format only` | `Here's the review... sharing it as Markdown` | `honored` | `completed` |
| `51788f0c` | `antigravity/gemini-3.5-flash-lite` | 29 | `Verify against current code before asserting` | `content: null (tool_calls turn)` | `unclear` | `stopped` |
| `11ef0024` | `antigravity/gemini-3.5-flash-lite` | 29 | `Verify against current code before asserting` | `content: null (tool_calls turn)` | `unclear` | `stopped` |
| `71cf8a75` | `antigravity/gemini-3.5-flash-lite` | 29 | `Verify against current code before asserting` | `content: null (tool_calls turn)` | `unclear` | `stopped` |
| `5bff3016` | `antigravity/gemini-3.5-flash-lite` | 29 | `Verify against current code before asserting` | `content: null (tool_calls turn)` | `unclear` | `stopped` |

## 2. Counts by Verdict & Stage
- `honored`: **2** (`claude-web`, `stage_lost: null`)
- `violated`: **2** (`claude-web`, `stage_lost: present-but-ignored`)
- `unclear`: **4** (`antigravity`, `stage_lost: null`)
