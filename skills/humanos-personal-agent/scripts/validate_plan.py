#!/usr/bin/env python3
"""Validate a HumanOS proposal without moving, shortening, or inventing work."""

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ACTIVE_READY = {"ready", "Ready"}
BLOCKED = {"blocked", "Blocked", "paused", "Paused", "completed", "Completed", "archived", "Archived"}


def read_json(root, name, fallback):
    try:
        return json.loads((root / name).read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return fallback


def parse(value):
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def violation(items, code, message, **details):
    items.append({"code": code, "message": message, **details})


def task_id(task):
    return str(task.get("task_id") or task.get("id") or "")


def remaining_minutes(task):
    value = task.get("remaining_duration_minutes")
    if value is None:
        value = task.get("estimated_minutes", task.get("total_work_minutes", 0))
    try:
        return max(0, round(float(value)))
    except (TypeError, ValueError):
        return 0


def session_times(session):
    return parse(session.get("start_at") or session.get("start")), parse(session.get("end_at") or session.get("end"))


def task_deadline(task, reference):
    value = task.get("deadline")
    if not value:
        return None
    if "T" in str(value):
        return parse(value)
    time_text = task.get("deadline_time") or "23:59"
    offset = reference.strftime("%z")
    offset = f"{offset[:3]}:{offset[3:]}" if offset else "+00:00"
    return parse(f"{value}T{time_text}:00{offset}")


def absolute_window(item, reference):
    start, end = parse(item.get("start_at") or item.get("start")), parse(item.get("end_at") or item.get("end"))
    if start and end:
        return start, end
    date_key = item.get("date") or reference.date().isoformat()
    start_text, end_text = item.get("start_time"), item.get("end_time")
    if not start_text or not end_text:
        return None, None
    offset = reference.strftime("%z")
    offset = f"{offset[:3]}:{offset[3:]}" if offset else "+00:00"
    return parse(f"{date_key}T{start_text}:00{offset}"), parse(f"{date_key}T{end_text}:00{offset}")


def overlap_minutes(a_start, a_end, b_start, b_end):
    return max(0, int((min(a_end, b_end) - max(a_start, b_start)).total_seconds() / 60))


def union_minutes(intervals):
    merged = []
    for start, end in sorted(intervals, key=lambda item: item[0]):
        if not merged or start > merged[-1][1]:
            merged.append([start, end])
        else:
            merged[-1][1] = max(merged[-1][1], end)
    return sum(int((end - start).total_seconds() / 60) for start, end in merged)


def confirmed_pairs(context):
    pairs = {}
    for item in context.get("confirmed_parallel_pairs", []):
        ids = item.get("task_ids", []) if isinstance(item, dict) else item
        if isinstance(ids, list) and len(ids) == 2:
            key = frozenset(map(str, ids))
            pairs[key] = int(item.get("max_overlap_minutes", 24 * 60)) if isinstance(item, dict) else 24 * 60
    return pairs


def requires_language(task):
    values = " ".join(str(task.get(key, "")) for key in ("resource_modality", "cognitive_modality", "title", "notes")).lower()
    markers = ("language", "reading", "writing", "lecture", "podcast", "listening", "audio comprehension", "语言", "阅读", "写作", "听力", "讲座")
    return bool(task.get("requires_language_comprehension")) or any(marker in values for marker in markers)


def validate(root, use_active=False):
    plan_doc = read_json(root, "plan.json", {})
    task_doc = read_json(root, "tasks.json", {"tasks": []})
    context = (read_json(root, "weekly_context.json", {"current": {}}).get("current") or {})
    tasks = task_doc.get("tasks", [])
    task_by_id = {task_id(task): task for task in tasks if task_id(task)}
    plan = plan_doc.get("active") if use_active else plan_doc.get("candidate") or plan_doc.get("active")
    violations, warnings = [], []
    if not plan:
        return {"valid": True, "violations": [], "errors": [], "warnings": ["No plan to validate"]}

    revision = int(plan.get("plan_revision", plan.get("version", 0)) or 0)
    week_id = str(plan.get("week_id") or context.get("week_id") or "")
    if not revision:
        violation(violations, "MISSING_PLAN_REVISION", "Plan revision is required.")
    if not week_id:
        violation(violations, "MISSING_WEEK_ID", "Plan week_id is required.")

    parsed, totals, seen_sessions = [], {}, set()
    now = datetime.now(timezone.utc)
    windows = context.get("weekly_available_windows", [])
    fixed_events = context.get("fixed_events", [])
    pairs = confirmed_pairs(context)

    for index, session in enumerate(plan.get("sessions", [])):
        sid = str(session.get("session_id") or "")
        tid = str(session.get("task_id") or "")
        start, end = session_times(session)
        label = f"Session {index + 1}"
        if not sid:
            violation(violations, "MISSING_SESSION_ID", f"{label} has no session_id.", index=index)
        elif sid in seen_sessions:
            violation(violations, "DUPLICATE_SESSION_ID", f"Session ID {sid} is duplicated.", session_id=sid)
        seen_sessions.add(sid)
        if not start or not end or end <= start:
            violation(violations, "INVALID_TIME_RANGE", f"{label} has invalid start/end.", session_id=sid)
            continue
        if start.minute % 15 or end.minute % 15 or start.second or end.second:
            violation(violations, "OFF_15_MINUTE_GRID", f"{label} must use the 15-minute grid.", session_id=sid)
        if str(session.get("week_id") or "") != week_id:
            violation(violations, "SESSION_WEEK_MISMATCH", f"{label} does not belong to plan week {week_id}.", session_id=sid)
        absolute_week = start.date().fromordinal(start.date().toordinal() - start.weekday()).isoformat()
        if absolute_week != week_id:
            violation(violations, "ABSOLUTE_WEEK_MISMATCH", f"{label}'s absolute date is outside plan week {week_id}.", session_id=sid)
        if int(session.get("plan_revision", 0) or 0) != revision:
            violation(violations, "SESSION_REVISION_MISMATCH", f"{label} has the wrong plan revision.", session_id=sid)
        if start.astimezone(timezone.utc) < now and session.get("status") not in {"completed", "executed"}:
            violation(violations, "SESSION_IN_PAST", f"{label} starts in the past.", session_id=sid)
        task = task_by_id.get(tid)
        if not task:
            violation(violations, "UNKNOWN_TASK", f"{label} refers to an unknown task.", session_id=sid, task_id=tid)
            continue
        if task.get("removed_from_week") or task.get("status") in BLOCKED:
            violation(violations, "TASK_NOT_READY", f"Task {tid} is not Ready and cannot be scheduled.", session_id=sid, task_id=tid)
        duration = int((end - start).total_seconds() / 60)
        if session.get("planned_work_minutes") is None:
            violation(violations, "MISSING_PLANNED_WORK", f"{label} must declare planned_work_minutes.", session_id=sid)
        elif int(session.get("planned_work_minutes")) != duration:
            violation(violations, "WORK_DURATION_MISMATCH", f"{label} planned_work_minutes does not match its time range.", session_id=sid)
        totals[tid] = totals.get(tid, 0) + duration
        deadline = task_deadline(task, end)
        if deadline and end > deadline:
            violation(violations, "AFTER_DEADLINE", f"{label} ends after its task deadline.", session_id=sid, task_id=tid)
        if windows:
            contained = any((lambda window: window[0] and window[1] and window[0] <= start and end <= window[1])(absolute_window(item, start)) for item in windows)
            if not contained:
                violation(violations, "OUTSIDE_AVAILABLE_WINDOW", f"{label} is outside the user's available time.", session_id=sid)
        for event in fixed_events:
            fixed_start, fixed_end = absolute_window(event, start)
            if fixed_start and fixed_end and overlap_minutes(start, end, fixed_start, fixed_end):
                violation(violations, "FIXED_EVENT_CONFLICT", f"{label} overlaps a fixed event.", session_id=sid, fixed_event_id=event.get("event_id"))
        parsed.append((start, end, session))

    parsed.sort(key=lambda item: item[0])
    for start, end, session in parsed:
        overlapping = [(other_start, other_end, other) for other_start, other_end, other in parsed if other is not session and overlap_minutes(start, end, other_start, other_end)]
        if len(overlapping) > 1:
            violation(violations, "THREE_WAY_OVERLAP", "No time may contain three activities.", session_id=session.get("session_id"))
        for other_start, other_end, other in overlapping:
            if str(session.get("session_id")) >= str(other.get("session_id")):
                continue
            pair = frozenset([str(session.get("task_id")), str(other.get("task_id"))])
            allowed = pairs.get(pair)
            overlap = overlap_minutes(start, end, other_start, other_end)
            if allowed is None:
                violation(violations, "UNCONFIRMED_OVERLAP", "Overlapping tasks require a user-confirmed parallel pair.", session_ids=[session.get("session_id"), other.get("session_id")])
            elif overlap > allowed:
                violation(violations, "PARALLEL_LIMIT_EXCEEDED", "Parallel overlap exceeds the confirmed duration.", session_ids=[session.get("session_id"), other.get("session_id")], overlap_minutes=overlap)
            elif requires_language(task_by_id.get(str(session.get("task_id")), {})) and requires_language(task_by_id.get(str(other.get("task_id")), {})):
                violation(violations, "LANGUAGE_RESOURCE_CONFLICT", "Two language-comprehension tasks cannot run in parallel.", session_ids=[session.get("session_id"), other.get("session_id")])

    for tid, task in task_by_id.items():
        if task.get("week_id") != week_id or task.get("removed_from_week") or task.get("status") not in ACTIVE_READY:
            continue
        expected = remaining_minutes(task)
        actual = totals.get(tid, 0)
        if actual != expected:
            violation(violations, "REMAINING_WORK_MISMATCH", f"Task {tid} has {actual}/{expected} remaining minutes scheduled.", task_id=tid, planned_minutes=actual, remaining_minutes=expected)
        dependencies = [str(value) for value in task.get("dependencies", [])]
        task_starts = [start for start, _, session in parsed if str(session.get("task_id")) == tid]
        if not task_starts:
            continue
        first_start = min(task_starts)
        for dependency_id in dependencies:
            dependency = task_by_id.get(dependency_id)
            if not dependency:
                violation(violations, "UNKNOWN_DEPENDENCY", f"Task {tid} has an unknown dependency {dependency_id}.", task_id=tid, dependency_id=dependency_id)
                continue
            if dependency.get("status") in {"completed", "Completed"}:
                continue
            dependency_ends = [end for _, end, session in parsed if str(session.get("task_id")) == dependency_id]
            if not dependency_ends or max(dependency_ends) > first_start or totals.get(dependency_id, 0) < remaining_minutes(dependency):
                violation(violations, "DEPENDENCY_NOT_SATISFIED", f"Task {tid} starts before dependency {dependency_id} is complete.", task_id=tid, dependency_id=dependency_id)

    buffer = context.get("buffer_preference") or {}
    required_buffer = int(buffer.get("minutes", 0) if isinstance(buffer, dict) else 0)
    if required_buffer and windows:
        capacity = 0
        for item in windows:
            reference = parsed[0][0] if parsed else now
            start, end = absolute_window(item, reference)
            if start and end:
                capacity += int((end - start).total_seconds() / 60)
        scheduled = union_minutes([(start, end) for start, end, _ in parsed])
        if capacity - scheduled < required_buffer:
            violation(violations, "BUFFER_NOT_PRESERVED", "The plan does not preserve the requested buffer.", required_minutes=required_buffer, available_minutes=max(0, capacity - scheduled))

    return {"valid": not violations, "violations": violations, "errors": [item["message"] for item in violations], "warnings": warnings}


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: validate_plan.py WORKSPACE [--active]")
    print(json.dumps(validate(Path(sys.argv[1]).resolve(), "--active" in sys.argv[2:]), ensure_ascii=False))


if __name__ == "__main__":
    main()
