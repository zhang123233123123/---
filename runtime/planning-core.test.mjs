import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  confirmProposedPlan,
  createProposedPlan,
  invalidatePlan,
  mondayWeekId,
  reconcileTasks,
  rolloverWeek,
} from "./planning-core.mjs";

const NOW = "2099-08-17T08:00:00.000Z";
const WEEK = "2099-08-17";

function task(overrides = {}) {
  return {
    id: "task-1",
    task_id: "task-1",
    title: "Research report",
    deadline: "2099-08-21T17:00:00.000Z",
    estimated_minutes: 120,
    total_work_minutes: 120,
    remaining_duration_minutes: 90,
    accumulated_actual_minutes: 30,
    status: "Ready",
    week_id: WEEK,
    context_dump: { reason: "Interrupted", progress: "Outline done", next_step: "Draft methods" },
    interruption_history: [{ reason: "Meeting" }],
    execution_feedback: [{ rating: 4 }],
    episodic_memory_ids: ["memory-1"],
    ...overrides,
  };
}

function activePlan() {
  return {
    candidate: null,
    active_plan_revision: 1,
    next_plan_revision: 2,
    history: [],
    active: {
      plan_revision: 1,
      plan_status: "confirmed",
      week_id: WEEK,
      sessions: [
        { session_id: "past", task_id: "task-1", start_at: "2099-08-16T08:00:00.000Z", end_at: "2099-08-16T08:30:00.000Z", week_id: WEEK, plan_revision: 1, status: "executed" },
        { session_id: "future", task_id: "task-1", start_at: "2099-08-18T08:00:00.000Z", end_at: "2099-08-18T09:00:00.000Z", week_id: WEEK, plan_revision: 1, status: "scheduled" },
      ],
    },
  };
}

test("deadline patch keeps one task, stable ID, progress, context, feedback, and memory", () => {
  const existing = task();
  const submitted = [{ ...existing, deadline: "2099-08-22T17:00:00.000Z" }];
  const { tasks, diff } = reconcileTasks([existing], submitted, { now: NOW, weekId: WEEK });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].task_id, "task-1");
  assert.equal(tasks[0].remaining_duration_minutes, 90);
  assert.equal(tasks[0].accumulated_actual_minutes, 30);
  assert.deepEqual(tasks[0].context_dump, existing.context_dump);
  assert.deepEqual(tasks[0].execution_feedback, existing.execution_feedback);
  assert.deepEqual(tasks[0].episodic_memory_ids, existing.episodic_memory_ids);
  assert.deepEqual(diff.affected_task_ids, ["task-1"]);
});

test("duration patch recomputes remaining from new total without losing actual work", () => {
  const { tasks } = reconcileTasks([task()], [{ ...task(), duration: 180 }], { now: NOW, weekId: WEEK });
  assert.equal(tasks[0].total_work_minutes, 180);
  assert.equal(tasks[0].remaining_duration_minutes, 150);
  assert.equal(tasks[0].accumulated_actual_minutes, 30);
});

test("title and ordinary note patches do not invalidate scheduling", () => {
  const existing = task();
  const { diff } = reconcileTasks([existing], [{ ...existing, title: "Updated report", notes: "Use APA" }], { now: NOW, weekId: WEEK });
  assert.equal(diff.patched.length, 1);
  assert.deepEqual(diff.affected_task_ids, []);
  const unchangedPlan = invalidatePlan(activePlan(), diff.affected_task_ids, { now: NOW }).plan;
  assert.equal(unchangedPlan.active.plan_status, "confirmed");
  assert.equal(unchangedPlan.active.sessions.length, 2);
});

test("plan invalidation releases affected future slots and retains past execution", () => {
  const { plan, removed_slots: removed } = invalidatePlan(activePlan(), ["task-1"], { now: NOW });
  assert.equal(plan.active.plan_status, "needs_update");
  assert.deepEqual(plan.active.sessions.map((session) => session.session_id), ["past"]);
  assert.deepEqual(removed.map((session) => session.session_id), ["future"]);
  assert.equal(plan.candidate, null);
});

