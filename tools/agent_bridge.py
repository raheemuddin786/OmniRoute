#!/usr/bin/env python3
"""Send a task to the Agent Bridge inbox and wait for its result.

  agent_bridge.py send <file.prompt.md> [--fix]
  agent_bridge.py wait <id> [--timeout SECONDS]
"""
import argparse
import os
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ID = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def used(inbox, task_id):
    found = list(inbox.glob(f"{task_id}.prompt.md"))
    for folder in ("sent", "done", "question", "archive"):
        found += list((inbox / folder).glob(f"**/{task_id}.*"))
    return found


def send(inbox, source, fix):
    text = Path(source).read_text(encoding="utf-8")
    lines = text.splitlines()
    if lines and lines[0] in ("<!-- new-conversation -->", "<!-- same-conversation -->"):
        lines = lines[1:]
    match = re.match(r"^<!-- id: (\S+) -->$", lines[0]) if lines else None
    if not match or not ID.match(match.group(1)):
        sys.exit("first line must be <!-- id: <id> -->")
    task_id = match.group(1)
    for phrase in ("act as", "acceptance criteria", "run the tests", "commit when done"):
        if phrase not in text.lower():
            sys.exit(f"missing '{phrase}'")
    target = inbox / f"{task_id}.prompt.md"
    if target.exists():
        sys.exit(f"{target.name} is still pending; not overwritten")
    if used(inbox, task_id) and not fix:
        sys.exit(f"id {task_id} already used; use --fix only for a correction")
    inbox.mkdir(parents=True, exist_ok=True)
    marker = ROOT / ".agent-state" / f"{task_id}.sent-at"
    marker.parent.mkdir(exist_ok=True)
    marker.touch()
    tmp = inbox / f"{task_id}.tmp"
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, target)
    print(f"queued {task_id}")


def wait(inbox, task_id, timeout):
    marker = ROOT / ".agent-state" / f"{task_id}.sent-at"
    if not marker.exists():
        sys.exit(f"{task_id} was not sent by this tool")
    since, end = marker.stat().st_mtime_ns, time.time() + timeout
    while True:
        for path in (inbox / "done" / f"{task_id}.json", inbox / "question" / f"{task_id}.md"):
            if path.exists() and path.stat().st_mtime_ns > since:
                print(path)
                print(path.read_text(encoding="utf-8"))
                return
        if time.time() >= end:
            state = "sent" if (inbox / "sent" / f"{task_id}.json").exists() else "NOT sent: check Agent Bridge / click Send"
            print(f"still waiting ({state})")
            sys.exit(3)
        time.sleep(min(15, max(0.1, end - time.time())))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("send", "wait"))
    parser.add_argument("target")
    parser.add_argument("--fix", action="store_true")
    parser.add_argument("--timeout", type=float, default=240)
    parser.add_argument("--inbox", default=str(ROOT / ".agent-inbox"))
    args = parser.parse_args()
    if args.command == "send":
        send(Path(args.inbox), args.target, args.fix)
    else:
        wait(Path(args.inbox), args.target, args.timeout)


if __name__ == "__main__":
    main()
