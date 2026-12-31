#!/usr/bin/env python3
"""UserPromptSubmit hook: inject base-prompt.md and task-rules.md.

Passed through untouched: empty prompts, slash commands, prompts starting with
"direct:" and prompts that are Agent Bridge tasks (they start with "<!--").
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIMIT = 10000  # Claude Code additionalContext cap


def block(message):
    print(f"prompt-generator: {message}", file=sys.stderr)
    sys.exit(2)


def main():
    try:
        prompt = (json.load(sys.stdin).get("prompt") or "").lstrip()
    except ValueError as exc:
        block(f"invalid hook input: {exc}")
    if not prompt or prompt.startswith(("/", "<!--")) or prompt.lower().startswith("direct:"):
        return
    parts = []
    for name in ("base-prompt.md", "task-rules.md"):
        path = ROOT / "prompt-generator" / name
        text = path.read_text(encoding="utf-8") if path.is_file() else ""
        if not text.strip():
            block(f"prompt-generator/{name} is missing or empty")
        parts.append(text)
    context = "\n\n".join(parts)
    if len(context) > LIMIT:
        block(f"context is {len(context)} chars, over {LIMIT}")
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": context}}))
    with open(ROOT / "prompt-generator" / "hook.log", "a", encoding="utf-8") as log:
        log.write("injected\n")


if __name__ == "__main__":
    main()
