#!/usr/bin/env python3
"""Build the smallest scheduling context needed by the time-generation model."""

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def read_json(root, name, fallback):
    try:
        return json.loads((root / name).read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return fallback


def parse_time(value):
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def task_id(task):
    return task.get("task_id") or task.get("id")


def current_week_id(now, timezone_name="UTC"):
    try:
        local = now.astimezone(ZoneInfo(timezone_name)).date()
    except ZoneInfoNotFoundError:
        local = now.date()
    return local.fromordinal(local.toordinal() - local.weekday()).isoformat()


def relevant_patterns(memory, task_ids):
    patterns = memory.get("learned_patterns", memory.get("confirmed_patterns", []))
    chosen = []
    for pattern in patterns:
        evidence = json.dumps(pattern, ensure_ascii=False).lower()
        if not task_ids or any(str(item).lower() in evidence for item in task_ids):
            chosen.append(pattern)
        elif any(word in evidence for word in ("focus", "energy", "deep work", "session", "break")):
            chosen.append(pattern)
        if len(chosen) == 5:
            break
    return chosen


def main():
    if len(sys.argv) != 2:
        raise SystemExit("usage: build_planning_context.py WORKSPACE")

    root = Path(sys.argv[1]).resolve()
    identity = read_json(root, "identity.json", {})
    profile = read_json(root, "profile.json", {})
    weekly_document = read_json(root, "weekly_context.json", {})
    weekly = weekly_document.get("current", weekly_document)
    state = read_json(root, "state.json", {})
    tasks = read_json(root, "tasks.json", {"tasks": []}).get("tasks", [])
    plan = read_json(root, "plan.json", {"candidate": None, "active": None})
    execution = read_json(root, "execution.json", {})
    memory = read_json(root, "memory.json", {})

    now = datetime.now(timezone.utc)
    reported = parse_time(state.get("reported_at"))
    valid_until = parse_time(state.get("valid_until"))
    if reported and reported.tzinfo is None:
        reported = reported.replace(tzinfo=timezone.utc)
    if valid_until and valid_until.tzinfo is None:
        valid_until = valid_until.replace(tzinfo=timezone.utc)
    age_hours = round((now - reported.astimezone(timezone.utc)).total_seconds() / 3600, 2) if reported else None
    fresh = bool(
        state.get("source") == "user_self_report"
        and reported
        and age_hours is not None
        and 0 <= age_hours <= 6
        and (valid_until is None or now <= valid_until.astimezone(timezone.utc))
    )

    week_id = weekly.get("week_id") or current_week_id(now, identity.get("timezone", "UTC"))
    active_tasks = [
        task for task in tasks
        if task.get("status", "Ready").lower() not in {"completed", "deleted", "terminated", "archived"}
        and not task.get("removed_from_week")
        and task.get("week_id", week_id) == week_id
    ]
    ready = [task for task in active_tasks if task.get("status", "Ready").lower() in {"ready", "queued", "active"}]
    blocked = [task for task in active_tasks if task.get("status", "").lower() in {"blocked", "paused"}]
    identifiers = [task_id(task) for task in active_tasks if task_id(task)]

    structured = profile.get("structured_profile", {})
    static_profile = {
        "deep_work_preference": structured.get("deep_work_preference", profile.get("deep_work_preference")),
        "typical_low_energy_period": structured.get("typical_low_energy_period", profile.get("typical_low_energy_period")),
        "preferred_session_minutes": structured.get("preferred_session_minutes", profile.get("preferred_session_minutes")),
        "preferred_break_minutes": structured.get("preferred_break_minutes", profile.get("preferred_break_minutes")),
        "work_rhythm": profile.get("work_rhythm", {}),
    }

    output = {
        "week_id": week_id,
        "current_time": now.isoformat(),
        "timezone": identity.get("timezone", "UTC"),
        "static_profile": {key: value for key, value in static_profile.items() if value not in (None, {}, [])},
        "weekly_context": weekly,
        "momentary_state": state if fresh else None,
        "momentary_state_scope": "today_next_unstarted_session_only" if fresh else None,
        "state_is_fresh": fresh,
        "state_age_hours": age_hours,
        "state_requirement": None if fresh else "Ask for a current check-in before energy-sensitive scheduling.",
        "ready_tasks": ready,
        "blocked_tasks": blocked,
        "active_execution": execution.get("current_session", execution.get("current")),
        "active_plan": plan.get("active"),
        "proposed_plan": plan.get("candidate"),
        "active_plan_revision": plan.get("active_plan_revision"),
        "next_plan_revision": plan.get("next_plan_revision", 1),
        "relevant_learned_patterns": relevant_patterns(memory, identifiers),
        "hard_rules": [
            "The scheduling model proposes exact session times; the validator never moves sessions.",
            "Plan every active Ready task's remaining work or report it as unscheduled.",
            "Use 15-minute start and end boundaries.",
            "Do not overlap sessions unless the user confirmed that exact parallel pair.",
            "Preserve buffer and intentionally free time.",
        ],
    }
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    main()
