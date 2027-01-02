#!/usr/bin/env bash
# Consolidated orchestrator: writes both queue prompts, sends them one at a time
# through Agent Bridge, waits, reviews each result, and logs everything to one file.
#
# Usage:
#   bash tools/run_tasks.sh              # full run
#   bash tools/run_tasks.sh --write-only # only write the queue files, send nothing
#
# Log: .agent-state/logs/run-<YYYYMMDD-HHMM>.log (also linked as latest.log)

set -uo pipefail

ROOT="/Users/raheem/work/tools/rashizun-omni/rashiza-omni"
cd "$ROOT" || { echo "cannot cd to $ROOT"; exit 1; }

WRITE_ONLY=0
[ "${1:-}" = "--write-only" ] && WRITE_ONLY=1

DAY=$(date +%Y%m%d)
TS=$(date +%H%M)
RUN_ID="${DAY}-${TS}"
QUEUE=".agent-state/queue"
LOG_DIR=".agent-state/logs"
LOG="$LOG_DIR/run-$RUN_ID.log"
MAX_WAIT_SECONDS=3600   # per task
WAIT_CHUNK=240          # seconds per bridge "wait" call

mkdir -p "$QUEUE" "$LOG_DIR"
ln -sf "run-$RUN_ID.log" "$LOG_DIR/latest.log"
exec > >(tee -a "$LOG") 2>&1

log()  { printf '[%s] %s\n' "$(date '+%F %T')" "$*"; }
hr()   { printf '%s\n' "------------------------------------------------------------"; }
die()  { log "FATAL: $*"; report; exit 1; }

ID1="${RUN_ID}-01-combo-repro-test-fail"
ID2="${RUN_ID}-02-image-dedupe-cleanup"

# Result tracking for the final report
R1_STATUS="NOT RUN"; R1_EVID="NOT VERIFIED"
R2_STATUS="NOT RUN"; R2_EVID="NOT VERIFIED"

report() {
  hr
  log "FINAL REPORT"
  printf '| Intention | Task id | Status | Evidence |\n'
  printf '|---|---|---|---|\n'
  printf '| I1: H2 repro: combo pre-call keeps image blocks, per-target step preserves binary image for claude-web and describes for non-vision target | %s | %s | %s |\n' "$ID1" "$R1_STATUS" "$R1_EVID"
  printf '| I2: extractClaudeWebBinaryImages is called twice per turn in prepareCompletionTurn | %s | %s | %s |\n' "$ID2" "$R2_STATUS" "$R2_EVID"
  if [ "$R1_STATUS" = "PASSED" ] && [ "$R2_STATUS" = "PASSED" ]; then
    echo "ALL_INTENTIONS_COMPLETE=true"
  else
    echo "INCOMPLETE=true"
  fi
  log "Log file: $ROOT/$LOG"
}

# ---------------------------------------------------------------- preflight
preflight() {
  hr; log "PREFLIGHT (run $RUN_ID)"
  for bin in python3 node git; do
    command -v "$bin" >/dev/null 2>&1 || die "$bin not found in PATH"
    log "$bin -> $(command -v "$bin")"
  done
  for f in tools/agent_bridge.py CLAUDE.md docs/guide-rules.md docs/agent-rules.md \
           prompt-generator/task-types.md AGENT_LESSONS.md; do
    [ -f "$f" ] && log "found $f" || log "WARNING: missing $f"
  done
  if [ -f .agent-state/ledger.md ]; then
    log "ledger.md (last 20 lines, check for duplicate open goals):"
    tail -n 20 .agent-state/ledger.md
  else
    log "WARNING: .agent-state/ledger.md missing; duplicate check skipped"
  fi
  log "git HEAD: $(git --no-pager log --oneline -1)"
  log "git status (excluding agent dirs):"
  git status --short -- . ':!.agent-state' ':!.agent-inbox'
}

