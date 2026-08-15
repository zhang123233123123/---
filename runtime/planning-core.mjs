import { randomUUID } from "node:crypto";

const COMPLETED = new Set(["completed", "Completed"]);
const INACTIVE = new Set(["deleted", "terminated", "archived", "Archived"]);
const SCHEDULING_FIELDS = new Set([
  "deadline",
  "deadline_time",
  "estimated_minutes",
  "total_work_minutes",
  "duration",
  "priority",
  "difficulty",
  "expected_difficulty",
  "cognitive_demand",
  "dependencies",
  "dependency",
  "resource_modality",
]);

export function mondayWeekId(value = new Date(), timeZone = "UTC") {
  const source = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(source.getTime())) throw new Error("Invalid date for week_id");
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(source);
  const valueOf = (type) => Number(parts.find((part) => part.type === type)?.value);
  const date = new Date(Date.UTC(valueOf("year"), valueOf("month") - 1, valueOf("day")));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - day + 1);
  return date.toISOString().slice(0, 10);
}

export function taskIdOf(task) {
  return String(task?.task_id || task?.id || "");
}

export function normalizeTask(task, { weekId = mondayWeekId(), now = new Date().toISOString(), idFactory = randomUUID } = {}) {
  const taskId = taskIdOf(task) || idFactory();
  const estimated = finiteMinutes(task.total_work_minutes ?? task.estimated_minutes ?? task.duration, 0);
  const actual = finiteMinutes(task.accumulated_actual_minutes, 0);
  const remaining = task.remaining_duration_minutes == null
    ? Math.max(0, estimated - actual)
    : finiteMinutes(task.remaining_duration_minutes, Math.max(0, estimated - actual));
  const status = normalizeStatus(task.status, remaining);
  return {
    ...task,
    id: taskId,
    task_id: taskId,
    estimated_minutes: estimated,
    total_work_minutes: estimated,
    remaining_duration_minutes: remaining,
    accumulated_actual_minutes: actual,
    status,
    dependencies: normalizeDependencies(task.dependencies ?? task.dependency),
    week_id: task.week_id || weekId,
    removed_from_week: Boolean(task.removed_from_week),
    created_at: task.created_at || now,
    updated_at: task.updated_at || now,
  };
}

export function reconcileTasks(existingTasks, submittedTasks, options = {}) {
  const now = options.now || new Date().toISOString();
  const weekId = options.weekId || mondayWeekId(now);
  const idFactory = options.idFactory || randomUUID;
  const existing = existingTasks.map((task) => normalizeTask(task, { weekId, now, idFactory }));
  const byId = new Map(existing.map((task) => [taskIdOf(task), task]));
  const kept = new Set();
  const next = [];
  const diff = { created: [], patched: [], removed: [], unchanged: [], affected_task_ids: [] };
  const affected = new Set();

  for (const submitted of submittedTasks) {
    const submittedId = taskIdOf(submitted);
    if (submittedId && byId.has(submittedId)) {
      const previous = byId.get(submittedId);
      const changedFields = changedTaskFields(previous, submitted);
      const submittedDuration = pickSubmittedDuration(previous, submitted);
      const mergedInput = {
        ...previous,
        ...submitted,
        ...(submittedDuration == null ? {} : { total_work_minutes: submittedDuration, estimated_minutes: submittedDuration }),
        id: submittedId,
        task_id: submittedId,
        updated_at: changedFields.length ? now : previous.updated_at,
      };
      const merged = normalizeTask(mergedInput, { weekId, now, idFactory });
      if (hasDurationChange(changedFields)) {
        merged.remaining_duration_minutes = Math.max(0, merged.estimated_minutes - finiteMinutes(previous.accumulated_actual_minutes, 0));
      } else {
        merged.remaining_duration_minutes = finiteMinutes(previous.remaining_duration_minutes, merged.remaining_duration_minutes);
      }
      merged.accumulated_actual_minutes = finiteMinutes(previous.accumulated_actual_minutes, 0);
      merged.removed_from_week = false;
      merged.week_id = weekId;
      next.push(merged);
      kept.add(submittedId);
      if (changedFields.length) {
        diff.patched.push({ task_id: submittedId, changed_fields: changedFields });
        if (changedFields.some((field) => SCHEDULING_FIELDS.has(field))) affected.add(submittedId);
      } else diff.unchanged.push(submittedId);
      continue;
    }

    if (submittedId) throw new Error(`Unknown task_id: ${submittedId}`);

    const created = normalizeTask({ ...submitted, id: undefined, task_id: undefined, week_id: weekId, removed_from_week: false, created_at: now, updated_at: now }, { weekId, now, idFactory });
    next.push(created);
    kept.add(taskIdOf(created));
    diff.created.push(taskIdOf(created));
    affected.add(taskIdOf(created));
  }

  for (const previous of existing) {
    const taskId = taskIdOf(previous);
    if (kept.has(taskId)) continue;
    if (COMPLETED.has(previous.status) || INACTIVE.has(previous.status) || previous.week_id !== weekId) {
      next.push(previous);
      continue;
    }
    next.push({ ...previous, removed_from_week: true, removed_from_week_at: now, updated_at: now });
    diff.removed.push(taskId);
    affected.add(taskId);
  }

  diff.affected_task_ids = [...affected];
  return { tasks: next, diff };
}

