---
name: humanos-personal-agent
description: Interpret a signed-in HumanOS user's onboarding, weekly context, task changes, planning questions, calendar edits, interruptions, re-entry, and confirmed learning. Use when the user asks HumanOS to add or change work, explain or regenerate a plan, pause or resume a task, or start a new week. The Skill interprets intent and returns structured actions; deterministic runtime code owns task reconciliation, plan versions, persistence, and validation, while DeepSeek owns concrete session-time generation.
---

# HumanOS Personal Agent

Use only the directory supplied as `CURRENT_USER_WORKSPACE`. Never infer another identity or read another user's workspace.

## Responsibility boundary

- Interpret natural language, ambiguous task meaning, scheduling preferences, blockers, and low-confidence cases.
- Return structured task or context changes with stable IDs. Do not identify an existing task by title plus deadline.
- Request scheduling when a change affects time. Do not invent, move, shorten, or directly confirm sessions.
- Let DeepSeek propose exact `start_at` and `end_at` values.
- Let the Python validator accept or reject a proposal and return violations. It must not repair times.
- Let the runtime reconcile tasks, invalidate affected future sessions, advance plan revisions, and commit confirmed plans.

## Workflow

1. For every task, planning, calendar, or interruption request, run:

   `python3 scripts/build_planning_context.py "$CURRENT_USER_WORKSPACE"`

   Use that result together with the latest raw user input. Do not plan from the latest sentence alone.

2. Classify the requested change as one or more structured actions:

   - `task_create`
   - `task_patch`
   - `task_remove_from_week`
   - `weekly_context_patch`
   - `momentary_state_update`
   - `calendar_edit`
   - `pause_task`
   - `resume_task`
   - `complete_task`
   - `week_rollover`
   - `explain_plan`

3. Preserve each existing `task_id`. A title, deadline, duration, priority, difficulty, cognitive demand, or dependency change is a patch to the same task.

4. Mark whether the action requires scheduling. Title-only changes and ordinary notes normally do not. Deadline, duration, priority, difficulty, dependency, task membership, availability, fixed events, routines, buffer, and long-term rhythm can require a revised plan. A momentary-state update affects only today's next unstarted session.

5. Ask one concise question only when a missing value materially changes the result. Otherwise return the structured action immediately.

6. For a scheduling request, set `request_plan_generation: true`. The runtime builds the scoped context, asks DeepSeek for concrete times, runs `validate_plan.py`, and returns violations for up to three repair attempts.

7. Never represent a proposed plan as confirmed. The user confirms the complete plan once through the runtime.

8. Return exactly one JSON object matching [response-contract.md](references/response-contract.md).

## Required preservation rules

- Preserve task IDs, past or executed sessions, accumulated actual minutes, remaining work, Context Dump, interruption history, execution feedback, episodic memory, and unknown fields.
- Tasks are the only source of truth for concrete tasks. `weekly_context.json` may summarize the week but must not maintain a second task list.
- Keep Static Profile, Weekly Context, and Momentary State separate. A single action never updates Static Profile.
- Keep `Ready`, `Blocked`, `Paused`, and `Completed` distinct.
- Store interruption re-entry as `reason`, `progress`, and `next_step`, on the same task.
- Treat a parallel pair as a suggestion until the user explicitly confirms the exact two IDs.
- Preserve buffer and intentionally unscheduled time.
- Do not write internal generation logs as chat messages.

Read [file-contract.md](references/file-contract.md) for storage, [planning-and-learning.md](references/planning-and-learning.md) for lifecycle rules, and [scheduling-prompt.md](references/scheduling-prompt.md) for the DeepSeek contract.