# ------------------------------------------------------------ prompt writing
write_task1() {
  local f="$QUEUE/$ID1.prompt.md" body
  body=$(cat <<'EOF'
<!-- id: __ID__ -->
Act as a senior TypeScript engineer.
Type: bugfix (follow the bugfix template in prompt-generator/task-types.md).

## Objective
Fix the failing H2 repro test in tests/unit/repro-claude-web-image-live-rca.test.ts so it passes with real assertions, exercising the real combo pre-call path rather than injected resolver inputs.

## Intentions (verbatim)
I1: The H2 repro: combo pre-call keeps image blocks, then per-target step preserves binary image for claude-web and describes for non-vision target.

## Confirmed state
- node --import tsx/esm --test tests/unit/repro-claude-web-image-live-rca.test.ts gives tests 3, pass 2, fail 1 (the H2 repro fails).
- The test injects resolveComboVisionDecision="skip" and checkModelHasComboMapping=true. The original repro used "not-combo" and false, so the real resolver path was never exercised.
- Call site to match: src/sse/handlers/chat.ts lines 1048-1087.

## Files
tests/unit/repro-claude-web-image-live-rca.test.ts, open-sse/services/combo.ts, src/lib/guardrails/visionBridge.ts

## Constraints
No fallbacks, no mocks of the code under test, no hardcoded model names, no build or restart steps.

## Steps
1. Run the repro test and read the assertion output.
2. Change the H2 test to use no injected resolver deps, using a combo-shaped model such as smart-orchestrate, the way chat.ts calls it.
3. Assert preCall keeps image blocks for the combo.
4. Assert the claude-web target keeps the binary image via processComboTarget.
5. Assert the non-vision target receives a text description and no image block.
6. Mutation proof: revert only product-code changes, confirm the test fails, restore, confirm it passes.
7. Run the repro, dedupe, claude-web and visionBridge tests and report counts.
8. Only the 2 known failures in claude-web-tool-use-idle-finish-14711.test.ts may remain.

## Acceptance criteria
- H2 repro passes.
- Mutation proof shows failure without the product-code change.
- tests/unit/claude-web*.test.ts shows only the 2 known failures.
- visionBridge tests pass.
- git status clean after commit.

Run the tests and commit when done (hash in the done summary).
Read CLAUDE.md, AGENT_LESSONS.md and docs/agent-rules.md, and follow your type in prompt-generator/task-types.md.
EOF
)
  printf '%s\n' "${body//__ID__/$ID1}" > "$f"
  log "wrote $f"
}

write_task2() {
  local f="$QUEUE/$ID2.prompt.md" body
  body=$(cat <<'EOF'
<!-- id: __ID__ -->
Act as a senior TypeScript engineer.
Type: bugfix (follow the bugfix template in prompt-generator/task-types.md).

## Objective
In open-sse/executors/claude-web/session.ts prepareCompletionTurn, extractClaudeWebBinaryImages is called twice per turn (for binaryImages and for uploadedImageHashes). Compute it once and derive both from that single result.

## Intentions (verbatim)
I2: extractClaudeWebBinaryImages is called twice per turn in prepareCompletionTurn

## Files
open-sse/executors/claude-web/session.ts, open-sse/executors/claude-web/attachments.ts, tests/unit/claude-web-image-dedupe.test.ts, tests/unit/claude-web-trailing-system-image.test.ts

## Constraints
No fallbacks, no mocks, no hardcoded values, no build or restart steps. Do not change the image set or the dedupe behavior.

## Steps
1. Refactor prepareCompletionTurn to call extractClaudeWebBinaryImages once.
2. Derive binaryImages and uploadedImageHashes from that single result.
3. Add a test: two identical images in one turn give binaryImages length 1 and uploadedImageHashes length 1.
4. Mutation proof: revert session.ts, confirm the tests fail, restore, confirm they pass.
5. Run the dedupe tests, claude-web-trailing-system-image.test.ts and the full claude-web suite.

## Acceptance criteria
- Dedupe tests pass (3-turn upload once, new conversation re-uploads, earlier-turn extracted, tool_result extracted).
- The trailing-system-image test (b) asserts the earlier-turn image is extracted once and not re-uploaded.
- Mutation proof shows failure without the change.
- tests/unit/claude-web*.test.ts shows only the 2 known failures.
- git status clean after commit.

Run the tests and commit when done (hash in the done summary).
Read CLAUDE.md, AGENT_LESSONS.md and docs/agent-rules.md, and follow your type in prompt-generator/task-types.md.
EOF
)
  printf '%s\n' "${body//__ID__/$ID2}" > "$f"
  log "wrote $f"
}

# ------------------------------------------------------------- send and wait
send_and_wait() {  # $1=id ; returns 0 when done.json status == done
  local id="$1"
  local out rc
  local elapsed=0
  local donefile=".agent-inbox/done/$id.json"
  hr; log "SEND $id"
  python3 tools/agent_bridge.py send "$QUEUE/$id.prompt.md" || { log "send failed for $id"; return 1; }

  while [ "$elapsed" -lt "$MAX_WAIT_SECONDS" ]; do
    out=$(python3 tools/agent_bridge.py wait "$id" --timeout "$WAIT_CHUNK" 2>&1); rc=$?
    if [ "$rc" -eq 0 ]; then
      log "WAIT result for $id:"; printf '%s\n' "$out"
      if printf '%s\n' "$out" | head -n1 | grep -q '/question/'; then
        log "Agent asked a question (see above); needs a decision. Stopping."
        return 2
      fi
      break
    elif [ "$rc" -eq 3 ]; then
      elapsed=$((elapsed + WAIT_CHUNK))
      log "still waiting for $id (${elapsed}s): $out"
    else
      log "wait error rc=$rc: $out"; return 1
    fi
  done
  [ -f "$donefile" ] || { log "no $donefile after ${elapsed}s"; return 1; }

  local status
  status=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status",""))' "$donefile")
  log "done.json status=$status"
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("summary:", d.get("summary","")); print("commits:", d.get("commits",[]))' "$donefile"
  [ "$status" = "done" ]
}