export function normalizePlanDocument(document = {}, { now = new Date().toISOString(), weekId = mondayWeekId(now) } = {}) {
  const history = Array.isArray(document.history) ? document.history.map((plan) => normalizePlan(plan, { weekId })) : [];
  const candidate = document.candidate ? normalizePlan(document.candidate, { weekId, defaultStatus: "proposed" }) : null;
  const active = document.active ? normalizePlan(document.active, { weekId, defaultStatus: "confirmed" }) : null;
  const revisions = [candidate, active, ...history].map((plan) => Number(plan?.plan_revision || 0));
  const highest = Math.max(0, ...revisions);
  return {
    ...document,
    candidate,
    active,
    history,
    active_plan_revision: document.active_plan_revision ?? active?.plan_revision ?? null,
    next_plan_revision: Math.max(Number(document.next_plan_revision || 1), highest + 1),
  };
}

export function invalidatePlan(document, affectedTaskIds, { now = new Date().toISOString(), invalidateAllFuture = false } = {}) {
  const planDoc = normalizePlanDocument(document, { now });
  const affected = new Set((affectedTaskIds || []).map(String));
  const cutoff = new Date(now);
  const removedSlots = [];
  if (!invalidateAllFuture && affected.size === 0) return { plan: planDoc, removed_slots: removedSlots };
  if (planDoc.active) {
    const sessions = [];
    for (const session of planDoc.active.sessions || []) {
      const start = new Date(session.start_at || session.start);
      const isFuture = !Number.isNaN(start.getTime()) && start >= cutoff;
      const shouldRemove = isFuture && (invalidateAllFuture || affected.has(String(session.task_id)));
      if (shouldRemove) removedSlots.push(session);
      else sessions.push(session);
    }
    planDoc.active = {
      ...planDoc.active,
      plan_status: "needs_update",
      status: "needs_update",
      sessions,
      invalidated_at: now,
    };
  }
  planDoc.candidate = null;
  return { plan: planDoc, removed_slots: removedSlots };
}

export function createProposedPlan(document, proposal, { now = new Date().toISOString(), weekId = mondayWeekId(now), idFactory = randomUUID } = {}) {
  const planDoc = normalizePlanDocument(document, { now, weekId });
  const revision = Number(planDoc.next_plan_revision || 1);
  const sessions = (proposal.sessions || []).map((session) => {
    const start = session.start_at || session.start;
    const end = session.end_at || session.end;
    return {
      ...session,
      session_id: session.session_id || idFactory(),
      start,
      end,
      start_at: start,
      end_at: end,
      week_id: session.week_id || weekId,
      plan_revision: revision,
      status: session.status || "proposed",
    };
  });
  planDoc.candidate = {
    ...proposal,
    plan_revision: revision,
    version: revision,
    plan_status: "proposed",
    status: "proposed",
    week_id: weekId,
    generated_at: proposal.generated_at || now,
    confirmed_at: null,
    sessions,
  };
  planDoc.next_plan_revision = revision + 1;
  return planDoc;
}

export function confirmProposedPlan(document, revision, { now = new Date().toISOString() } = {}) {
  const planDoc = normalizePlanDocument(document, { now });
  const candidate = planDoc.candidate;
  if (!candidate) throw new Error("No proposed plan to confirm");
  if (revision != null && Number(revision) !== Number(candidate.plan_revision)) throw new Error("Plan revision is no longer current");
  if (planDoc.active) {
    planDoc.history.push({ ...planDoc.active, plan_status: "superseded", status: "superseded", superseded_at: now });
  }
  const confirmed = {
    ...candidate,
    plan_status: "confirmed",
    status: "confirmed",
    confirmed_at: now,
    sessions: (candidate.sessions || []).map((session) => ({ ...session, status: "scheduled" })),
  };
  planDoc.active = confirmed;
  planDoc.active_plan_revision = confirmed.plan_revision;
  planDoc.candidate = null;
  return planDoc;
}

export function cancelProposedPlan(document) {
  const planDoc = normalizePlanDocument(document);
  planDoc.candidate = null;
  return planDoc;
}