test("confirming a new revision supersedes the old revision", () => {
  const proposed = createProposedPlan(activePlan(), {
    rationale: "Updated deadline",
    sessions: [{ session_id: "replacement", task_id: "task-1", start_at: "2099-08-19T08:00:00.000Z", end_at: "2099-08-19T09:30:00.000Z" }],
  }, { now: NOW, weekId: WEEK });
  const confirmed = confirmProposedPlan(proposed, 2, { now: NOW });
  assert.equal(confirmed.active.plan_revision, 2);
  assert.equal(confirmed.active.plan_status, "confirmed");
  assert.equal(confirmed.history.at(-1).plan_status, "superseded");
  assert.equal(confirmed.active_plan_revision, 2);
  assert.equal(confirmed.candidate, null);
});

test("removing a current-week task archives it without deleting history", () => {
  const { tasks, diff } = reconcileTasks([task()], [], { now: NOW, weekId: WEEK });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].removed_from_week, true);
  assert.deepEqual(tasks[0].context_dump, task().context_dump);
  assert.deepEqual(diff.removed, ["task-1"]);
});

test("an unknown supplied task ID is rejected instead of duplicated", () => {
  assert.throws(() => reconcileTasks([task()], [{ ...task(), id: "unknown", task_id: "unknown" }], { now: NOW, weekId: WEEK }), /Unknown task_id/);
});

test("a new row receives an ID that remains stable on its next patch", () => {
  const created = reconcileTasks([], [{ title: "New task", total_work_minutes: 60 }], { now: NOW, weekId: WEEK, idFactory: () => "generated-id" });
  const patched = reconcileTasks(created.tasks, [{ ...created.tasks[0], deadline: "2099-08-20" }], { now: NOW, weekId: WEEK });
  assert.equal(patched.tasks.length, 1);
  assert.equal(patched.tasks[0].task_id, "generated-id");
});

test("a proposal remains separate from the formal active calendar", () => {
  const plan = createProposedPlan(activePlan(), { sessions: [{ session_id: "draft", task_id: "task-1", start_at: "2099-08-19T08:00:00.000Z", end_at: "2099-08-19T09:30:00.000Z", planned_work_minutes: 90 }] }, { now: NOW, weekId: WEEK });
  assert.equal(plan.active.plan_revision, 1);
  assert.deepEqual(plan.active.sessions.map((session) => session.session_id), ["past", "future"]);
  assert.equal(plan.candidate.plan_revision, 2);
  assert.deepEqual(plan.candidate.sessions.map((session) => session.session_id), ["draft"]);
});

test("local week IDs respect the user's timezone", () => {
  const instant = new Date("2026-08-16T16:30:00.000Z");
  assert.equal(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Singapore", weekday: "short" }).format(instant), "Mon");
  assert.equal(mondayWeekId(instant, "Asia/Singapore"), "2026-08-17");
});

test("week rollover carries selected unfinished tasks and recurring routines only", () => {
  const completed = task({ id: "done", task_id: "done", status: "Completed", remaining_duration_minutes: 0 });
  const result = rolloverWeek({
    weeklyContext: { current: { week_id: WEEK, weekly_available_windows: [{ date: WEEK }], routines: [{ id: "daily", recurring: true }, { id: "once", recurring: false }], fixed_events: [{ id: "meeting" }], weekly_goal: "Old" }, history: [] },
    tasks: [task(), completed],
    plan: activePlan(),
  }, { newWeekId: "2099-08-24", carryTaskIds: ["task-1"], now: NOW });
  assert.equal(result.tasks.find((item) => item.task_id === "task-1").week_id, "2099-08-24");
  assert.equal(result.tasks.find((item) => item.task_id === "done").status, "Completed");
  assert.deepEqual(result.weeklyContext.current.routines.map((item) => item.id), ["daily"]);
  assert.deepEqual(result.weeklyContext.current.fixed_events, []);
  assert.equal(result.weeklyContext.current.weekly_goal, "");
  assert.equal(result.plan.active, null);
});

test("DeepSeek contract applies momentary state only to today's next session", async () => {
  const prompt = await readFile(new URL("../skills/humanos-personal-agent/references/scheduling-prompt.md", import.meta.url), "utf8");
  assert.match(prompt, /only today's next unstarted session/i);
  assert.match(prompt, /high focus and sufficient energy/i);
  assert.match(prompt, /Laundry, passive listening/i);
  assert.match(prompt, /low focus, low energy, or high stress/i);
  assert.match(prompt, /override_reason/);
});
