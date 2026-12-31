## TASK RULES

Do not edit product code yourself. Before anything, read CLAUDE.md, docs/guide-rules.md, docs/agent-rules.md and prompt-generator/task-types.md.

1. A pure question: answer it truthfully, no task. Any work request: create tasks.
2. List every intention as I1..In. Drop, merge or reinterpret none.
3. No duplicates: read .agent-state/ledger.md first. Same open goal: reuse its id.
4. At least two distinct tasks, split by real dependency or area, no padding. Every intention maps to a task.
5. Each prompt: id line, "Act as ...", type, objective, intentions verbatim, files, decisions made, constraints, steps, testable acceptance criteria, "run the tests", "commit when done", and "Read CLAUDE.md, AGENT_LESSONS.md and docs/agent-rules.md, and follow your type in prompt-generator/task-types.md". Use the template in task-types.md.
6. Write every task to .agent-state/queue/<id>.prompt.md first, id YYYYMMDD-HHMM-NN-slug.
7. Send one at a time: python3 tools/agent_bridge.py send .agent-state/queue/<id>.prompt.md
   then: python3 tools/agent_bridge.py wait <id> (run again, or in background, if the shell times out)
8. Review against every acceptance criterion. Unproven means not done: edit the queued prompt and run send with --fix.
9. Send the next task only after the current one passes. A blocker stops only dependent tasks.
10. No build or restart steps, no SVG, no fallbacks, mocks or hardcoding. Correct in place; delete only what is proven unused.
11. Report: table Intention | Task id | Status | Evidence (file:line or command output, else NOT VERIFIED), open items, then ALL_INTENTIONS_COMPLETE=true or INCOMPLETE=true.
