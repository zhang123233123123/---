import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const pageUrl = new URL("../app/page.tsx", import.meta.url);
const cssUrl = new URL("../app/globals.css", import.meta.url);
const runtimeUrl = new URL("../../runtime/server.mjs", import.meta.url);

test("Weekly Setup carries stable IDs and uses the reconciliation endpoint", async () => {
  const [page, runtime] = await Promise.all([readFile(pageUrl, "utf8"), readFile(runtimeUrl, "utf8")]);
  assert.match(page, /data-task-id=\{task\.task_id \|\| "new"\}/);
  assert.match(page, /task\.task_id \? \{ task_id: task\.task_id, id: task\.task_id \}/);
  assert.match(page, /\/api\/tasks\/reconcile/);
  assert.match(runtime, /reconcileTasks/);
  assert.match(runtime, /Unknown task_id/);
});

test("the calendar displays one revision layer and confirms the whole draft once", async () => {
  const page = await readFile(pageUrl, "utf8");
  assert.match(page, /candidate\s*\?\s*\(candidate\.sessions/);
  assert.match(page, /\/api\/plans\/\$\{action\}/);
  assert.match(page, /Add plan to calendar/);
  assert.doesNotMatch(page, /确认当前候选计划并使其生效/);
});

test("draft motion, reduced motion, daily check-in, and interruption context are present", async () => {
  const [page, css] = await Promise.all([readFile(pageUrl, "utf8"), readFile(cssUrl, "utf8")]);
  assert.match(css, /@keyframes draft-float/);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(page, /Good morning\. Has anything changed today\?/);
  assert.match(page, /last_daily_checkin_date/);
  assert.match(page, /reason: pauseReason/);
  assert.match(page, /progress: pauseNote\.trim\(\)/);
  assert.match(page, /next_step: pauseNote\.trim\(\)/);
});

test("calendar exposes an absolute time scale and draft/confirmed state", async () => {
  const page = await readFile(pageUrl, "utf8");
  assert.match(page, /calendar-time-scale/);
  assert.match(page, /start_at \|\| session\.start/);
  assert.match(page, /Draft · draggable/);
  assert.match(page, /Confirmed/);
});

test("daily check-in is keyed by local date and shown once", async () => {
  const [page, runtime] = await Promise.all([readFile(pageUrl, "utf8"), readFile(runtimeUrl, "utf8")]);
  assert.match(page, /last_daily_checkin_date !== today/);
  assert.match(page, /local_date: localDateKey\(new Date\(\)\)/);
  assert.match(runtime, /last_daily_checkin_date: localDate/);
});

test("chat retries carry an idempotency key", async () => {
  const [page, runtime] = await Promise.all([readFile(pageUrl, "utf8"), readFile(runtimeUrl, "utf8")]);
  assert.match(page, /const requestId = crypto\.randomUUID\(\)/);
  assert.match(page, /"idempotency-key": requestId/);
  assert.match(runtime, /requestKeys\.has\(cacheKey\)/);
});

test("Weekly Setup uses explicit deadline, priority, and difficulty semantics", async () => {
  const page = await readFile(pageUrl, "utf8");
  for (const label of ["Deadline time (optional)", "Total work", "High priority", "Medium priority", "Low priority", "Light effort", "Moderate effort", "Demanding effort"]) assert.match(page, new RegExp(label.replace(/[()]/g, "\\$&")));
  assert.match(page, /HumanOS chooses the task’s start time/);
});

test("new week flow offers carry-over or a fresh start", async () => {
  const page = await readFile(pageUrl, "utf8");
  assert.match(page, /Use last week as a starting point/);
  assert.match(page, /Start fresh/);
  assert.match(page, /\/api\/week\/rollover/);
  assert.match(page, /unfinished tasks, fixed events, and weekly goal/);
});

test("the Skill and runtime keep time generation outside Python", async () => {
  const [runtime, validator] = await Promise.all([
    readFile(runtimeUrl, "utf8"),
    readFile(new URL("../../skills/humanos-personal-agent/scripts/validate_plan.py", import.meta.url), "utf8"),
  ]);
  assert.match(runtime, /callDeepSeek/);
  assert.match(runtime, /validator_violations/);
  assert.doesNotMatch(validator, /move_session|repair_session|reschedule/);
});
