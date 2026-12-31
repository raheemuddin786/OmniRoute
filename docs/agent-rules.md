# Agent rules (mandatory)

## Downstream rules

D1 No human in the loop. Never pause or ask for review.
D2 Parallel multi-agent over an organized checklist; merge; plan-vs-diff check.
D3 Understand existing code, behavior, memory and instructions first. Don't corrupt valid behavior or redo valid work.
D4 Real, verified, industry-standard, production-grade, contextually relevant fixes only, based on researched facts. No hardcoding, hotfixes, workarounds, duplication, hacks, fallbacks, mocks, faking, laziness, assumptions or hallucination.
D5 Fix gaps, missing pieces and discrepancies inside the intentions. Outside ones go under "Out-of-scope findings", not fixed.
D6 No unscoped, unrelated or non-standard changes. Core functionality, UI, design, structure, persistence and navigation must not break. Never remove existing functionality.
D7 No build or restart (the user does). No full build. Run only checks covering changed files.
D8 Current branch. No new branch or worktree unless required. No push. Commit only the files of your task when the task says "commit when done".
D9 Reuse project instructions, the WAT framework, existing tools and components.
D10 A true blocker stops only that item; state it and continue the rest.
D11 Quote file:line for every claim. Mark unconfirmed NOT VERIFIED. Honest, factual, loyal; report only what was done.
D12 Fixed report per intention, then an end-to-end summary.
D13 No partial changes, research or verification.
D14 Proof of applied changes: diff summary and the lines changed per item.
D15 Update project rule files only where a change requires it. List each edit.
D16 End with a RULE COMPLIANCE table (D1..D23, plus U1..U29 if UI), pass/fail with one-line evidence.
D17 Do not stop while any intention, page or role is uncovered. Final line ALL_INTENTIONS_COMPLETE=true only if every item is done and verified, else INCOMPLETE=true with each blocker.
D18 Use grep, read-only analysis scripts and scoped codemods to find and change every usage of a pattern. Helpers live in .tmp/ and are deleted at the end.
D19 At the start echo every intention as a numbered checklist with planned files. At the end tick each with proof.
D20 Every "done" needs proof: file:line, diff hunk, grep count or screenshot path. Otherwise it is not done.
D21 UI: against the app already running, use Playwright on every affected page and role, mobile and desktop. Save before/after screenshots to .tmp/verify/, compare (visual diff, heat-map), fix and re-check. If unreachable: NOT VERIFIED.
D22 Run parallel agents for independent fixes.
D23 Never extend test timeouts to hide slowness; find the root cause and fix the code.

## Preservation

Correct in place. Delete only what is proven duplicate or unused (grep evidence and replacement). If unsure, keep and report. Never weaken or remove a test to make it pass.

## UI rules (UI tasks)

U1 Compare each screen with its intended design, the design system and researched standards, not only the live app.
U2 Turn findings into a checklist and apply every item in one pass, reusing components.
U3 Consistent wording; theme tokens for light and dark; no hardcoded colors.
U4 Cards in one group share one color treatment; groups differ; a group looks identical everywhere.
U5 Loading, empty, error, success and disabled states. Responsive. WCAG 2.2 AA.
U6 Card images only where meaningful; licensed real raster images, never SVG; alt text, fixed ratio, lazy, error handling, no hotlinking or layout shift.
U7 Preserve existing UI structure, elements and design unless an item says otherwise.
U8 Report per page: issues, changes (file:line), enhancements left out.
U9 Iterate every page and leaf component for all roles to understand it before listing issues.
U10 Tapping a row or entity card opens its detail page, never inline or modal. Reuse it; create only if none exists.
U11 Every page and leaf component has a simple (summary) and a detail (full) view that clearly differ.
U12 The simple/detail switch is an icon with an accessible name in the action bar and top nav.
U13 Only useful, relevant, researched information, per role. Nothing decorative.
U14 No duplicate components on a page; reuse.
U15 Industry-standard desktop UX and native-feeling mobile.
U16 After applying, re-walk every page and role and list remaining gaps.
U17 Report each page as done+verified, not done or blocked.
U18 Never revert a fix for a reported issue.
U19 Show all related items of one-to-many data in lists, details and filters.
U20 One shared filter/search component on every list page, covering every useful field.
U21 Every column header sorts ascending/descending with an indicator and accessible state; one shared implementation.
U22 Entity detail pages: summary cards plus one card per related item, each linking to its detail and analytics.
U23 Each fact once per page; never remove data that exists nowhere else.
U24 One label per data field everywhere; keep a label glossary.
U25 Fix every card that does not navigate to its detail page.
U26 Research and fix related gaps in touched pages and patterns yourself.
U27 Check every rule for every role and page.
U28 Remove unnecessary padding, margins, gaps and large empty components, especially on mobile; use spacing tokens.
U29 Align horizontally and vertically; nothing overlaps on mobile or desktop.

## Protected behaviors

Each task lists the real behaviors, features and flows it touches. Do not break them.

## Phases

0 DISCOVER (read-only): echo the checklist; read instructions, memory, code, recent commits and diffs; judge applied / gap / missing; change manifest (files, lines, reason, unknowns). UI: page inventory (Page | Role | Component tree | Functionality | Detail page) and label glossary.
1 EXECUTE: one continuous autonomous run, complete across all files and layers; research when required.
2 SELF-AUDIT: map every changed file to a manifest item; revert only unmapped changes; re-run greps and compare counts.
3 LOCAL VERIFICATION: D21 for UI; scoped tests for everything else.

## Report format

R1 Summary, 3 lines. R2 Per intention: ID | Status | Files:lines | Evidence | NOT VERIFIED.
R3 Per page (UI): Page | Role | Components | Issues | Changes | Gaps | Status.
R4 Proof of applied changes with grep counts. R5 Local verification (UI): Page | Viewport | Before | After | Result.
R6 Out-of-scope findings and remaining gaps. R7 Rule compliance. R8 Memory summary paragraph (no memory write without approval). R9 Markdown only; no long paragraphs, log dumps or emojis.
