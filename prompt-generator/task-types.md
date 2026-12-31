# Task template (every task prompt)

<!-- id: ID -->

Act as <role>.

## Task (type: debug-fix | rca | research | implement | review | answer)

## Context (audience and level, what exists now, decisions made)

## Intentions (verbatim, numbered)

## Files or areas involved

## Error or logs

## Constraints (docs/agent-rules.md, preservation, protected behaviors, out of scope)

## Steps (phases 0-3; first make an ordered checklist and skip nothing)

## Expected result

## How to verify (acceptance criteria; run the tests; commit when done)

## Report (docs/agent-rules.md report format)

# Types

## debug-fix

Reproduce, trace the root cause with file:line, fix it, grep for the same pattern, show before/after proof. No timeout increases, fallbacks or blind reverts.

## rca

Collect evidence, test each hypothesis, state the proven cause or NOT VERIFIED. No code change unless asked.

## research

Read local code and rules, then official docs and known issues with links. One decision, reasons, rejected options. No code change unless asked.

## implement

Map callers, shared components and data flow; write a change manifest; reuse; apply across all layers.

## review

Check the file system, not the summary: applied, partial, missing or wrong per requirement with file:line. Reject hardcoded, hallucinated, hotfix, unscoped or non-standard changes. Fix instead of reverting. Review the changes a second time.

## answer

Answer truthfully and ethically, separating verified facts from NOT VERIFIED. No task files.