export function rolloverWeek({ weeklyContext, tasks, plan }, { newWeekId, carryTaskIds = [], useLastWeek = true, now = new Date().toISOString() }) {
  const previous = weeklyContext.current || null;
  const history = [...(weeklyContext.history || [])];
  if (previous) history.push({ ...previous, archived_at: now, read_only: true });
  const carry = new Set(carryTaskIds.map(String));
  const rolledTasks = tasks.map((task) => {
    const normalized = normalizeTask(task, { weekId: task.week_id || newWeekId, now });
    if (COMPLETED.has(normalized.status)) return normalized;
    if (carry.has(taskIdOf(normalized))) return { ...normalized, week_id: newWeekId, removed_from_week: false, updated_at: now };
    return normalized.week_id === previous?.week_id ? { ...normalized, removed_from_week: true, updated_at: now } : normalized;
  });
  const routines = useLastWeek ? (previous?.routines || []).filter((item) => item.recurring === true) : [];
  const current = {
    week_id: newWeekId,
    weekly_available_windows: useLastWeek ? previous?.weekly_available_windows || [] : [],
    fixed_events: [],
    routines,
    flexible_activities: [],
    weekly_goal: "",
    temporary_constraints: [],
    important_deadlines: [],
    weekly_note: "",
    buffer_preference: useLastWeek ? previous?.buffer_preference || null : null,
    review_required: ["weekly_available_windows", "carry_tasks", "fixed_events", "weekly_goal"],
    created_at: now,
  };
  const planDoc = normalizePlanDocument(plan, { now, weekId: newWeekId });
  if (planDoc.active) planDoc.history.push({ ...planDoc.active, plan_status: "superseded", status: "superseded", archived_at: now });
  planDoc.active = null;
  planDoc.candidate = null;
  planDoc.active_plan_revision = null;
  return { weeklyContext: { current, history }, tasks: rolledTasks, plan: planDoc };
}

function normalizePlan(plan, { weekId, defaultStatus } = {}) {
  const revision = Number(plan.plan_revision ?? plan.version ?? 1);
  const status = plan.plan_status || plan.status || defaultStatus;
  return {
    ...plan,
    plan_revision: revision,
    version: revision,
    plan_status: status === "candidate" ? "proposed" : status,
    status: status === "candidate" ? "proposed" : status,
    week_id: plan.week_id || weekId,
    sessions: (plan.sessions || []).map((session) => {
      const start = session.start_at || session.start;
      const end = session.end_at || session.end;
      return { ...session, start, end, start_at: start, end_at: end, week_id: session.week_id || plan.week_id || weekId, plan_revision: Number(session.plan_revision ?? revision) };
    }),
  };
}

function normalizeStatus(status, remaining) {
  if (COMPLETED.has(status) || Number(remaining) === 0 && status === "completed") return "Completed";
  if (["blocked", "Blocked"].includes(status)) return "Blocked";
  if (["paused", "Paused"].includes(status)) return "Paused";
  if (INACTIVE.has(status)) return status;
  return "Ready";
}

function normalizeDependencies(value) {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  if (!value) return [];
  return [String(value)];
}

function finiteMinutes(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : fallback;
}

function comparable(field, value) {
  if (field === "dependencies" || field === "dependency") return JSON.stringify(normalizeDependencies(value));
  if (["duration", "estimated_minutes", "total_work_minutes"].includes(field)) return finiteMinutes(value, 0);
  return value ?? null;
}

function changedTaskFields(previous, submitted) {
  const allowed = ["title", "deadline", "deadline_time", "estimated_minutes", "total_work_minutes", "duration", "priority", "difficulty", "expected_difficulty", "cognitive_demand", "dependencies", "dependency", "resource_modality", "notes"];
  return allowed.filter((field) => Object.prototype.hasOwnProperty.call(submitted, field) && comparable(field, previous[field]) !== comparable(field, submitted[field]));
}

function hasDurationChange(fields) {
  return fields.includes("duration") || fields.includes("estimated_minutes") || fields.includes("total_work_minutes");
}

function pickSubmittedDuration(previous, submitted) {
  if (submitted.total_work_minutes != null && finiteMinutes(submitted.total_work_minutes, 0) !== finiteMinutes(previous.total_work_minutes, 0)) return submitted.total_work_minutes;
  if (submitted.estimated_minutes != null && finiteMinutes(submitted.estimated_minutes, 0) !== finiteMinutes(previous.estimated_minutes, 0)) return submitted.estimated_minutes;
  if (submitted.duration != null) return submitted.duration;
  return submitted.total_work_minutes ?? submitted.estimated_minutes;
}
