# Planning, execution, and learning

## Task reconciliation

Weekly Setup submits complete task rows with stable `task_id` values. The runtime computes a diff: an existing ID is patched, a row without an ID is created, and an omitted current-week task is marked `removed_from_week` or archived. Completed tasks remain historical. Concrete tasks come only from `tasks.json`.

Changing a scheduling field invalidates only affected unstarted future sessions. Past and executed sessions, remaining work, accumulated actual minutes, Context Dump, interruption history, feedback, and memory stay attached to the same task. The current confirmed plan becomes `needs_update`; the next proposal is created from every active Ready task.

Impact scope:

- title or ordinary note: no schedule revision by default;
- deadline: task and downstream dependency chain;
- duration: task according to remaining work;
- priority or difficulty: compare the full Ready queue again;
- dependency: dependency chain;
- task create/remove: current-week capacity and Ready queue;
- available windows or buffer: all affected future capacity;
- fixed event: conflicting future sessions;
- routine: soft-constraint re-evaluation;
- long-term rhythm: unstarted sessions only;
- Momentary State: today's next unstarted session only.

## Plan lifecycle

DeepSeek creates a `proposed` revision. Python validates it without moving sessions. User confirmation changes that revision to `confirmed` and makes it active. When scheduling data changes, the active revision becomes `needs_update`. Confirming the replacement marks the prior revision `superseded`. The formal calendar displays only the current active confirmed revision; the proposed revision is shown as a visual draft.

## Scheduling

Honor available windows, fixed events, deadlines, dependencies, exact remaining work, confirmed parallel pairs, and buffer. Treat routines as soft constraints unless explicitly fixed. Preserve free time. All boundaries use 15-minute increments. Never silently shorten work or drop remaining minutes; put work that cannot fit in `unscheduled_tasks` with a reason.

Momentary State is fresh only when it is user self-report within its validity window. High focus and sufficient energy should make today's next session favor a Ready, important, cognitively demanding task in an appropriate deep-work window. Low-demand activities must not take that window unless a hard constraint, lack of high-demand Ready work, or confirmed learned pattern justifies it. Any departure includes `override_reason` and evidence. Do not extrapolate this state across the week.

Parallel work begins as a semantic suggestion from DeepSeek. The user confirms the exact pair. Python then checks a maximum of two activities, the confirmed IDs, allowed overlap minutes, availability, fixed events, deadlines, dependencies, and the absence of a third overlap. Two language-comprehension activities cannot run in parallel.

## Week rollover

`week_id` is the ISO date of Monday. At rollover, retain Static Profile and learned patterns; archive the old Weekly Context and confirmed plan; keep completed work in history; offer unfinished tasks using remaining minutes; copy only recurring routines by default; and ask the user to reconfirm availability, carry-over tasks, fixed events, and weekly goal. One-time events, temporary constraints, and one-time flexible activities are not copied. Momentary State is collected again.

## Execution and interruption

Starting, pausing, switching, resuming, and completing updates execution and the matching task. An interruption keeps the same `task_id` and stores `reason`, `progress`, `next_step`, remaining work, and actual minutes. Only affected future sessions become draft revisions. A pause never deletes and recreates a task.

## Learning

Store an event as episodic memory first. Promote a pattern after three to five similar observations or explicit user confirmation. A one-off action never changes Static Profile. Keep rejected inferences so the same unsupported suggestion is not repeated.
