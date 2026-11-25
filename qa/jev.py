#!/usr/bin/env python3
"""Ask Jev for one decision and append the whole exchange to the run trace.

Jev drives: it picks an action and a value category from a fixed menu. It never
generates a value and never judges an outcome. The seed plus Jev's choice fully
determine the concrete value, so any step in the trace replays.

Usage: jev.py <run-dir> <step-file.json>
where step-file.json holds {step, tenant, mode, state, questions, notes?}.
"""
import json
import subprocess
import sys
import datetime
import pathlib

WEB_REPO = "/Users/eaclaya/Herd/hondukash"
COOLDOWN_ACTIONS = 3
COOLDOWN_CATEGORIES = 8


def recent(trace_path, key, window):
    """What Jev has already picked lately, so the harness can withhold it."""
    if not trace_path.exists():
        return []
    picked = []
    for line in trace_path.read_text().splitlines():
        if not line.strip():
            continue
        entry = json.loads(line)
        choice = entry.get("answers", {}).get(key, {}).get("choice")
        if choice:
            picked.append(choice)
    return picked[-window:]


def main():
    run_dir = pathlib.Path(sys.argv[1])
    step = json.loads(pathlib.Path(sys.argv[2]).read_text())
    trace = run_dir / "trace.jsonl"

    withheld = {
        "action": recent(trace, "action", COOLDOWN_ACTIONS),
        "category": recent(trace, "category", COOLDOWN_CATEGORIES),
    }
    for key, used in withheld.items():
        question = step["questions"].get(key)
        if not question:
            continue
        kept = {k: v for k, v in question["criteria"].items() if k not in used}
        if len(kept) >= 2:
            question["criteria"] = kept
    step["state"]["recently_used"] = withheld

    payload = run_dir / f".jev-in-{step['step']}.json"
    payload.write_text(json.dumps({"state": step["state"], "questions": step["questions"]},
                                  ensure_ascii=False, indent=2))

    result = subprocess.run(
        ["php", "artisan", "fuzz:jev-step", str(payload)],
        cwd=WEB_REPO, capture_output=True, text=True, timeout=120)

    if result.returncode != 0:
        print("JEV FAILED:", result.stdout.strip(), result.stderr.strip(), file=sys.stderr)
        sys.exit(1)

    answers = json.loads(result.stdout.strip().splitlines()[-1])

    entry = {
        "ts": datetime.datetime.now().isoformat(timespec="seconds"),
        "step": step["step"],
        "tenant": step["tenant"],
        "mode": step["mode"],
        "state": step["state"],
        "offered": {k: sorted(v["criteria"]) for k, v in step["questions"].items()},
        "answers": answers,
        "notes": step.get("notes"),
    }
    with trace.open("a") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False) + "\n")

    for key, answer in answers.items():
        print(f"{key}: {answer['choice']}  (confidence {answer['confidence']:.2f})")


if __name__ == "__main__":
    main()
