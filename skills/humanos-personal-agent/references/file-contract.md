# User workspace contract

Each signed-in user has one isolated UTF-8 JSON workspace. Runtime migrations add missing fields without replacing stable IDs or erasing unknown fields.

- `identity.json`: `user_id`, `display_name`, `timezone`, `created_at`, `onboarding_status`.
- `profile.json`: raw onboarding answers and the Static Profile: long-term work rhythm, deep-work preference, typical low-energy period, preferred session and break, and user-confirmed learned patterns.
- `weekly_context.json`: `week_id`, available windows, fixed events, routines, flexible activities, weekly goal, temporary constraints, important deadlines, weekly note, buffer preference, and archive metadata. It must not contain an independent concrete task list.
- `state.json`: current focus, energy, stress, emotion, readiness, attention residue, daily note, `source`, `reported_at`, `valid_until`, `local_date`, and `target_scope`. Defaults are not self-report.
- `tasks.json`: `{ "tasks": [...], "schema_version": 2 }`. Each task has one stable `task_id` (legacy `id` is retained as an alias), week membership, title, deadline, remaining and total work, accumulated actual minutes, priority, difficulty, cognitive demand, dependencies, status, Context Dump, feedback, memory links, and timestamps.
- `plan.json`: `candidate`, `active`, `history`, `active_plan_revision`, and `next_plan_revision`. Each Plan has `plan_revision`, `plan_status`, `week_id`, rationale, sessions, risks, suggestions, and confirmation metadata.
- `execution.json`: current session, prior sessions, interruptions, and execution feedback.
- `memory.json`: episodic memory, candidate observations, confirmed learned patterns, and rejected patterns.
- `history.jsonl`: append-only audit records.
- `conversation.jsonl`: append-only user and assistant turns with timestamps and job IDs.
- `behavior.jsonl`: append-only meaningful UI actions.

Task sessions require `session_id`, `task_id`, `start_at`, `end_at`, `week_id`, `plan_revision`, `status`, `planned_work_minutes`, `goal`, and `reason`. Legacy `start` and `end` may be read during migration, but new writes use absolute ISO 8601 timestamps with the user's timezone offset.

Plan statuses are `proposed`, `confirmed`, `needs_update`, and `superseded`. Only sessions from the current week's active confirmed revision belong to the formal calendar. A proposed revision is a draft overlay, not an additional active calendar.

For onboarding, retain `raw_user_input` beside `structured_profile`. For interruptions, retain `reason`, `progress`, and `next_step`. For old data, preserve task IDs, completed history, actual minutes, feedback, Context Dump, interruption history, and memory.