# ------------------------------------------------------------------- testing
run_tests() {  # $1=label, rest=test files/globs ; writes counts to log; returns node exit code
  local label="$1"; shift
  local outfile="$LOG_DIR/$RUN_ID-$label.txt" rc
  log "TEST [$label]: node --import tsx/esm --test $*"
  node --import tsx/esm --test "$@" > "$outfile" 2>&1; rc=$?
  grep -E '^ℹ (tests|pass|fail)|^✖' "$outfile" | sed 's/^/    /'
  log "TEST [$label] exit=$rc (full output: $outfile)"
  return $rc
}

fail_count() {  # $1=label
  grep -E '^ℹ fail ' "$LOG_DIR/$RUN_ID-$1.txt" | awk '{print $3}' | tail -n1
}

clean_tree() {
  local dirty
  dirty=$(git status --short -- . ':!.agent-state' ':!.agent-inbox')
  [ -z "$dirty" ] && { log "git status clean"; return 0; }
  log "git status NOT clean:"; printf '%s\n' "$dirty"; return 1
}

review_task1() {
  hr; log "REVIEW $ID1"
  git --no-pager log --oneline -5
  local ok=0
  run_tests t1-repro tests/unit/repro-claude-web-image-live-rca.test.ts || ok=1
  run_tests t1-dedupe tests/unit/claude-web-image-dedupe.test.ts || ok=1
  run_tests t1-claude-web tests/unit/claude-web*.test.ts   # 2 known failures allowed
  local f; f=$(fail_count t1-claude-web); log "claude-web fail count: ${f:-unknown} (allowed: 2)"
  [ "${f:-99}" -le 2 ] || ok=1
  local vb; vb=$(grep -rl visionBridge tests | grep -E '\.test\.ts$' || true)
  if [ -n "$vb" ]; then run_tests t1-visionbridge $vb || ok=1; else log "no visionBridge tests found"; ok=1; fi
  clean_tree || ok=1
  log "NOT VERIFIED by script: mutation proof (check agent summary and diff manually)"
  R1_EVID="repro/dedupe/visionBridge exit codes + claude-web fail=${f:-?} in $LOG; mutation proof NOT VERIFIED"
  return $ok
}

review_task2() {
  hr; log "REVIEW $ID2"
  git --no-pager log --oneline -5
  local ok=0
  run_tests t2-dedupe tests/unit/claude-web-image-dedupe.test.ts || ok=1
  run_tests t2-trailing tests/unit/claude-web-trailing-system-image.test.ts || ok=1
  run_tests t2-claude-web tests/unit/claude-web*.test.ts
  local f; f=$(fail_count t2-claude-web); log "claude-web fail count: ${f:-unknown} (allowed: 2)"
  [ "${f:-99}" -le 2 ] || ok=1
  local calls
  calls=$(grep -c 'extractClaudeWebBinaryImages(' open-sse/executors/claude-web/session.ts || true)
  log "extractClaudeWebBinaryImages( occurrences in session.ts: $calls (expect 1 call site)"
  clean_tree || ok=1
  log "NOT VERIFIED by script: mutation proof (check agent summary and diff manually)"
  R2_EVID="dedupe/trailing exit codes + claude-web fail=${f:-?} + call-site count=$calls in $LOG; mutation proof NOT VERIFIED"
  return $ok
}

# ---------------------------------------------------------------------- main
preflight
hr; log "WRITING QUEUE FILES"
write_task1
write_task2
if [ "$WRITE_ONLY" -eq 1 ]; then log "--write-only: stopping before send"; exit 0; fi

# Task 1
if send_and_wait "$ID1" && review_task1; then
  R1_STATUS="PASSED"
else
  R1_STATUS="FAILED/BLOCKED (see log)"
  log "Task 1 did not pass review. Fix the queued prompt and re-send with: python3 tools/agent_bridge.py send --fix $QUEUE/$ID1.prompt.md"
fi

# Task 2 is independent (different file), so run it even if task 1 failed
if send_and_wait "$ID2" && review_task2; then
  R2_STATUS="PASSED"
else
  R2_STATUS="FAILED/BLOCKED (see log)"
  log "Task 2 did not pass review. Fix the queued prompt and re-send with: python3 tools/agent_bridge.py send --fix $QUEUE/$ID2.prompt.md"
fi

report
[ "$R1_STATUS" = "PASSED" ] && [ "$R2_STATUS" = "PASSED" ]
