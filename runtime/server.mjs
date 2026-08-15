import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import {
  cancelProposedPlan,
  confirmProposedPlan,
  createProposedPlan,
  invalidatePlan,
  mondayWeekId,
  normalizePlanDocument,
  normalizeTask,
  reconcileTasks,
  rolloverWeek,
} from "./planning-core.mjs";

const ROOT = process.env.HUMANOS_ROOT || "/root/humanos-app";
const PORT = Number(process.env.PORT || 8787);
const SESSION_SECRET = process.env.HUMANOS_SESSION_SECRET || randomBytes(32).toString("hex");
const ACCOUNTS_ROOT = path.join(ROOT, "accounts");
const USERS_ROOT = path.join(ROOT, "data", "users");
const skillRoot = path.join(ROOT, "skills", "humanos-personal-agent");
const jobs = new Map();
const requestKeys = new Map();
const workspaceLocks = new Map();
const execFileAsync = promisify(execFile);
const scryptAsync = promisify(scrypt);

if (!process.env.HUMANOS_SESSION_SECRET) console.warn("HUMANOS_SESSION_SECRET is unset; sessions will reset when the runtime restarts.");

function workspaceFor(userId) {
  if (!/^[a-f0-9-]{36}$/.test(userId)) throw new Error("Invalid bound user ID");
  return path.join(USERS_ROOT, userId);
}

function defaultsFor(userId) {
  const weekId = mondayWeekId(new Date(), "Asia/Shanghai");
  return {
    identity: { user_id: userId, display_name: "", timezone: "Asia/Shanghai", created_at: null, onboarding_status: "not_started" },
    profile: { raw_user_input: {}, structured_profile: {}, work_rhythm: {}, confirmed_preferences: [], candidate_observations: [], updated_at: null },
    state: { reported_at: null, valid_until: null, source: "default", focus: null, energy: null, stress: null, emotion: "", readiness: null, attention_residue: null, daily_note: "", target_scope: "next_unstarted_session_today", last_daily_checkin_date: null },
    weekly_context: { current: { week_id: weekId, weekly_available_windows: [], fixed_events: [], routines: [], flexible_activities: [], weekly_goal: "", temporary_constraints: [], important_deadlines: [], weekly_note: "", buffer_preference: null, confirmed_parallel_pairs: [] }, history: [] },
    tasks: { tasks: [] }, plan: { candidate: null, active: null, history: [], active_plan_revision: null, next_plan_revision: 1 },
    execution: { current: null, sessions: [], interruptions: [], feedback: { task: [], current_state: [], recommendation: [] } },
    memory: { episodic_memory: [], candidate_observations: [], learned_patterns: [], confirmed_patterns: [], rejected_patterns: [] },
  };
}

async function ensureWorkspace(workspace, userId) {
  await fs.mkdir(workspace, { recursive: true });
  for (const [name, value] of Object.entries(defaultsFor(userId))) {
    const file = path.join(workspace, `${name}.json`);
    try { await fs.access(file); } catch { await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`); }
  }
  for (const name of ["history.jsonl", "conversation.jsonl", "behavior.jsonl"]) {
    const file = path.join(workspace, name);
    try { await fs.access(file); } catch { await fs.writeFile(file, ""); }
  }
  await migrateWorkspace(workspace);
}

async function migrateWorkspace(workspace) {
  const now = new Date().toISOString();
  const identity = await readWorkspaceJson(workspace, "identity.json", {});
  const weekId = mondayWeekId(now, identity.timezone || "Asia/Shanghai");
  const tasksDoc = await readWorkspaceJson(workspace, "tasks.json", { tasks: [] });
  const planDoc = await readWorkspaceJson(workspace, "plan.json", {});
  const state = await readWorkspaceJson(workspace, "state.json", {});
  const execution = await readWorkspaceJson(workspace, "execution.json", {});
  const memory = await readWorkspaceJson(workspace, "memory.json", {});
  const normalizedTasks = (tasksDoc.tasks || []).map((task) => normalizeTask(task, { weekId: task.week_id || weekId, now }));
  const normalizedPlan = normalizePlanDocument(planDoc, { now, weekId });
  const normalizedState = {
    ...state,
    target_scope: state.target_scope || "next_unstarted_session_today",
    last_daily_checkin_date: state.last_daily_checkin_date || null,
  };
  const normalizedExecution = { ...execution, current: execution.current ?? null, sessions: execution.sessions || [], interruptions: execution.interruptions || [], feedback: { task: execution.feedback?.task || [], current_state: execution.feedback?.current_state || [], recommendation: execution.feedback?.recommendation || [] } };
  const normalizedMemory = { ...memory, episodic_memory: memory.episodic_memory || [], candidate_observations: memory.candidate_observations || [], learned_patterns: memory.learned_patterns || memory.confirmed_patterns || [], confirmed_patterns: memory.confirmed_patterns || [], rejected_patterns: memory.rejected_patterns || [] };
  if (JSON.stringify(tasksDoc.tasks || []) !== JSON.stringify(normalizedTasks)) await atomicJson(workspace, "tasks.json", { ...tasksDoc, tasks: normalizedTasks });
  if (JSON.stringify(planDoc) !== JSON.stringify(normalizedPlan)) await atomicJson(workspace, "plan.json", normalizedPlan);
  if (JSON.stringify(state) !== JSON.stringify(normalizedState)) await atomicJson(workspace, "state.json", normalizedState);
  if (JSON.stringify(execution) !== JSON.stringify(normalizedExecution)) await atomicJson(workspace, "execution.json", normalizedExecution);
  if (JSON.stringify(memory) !== JSON.stringify(normalizedMemory)) await atomicJson(workspace, "memory.json", normalizedMemory);
  if (!identity.timezone) await atomicJson(workspace, "identity.json", { ...identity, timezone: "Asia/Shanghai" });
}

async function readWorkspaceJson(workspace, name, fallback) {
  try { return JSON.parse(await fs.readFile(path.join(workspace, name), "utf8")); } catch { return structuredClone(fallback); }
}

async function withWorkspaceLock(workspace, operation) {
  const previous = workspaceLocks.get(workspace) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  workspaceLocks.set(workspace, queued);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (workspaceLocks.get(workspace) === queued) workspaceLocks.delete(workspace);
  }
}

async function atomicWorkspaceJson(workspace, documents) {
  const originals = new Map();
  const temporaries = new Map();
  try {
    for (const [name, value] of Object.entries(documents)) {
      const target = path.join(workspace, name);
      originals.set(name, await fs.readFile(target, "utf8").catch(() => null));
      const temporary = `${target}.${randomUUID()}.tmp`;
      temporaries.set(name, temporary);
      await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    }
    for (const [name, temporary] of temporaries) await fs.rename(temporary, path.join(workspace, name));
  } catch (error) {
    for (const [name, contents] of originals) {
      if (contents != null) await fs.writeFile(path.join(workspace, name), contents, "utf8").catch(() => {});
    }
    for (const temporary of temporaries.values()) await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

async function appendJsonl(workspace, userId, name, value) {
  await ensureWorkspace(workspace, userId);
  await fs.appendFile(path.join(workspace, name), `${JSON.stringify(value)}\n`, "utf8");
}

async function atomicJson(workspace, name, value) {
  const target = path.join(workspace, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fs.rename(temporary, target);
}

async function snapshot(workspace, userId) {
  await ensureWorkspace(workspace, userId);
  const entries = await Promise.all(Object.keys(defaultsFor(userId)).map(async (name) => [name, JSON.parse(await fs.readFile(path.join(workspace, `${name}.json`), "utf8"))]));
  return Object.fromEntries(entries);
}

async function runCodex(message, workspace) {
  const script = path.join(skillRoot, "scripts", "build_planning_context.py");
  const { stdout: context } = await execFileAsync("python3", [script, workspace], { maxBuffer: 2_000_000 });
  return new Promise((resolve, reject) => {
    const prompt = `Use the humanos-personal-agent skill.\nCURRENT_USER_WORKSPACE=${workspace}\nDETERMINISTIC_PLANNING_CONTEXT=${context.trim()}\nThe user said:\n${message}\nUse the complete planning context. Return structured actions following the Skill response contract. Do not write tasks.json, weekly_context.json, state.json, or plan.json directly: the HumanOS runtime applies actions, preserves IDs, creates revisions, calls DeepSeek for exact times, and validates proposals. If current state is stale and energy affects the decision, ask for one check-in instead of guessing.`;
    const child = spawn("codex", ["exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "--ephemeral", "-C", workspace, prompt], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("Codex timed out")); }, 150000);
    child.stdout.on("data", (chunk) => stdout += chunk); child.stderr.on("data", (chunk) => stderr += chunk); child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim() || `Codex exited ${code}`));
      const match = stdout.match(/\{[\s\S]*\}\s*$/);
      if (match) { try { return resolve(JSON.parse(match[0])); } catch {} }
      resolve({ message: stdout.trim().split("\n").slice(-1)[0] || "已更新你的个人空间。" });
    });
  });
}

async function applyAgentResult(workspace, result) {
  const actions = Array.isArray(result.actions) ? result.actions : [];
  const taskActions = actions.filter((action) => ["task_create", "task_patch", "task_remove_from_week"].includes(action?.type));
  const weeklyActions = actions.filter((action) => action?.type === "weekly_context_patch");
  const stateActions = actions.filter((action) => action?.type === "momentary_state_update");
  const now = new Date().toISOString();
  const weeklyDoc = await readWorkspaceJson(workspace, "weekly_context.json", { current: {}, history: [] });
  const weekId = weeklyDoc.current?.week_id || mondayWeekId(now);
  const tasksDoc = await readWorkspaceJson(workspace, "tasks.json", { tasks: [] });
  const planDoc = await readWorkspaceJson(workspace, "plan.json", {});
  let nextTasksDoc = tasksDoc;
  let nextWeeklyDoc = weeklyDoc;
  let nextState = await readWorkspaceJson(workspace, "state.json", {});
  let nextPlan = planDoc;
  let diff = null;

  if (taskActions.length) {
    const submitted = (tasksDoc.tasks || [])
      .filter((task) => task.week_id === weekId && !task.removed_from_week && !["Completed", "completed", "archived", "Archived"].includes(task.status))
      .map((task) => structuredClone(task));
    for (const action of taskActions) {
      if (action.type === "task_create") {
        submitted.push({ ...(action.task || action.changes || {}) });
        continue;
      }
      const targetId = String(action.task_id || "");
      const index = submitted.findIndex((task) => String(task.task_id || task.id) === targetId);
      if (action.type === "task_remove_from_week") {
        if (index >= 0) submitted.splice(index, 1);
        else throw new Error(`Unknown task_id: ${targetId}`);
      } else if (index >= 0) {
        submitted[index] = { ...submitted[index], ...(action.changes || {}), task_id: targetId, id: targetId };
      } else throw new Error(`Unknown task_id: ${targetId}`);
    }
    const reconciled = reconcileTasks(tasksDoc.tasks || [], submitted, { now, weekId });
    diff = reconciled.diff;
    nextTasksDoc = { ...tasksDoc, schema_version: 2, tasks: reconciled.tasks };
    nextPlan = invalidatePlan(nextPlan, diff.affected_task_ids, { now }).plan;
  }

  if (weeklyActions.length) {
    const patch = Object.assign({}, ...weeklyActions.map((action) => action.changes || {}));
    nextWeeklyDoc = { ...weeklyDoc, current: { ...(weeklyDoc.current || {}), ...patch, week_id: weekId, updated_at: now } };
    const scheduleFields = new Set(["weekly_available_windows", "fixed_events", "routines", "flexible_activities", "temporary_constraints", "important_deadlines", "buffer_preference"]);
    if (Object.keys(patch).some((key) => scheduleFields.has(key))) nextPlan = invalidatePlan(nextPlan, [], { now, invalidateAllFuture: true }).plan;
  }

  if (stateActions.length) {
    const patch = Object.assign({}, ...stateActions.map((action) => action.changes || {}));
    const validUntil = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
    nextState = { ...nextState, ...patch, source: "user_self_report", reported_at: now, valid_until: validUntil, target_scope: "next_unstarted_session_today" };
  }

  if (taskActions.length || weeklyActions.length || stateActions.length) {
    await atomicWorkspaceJson(workspace, { "tasks.json": nextTasksDoc, "weekly_context.json": nextWeeklyDoc, "state.json": nextState, "plan.json": nextPlan });
  }
  const generated = result.request_plan_generation === true ? await generateDeepSeekPlan(workspace) : null;
  return { ...result, task_diff: diff, proposed_plan: generated?.plan || null, validation: generated?.validation || null };
}

async function callDeepSeek(messages) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("DeepSeek planning is not configured. Set DEEPSEEK_API_KEY before generating a plan.");
  const endpoint = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/chat/completions";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: process.env.DEEPSEEK_MODEL || "deepseek-chat", temperature: 0.2, response_format: { type: "json_object" }, messages }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body?.error?.message || `DeepSeek request failed (${response.status})`);
  return parseJsonObject(body?.choices?.[0]?.message?.content);
}

async function generateDeepSeekPlan(workspace) {
  const contextScript = path.join(skillRoot, "scripts", "build_planning_context.py");
  const validationScript = path.join(skillRoot, "scripts", "validate_plan.py");
  const promptRules = await fs.readFile(path.join(skillRoot, "references", "scheduling-prompt.md"), "utf8");
  const { stdout } = await execFileAsync("python3", [contextScript, workspace], { maxBuffer: 2_000_000 });
  const context = JSON.parse(stdout);
  let violations = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const proposal = await callDeepSeek([
      { role: "system", content: promptRules },
      { role: "user", content: JSON.stringify({ planning_context: context, validator_violations: violations, attempt }, null, 2) },
    ]);
    const currentPlan = await readWorkspaceJson(workspace, "plan.json", {});
    const proposedPlan = createProposedPlan(currentPlan, proposal, { weekId: context.week_id, now: new Date().toISOString() });
    await atomicJson(workspace, "plan.json", proposedPlan);
    const validationResult = await execFileAsync("python3", [validationScript, workspace], { maxBuffer: 1_000_000 });
    const validation = JSON.parse(validationResult.stdout);
    if (validation.valid) return { plan: proposedPlan.candidate, validation, attempts: attempt };
    violations = validation.violations || validation.errors || [];
  }
  const currentPlan = await readWorkspaceJson(workspace, "plan.json", {});
  currentPlan.candidate = null;
  await atomicJson(workspace, "plan.json", currentPlan);
  const error = new Error("The available time cannot fit every remaining task without breaking a hard constraint.");
  error.violations = violations;
  throw error;
}

function parseJsonObject(value) {
  const text = String(value || "").trim().replace(/^```json\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.sessions)) throw new Error("Planner returned an invalid plan object");
  return parsed;
}

async function readBody(request) {
  let raw = "";
  for await (const chunk of request) { raw += chunk; if (raw.length > 1_000_000) throw new Error("Request body too large"); }
  return JSON.parse(raw || "{}");
}

async function readAccounts() {
  await fs.mkdir(ACCOUNTS_ROOT, { recursive: true });
  try { return JSON.parse(await fs.readFile(path.join(ACCOUNTS_ROOT, "index.json"), "utf8")); } catch { return { accounts: [] }; }
}

async function writeAccounts(value) {
  await fs.mkdir(ACCOUNTS_ROOT, { recursive: true });
  const target = path.join(ACCOUNTS_ROOT, "index.json");
  const temporary = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporary, target);
}

async function passwordRecord(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, salt, 64);
  return { salt, hash: Buffer.from(derived).toString("hex") };
}

async function passwordMatches(password, account) {
  const derived = Buffer.from(await scryptAsync(password, account.password_salt, 64));
  const expected = Buffer.from(account.password_hash, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function sessionToken(userId) {
  const payload = Buffer.from(JSON.stringify({ user_id: userId, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 })).toString("base64url");
  const signature = createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function sessionUser(request) {
  const cookieName = "humanos_session=";
  const token = String(request.headers.cookie || "").split(";").map((item) => item.trim()).find((item) => item.startsWith(cookieName))?.slice(cookieName.length);
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
  const givenBuffer = Buffer.from(signature); const expectedBuffer = Buffer.from(expected);
  if (givenBuffer.length !== expectedBuffer.length || !timingSafeEqual(givenBuffer, expectedBuffer)) return null;
  try { const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); return parsed.exp > Date.now() ? parsed.user_id : null; } catch { return null; }
}

function setSession(response, token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader("set-cookie", `humanos_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}`);
}

function clearSession(response) {
  response.setHeader("set-cookie", "humanos_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
}

function json(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload), "cache-control": "no-store" });
  response.end(payload);
}

const server = http.createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/api/health") return json(response, 200, { ok: true, agent: "codex" });
    if (request.method === "POST" && request.url === "/api/auth/register") {
      const body = await readBody(request); const email = String(body.email || "").trim().toLowerCase(); const password = String(body.password || "");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(response, 400, { error: "invalid_email", message: "请输入有效邮箱" });
      if (password.length < 8 || password.length > 128) return json(response, 400, { error: "invalid_password", message: "密码需要 8–128 个字符" });
      const accounts = await readAccounts();
      if (accounts.accounts.some((account) => account.email === email)) return json(response, 409, { error: "email_exists", message: "该邮箱已注册" });
      const userId = randomUUID(); const passwordData = await passwordRecord(password); const createdAt = new Date().toISOString();
      accounts.accounts.push({ user_id: userId, email, password_salt: passwordData.salt, password_hash: passwordData.hash, created_at: createdAt });
      await writeAccounts(accounts); const workspace = workspaceFor(userId); await ensureWorkspace(workspace, userId);
      setSession(response, sessionToken(userId));
      return json(response, 201, { user: { user_id: userId, email }, snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/auth/login") {
      const body = await readBody(request); const email = String(body.email || "").trim().toLowerCase(); const password = String(body.password || "");
      const accounts = await readAccounts(); const account = accounts.accounts.find((item) => item.email === email);
      if (!account || !(await passwordMatches(password, account))) return json(response, 401, { error: "invalid_credentials", message: "邮箱或密码不正确" });
      setSession(response, sessionToken(account.user_id)); const workspace = workspaceFor(account.user_id);
      return json(response, 200, { user: { user_id: account.user_id, email }, snapshot: await snapshot(workspace, account.user_id) });
    }
    if (request.method === "POST" && request.url === "/api/auth/logout") { clearSession(response); return json(response, 200, { logged_out: true }); }
    const userId = sessionUser(request);
    if (!userId) return json(response, 401, { error: "authentication_required", message: "请先登录" });
    const workspace = workspaceFor(userId);
    if (request.method === "GET" && request.url === "/api/auth/session") {
      const accounts = await readAccounts(); const account = accounts.accounts.find((item) => item.user_id === userId);
      return account ? json(response, 200, { user: { user_id: userId, email: account.email } }) : json(response, 401, { error: "account_not_found" });
    }
    if (request.method === "GET" && request.url === "/api/snapshot") return json(response, 200, { snapshot: await snapshot(workspace, userId) });
    if (request.method === "GET" && request.url === "/api/conversation") {
      await ensureWorkspace(workspace, userId); const lines = (await fs.readFile(path.join(workspace, "conversation.jsonl"), "utf8")).trim().split("\n").filter(Boolean).slice(-100);
      return json(response, 200, { turns: lines.map((line) => JSON.parse(line)) });
    }
    if (request.method === "GET" && request.url?.startsWith("/api/jobs")) {
      const id = new URL(request.url, "http://localhost").searchParams.get("id"); const job = id ? jobs.get(id) : null;
      return job && job.user_id === userId ? json(response, 200, { job: { ...job, user_id: undefined } }) : json(response, 404, { error: "job_not_found" });
    }
    if (request.method === "POST" && request.url === "/api/chat") {
      const body = await readBody(request); if (typeof body.message !== "string" || !body.message.trim()) return json(response, 400, { error: "message_required" });
      const idempotencyKey = String(request.headers["idempotency-key"] || body.request_id || "").trim();
      const cacheKey = idempotencyKey ? `${userId}:${idempotencyKey}` : null;
      if (cacheKey && requestKeys.has(cacheKey)) return json(response, 202, { job: { id: requestKeys.get(cacheKey), status: jobs.get(requestKeys.get(cacheKey))?.status || "running" }, duplicate: true });
      const id = randomUUID(); if (cacheKey) requestKeys.set(cacheKey, id);
      await appendJsonl(workspace, userId, "conversation.jsonl", { timestamp: new Date().toISOString(), job_id: id, request_id: idempotencyKey || null, role: "user", content: body.message.trim() });
      jobs.set(id, { id, user_id: userId, status: "running", created_at: new Date().toISOString() });
      runCodex(body.message.trim(), workspace).then(async (result) => {
        const applied = await withWorkspaceLock(workspace, () => applyAgentResult(workspace, result));
        await appendJsonl(workspace, userId, "conversation.jsonl", { timestamp: new Date().toISOString(), job_id: id, role: "assistant", content: applied.message || applied.user_message || "已更新你的个人空间。", response: applied });
        jobs.set(id, { id, user_id: userId, status: "completed", response: applied, snapshot: await snapshot(workspace, userId) });
      }).catch((error) => { console.error(`[codex-job:${id}]`, error); jobs.set(id, { id, user_id: userId, status: "failed", message: error instanceof Error ? error.message : "Codex failed", violations: error?.violations || [] }); });
      return json(response, 202, { job: { id, status: "running" } });
    }
    if (request.method === "POST" && request.url === "/api/state-checkin") {
      const body = await readBody(request); const numeric = (name, max = 7) => body[name] === null || body[name] === undefined || body[name] === "" ? null : Math.max(1, Math.min(max, Number(body[name]))); const now = new Date(); const validUntil = new Date(now.getTime() + 6 * 60 * 60 * 1000); const localDate = String(body.local_date || now.toISOString().slice(0, 10));
      const state = { reported_at: now.toISOString(), valid_until: validUntil.toISOString(), source: "user_self_report", focus: numeric("focus"), energy: numeric("energy"), stress: numeric("stress"), emotion: String(body.emotion || body.mood || ""), readiness: numeric("readiness"), attention_residue: numeric("attention_residue"), daily_note: String(body.daily_note || body.free_text || ""), target_scope: "next_unstarted_session_today", last_daily_checkin_date: localDate };
      await atomicJson(workspace, "state.json", state); await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: now.toISOString(), type: "state_checkin", payload: state }); return json(response, 200, { state, snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/state-checkin/dismiss") {
      const body = await readBody(request); const state = await readWorkspaceJson(workspace, "state.json", {}); state.last_daily_checkin_date = String(body.local_date || new Date().toISOString().slice(0, 10)); state.last_checkin_action = body.action === "keep_plan" ? "keep_plan" : "not_now"; await atomicJson(workspace, "state.json", state); return json(response, 200, { snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/tasks/reconcile") {
      const body = await readBody(request);
      if (!Array.isArray(body.tasks)) return json(response, 400, { error: "tasks_required", message: "Tasks must be an array" });
      return await withWorkspaceLock(workspace, async () => {
        const now = new Date().toISOString(); const weekId = String(body.week_id || mondayWeekId(now));
        const tasksDoc = await readWorkspaceJson(workspace, "tasks.json", { tasks: [] }); const planDoc = await readWorkspaceJson(workspace, "plan.json", {});
        let reconciled;
        try { reconciled = reconcileTasks(tasksDoc.tasks || [], body.tasks, { now, weekId }); }
        catch (error) { return json(response, 409, { error: "task_reconciliation_failed", message: error.message }); }
        const invalidated = invalidatePlan(planDoc, reconciled.diff.affected_task_ids, { now });
        await atomicWorkspaceJson(workspace, { "tasks.json": { ...tasksDoc, tasks: reconciled.tasks }, "plan.json": invalidated.plan });
        await appendJsonl(workspace, userId, "history.jsonl", { timestamp: now, type: "tasks_reconciled", raw_input: body, interpretation: reconciled.diff, updated_files: ["tasks.json", "plan.json"] });
        return json(response, 200, { message: reconciled.diff.affected_task_ids.length ? "Your task information changed. The current plan needs an update." : "Task details saved.", diff: reconciled.diff, released_future_slots: invalidated.removed_slots.length, snapshot: await snapshot(workspace, userId) });
      });
    }
    if (request.method === "POST" && request.url === "/api/plans/generate") {
      try {
        const generated = await withWorkspaceLock(workspace, () => generateDeepSeekPlan(workspace));
        await appendJsonl(workspace, userId, "history.jsonl", { timestamp: new Date().toISOString(), type: "plan_proposed", plan_revision: generated.plan.plan_revision, attempts: generated.attempts, updated_files: ["plan.json"] });
        return json(response, 201, { message: "Draft plan ready for review.", ...generated, snapshot: await snapshot(workspace, userId) });
      } catch (error) {
        return json(response, error.violations ? 422 : 503, { error: "plan_generation_failed", message: error.message, violations: error.violations || [] });
      }
    }
    if (request.method === "POST" && request.url === "/api/plans/confirm") {
      const body = await readBody(request);
      return await withWorkspaceLock(workspace, async () => {
        const planDoc = await readWorkspaceJson(workspace, "plan.json", {}); const previous = structuredClone(planDoc);
        try {
          const confirmed = confirmProposedPlan(planDoc, body.plan_revision, { now: new Date().toISOString() }); await atomicJson(workspace, "plan.json", confirmed);
          const validationScript = path.join(skillRoot, "scripts", "validate_plan.py"); const validation = JSON.parse((await execFileAsync("python3", [validationScript, workspace, "--active"], { maxBuffer: 1_000_000 })).stdout);
          if (!validation.valid) { await atomicJson(workspace, "plan.json", previous); return json(response, 409, { error: "invalid_plan", message: "The draft still contains a hard-constraint conflict.", violations: validation.violations }); }
          await appendJsonl(workspace, userId, "history.jsonl", { timestamp: new Date().toISOString(), type: "plan_confirmed", plan_revision: confirmed.active_plan_revision, updated_files: ["plan.json"] });
          return json(response, 200, { message: "Plan added to calendar.", snapshot: await snapshot(workspace, userId) });
        } catch (error) { return json(response, 409, { error: "plan_confirmation_failed", message: error.message }); }
      });
    }
    if (request.method === "POST" && request.url === "/api/plans/cancel") {
      const planDoc = cancelProposedPlan(await readWorkspaceJson(workspace, "plan.json", {})); await atomicJson(workspace, "plan.json", planDoc); return json(response, 200, { message: "Draft changes cancelled.", snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/week/rollover") {
      const body = await readBody(request); const newWeekId = String(body.week_id || mondayWeekId());
      return await withWorkspaceLock(workspace, async () => {
        const weeklyContext = await readWorkspaceJson(workspace, "weekly_context.json", { current: null, history: [] }); const tasksDoc = await readWorkspaceJson(workspace, "tasks.json", { tasks: [] }); const planDoc = await readWorkspaceJson(workspace, "plan.json", {}); const state = await readWorkspaceJson(workspace, "state.json", {});
        const rolled = rolloverWeek({ weeklyContext, tasks: tasksDoc.tasks || [], plan: planDoc }, { newWeekId, carryTaskIds: body.carry_task_ids || [], useLastWeek: body.use_last_week !== false, now: new Date().toISOString() });
        const resetState = { ...state, reported_at: null, valid_until: null, source: "default", focus: null, energy: null, stress: null, emotion: "", readiness: null, attention_residue: null, daily_note: "", last_daily_checkin_date: null };
        await atomicWorkspaceJson(workspace, { "weekly_context.json": rolled.weeklyContext, "tasks.json": { ...tasksDoc, tasks: rolled.tasks }, "plan.json": rolled.plan, "state.json": resetState });
        return json(response, 200, { message: "New week created. Review your available time, unfinished tasks, fixed events, and weekly goal.", snapshot: await snapshot(workspace, userId) });
      });
    }
    if (request.method === "POST" && request.url === "/api/onboarding") {
      const body = await readBody(request); const displayName = String(body.display_name || "").trim(); const timezone = String(body.timezone || "Asia/Shanghai").trim();
      if (!displayName) return json(response, 400, { error: "display_name_required", message: "请填写你希望使用的名字" });
      if (displayName.length > 60) return json(response, 400, { error: "display_name_too_long", message: "名字请控制在 60 个字符以内" });
      try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); } catch { return json(response, 400, { error: "invalid_timezone", message: "时区格式无效" }); }
      await ensureWorkspace(workspace, userId); const now = new Date().toISOString(); const currentIdentity = JSON.parse(await fs.readFile(path.join(workspace, "identity.json"), "utf8")); const currentProfile = JSON.parse(await fs.readFile(path.join(workspace, "profile.json"), "utf8"));
      const rawUserInput = { display_name: displayName, timezone, primary_goal: String(body.primary_goal || "").trim(), work_style: String(body.work_style || "").trim(), planning_preference: String(body.planning_preference || "balanced").trim() };
      const identity = { ...currentIdentity, display_name: displayName, timezone, created_at: currentIdentity.created_at || now, onboarding_status: "active" }; const profile = { ...currentProfile, raw_user_input: { ...(currentProfile.raw_user_input || {}), onboarding: rawUserInput }, structured_profile: { ...(currentProfile.structured_profile || {}), primary_goal: rawUserInput.primary_goal, work_style: rawUserInput.work_style, planning_preference: rawUserInput.planning_preference }, updated_at: now };
      await atomicJson(workspace, "identity.json", identity); await atomicJson(workspace, "profile.json", profile); await appendJsonl(workspace, userId, "history.jsonl", { timestamp: now, type: "onboarding_completed", raw_input: rawUserInput, interpretation: "Created the bound user's initial identity and planning profile.", updated_files: ["identity.json", "profile.json"] });
      return json(response, 201, { message: `欢迎你，${displayName}。你的 HumanOS 已建立。`, snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/focus") {
      const body = await readBody(request); const action = String(body.action || ""); const now = new Date();
      await ensureWorkspace(workspace, userId);
      const execution = JSON.parse(await fs.readFile(path.join(workspace, "execution.json"), "utf8"));
      const tasksDoc = JSON.parse(await fs.readFile(path.join(workspace, "tasks.json"), "utf8"));
      let planDoc = await readWorkspaceJson(workspace, "plan.json", {}); let planUpdateRequired = false;
      if (action === "start") {
        if (execution.current?.status === "running") return json(response, 409, { error: "focus_already_running", message: "已有一个专注会话正在进行" });
        const taskId = String(body.task_id || ""); const task = tasksDoc.tasks.find((item) => String(item.id || item.task_id) === taskId);
        if (!task) return json(response, 404, { error: "task_not_found", message: "请选择一个真实任务" });
        execution.current = { session_id: randomUUID(), task_id: taskId, title: task.title, status: "running", started_at: now.toISOString(), resumed_at: now.toISOString(), elapsed_seconds: 0, accounted_minutes: 0, planned_minutes: Math.max(5, Math.min(240, Number(body.planned_minutes) || 25)), context_dump: task.context_dump || { reason: "", progress: "", next_step: String(task.next_step || task.next_action || "") }, re_entry_cue: String(task.next_step || task.next_action || "") };
        task.status = "Ready"; task.updated_at = now.toISOString();
      } else if (action === "pause" && execution.current?.status === "running") {
        const resumed = new Date(execution.current.resumed_at || execution.current.started_at).getTime(); execution.current.elapsed_seconds = Number(execution.current.elapsed_seconds || 0) + Math.max(0, Math.floor((now.getTime() - resumed) / 1000)); execution.current.status = "paused"; execution.current.paused_at = now.toISOString();
        const contextDump = { reason: String(body.reason || "Interrupted"), progress: String(body.progress || ""), next_step: String(body.next_step || body.re_entry_cue || execution.current.re_entry_cue || "") };
        execution.current.context_dump = contextDump; execution.current.re_entry_cue = contextDump.next_step; execution.feedback ||= { task: [], current_state: [], recommendation: [] }; execution.feedback.recommendation ||= []; execution.interruptions.push({ session_id: execution.current.session_id, task_id: execution.current.task_id, timestamp: now.toISOString(), ...contextDump, recommendation: String(body.recommendation || ""), recommendation_feedback: String(body.recommendation_feedback || "") }); execution.feedback.recommendation.push({ session_id: execution.current.session_id, task_id: execution.current.task_id, timestamp: now.toISOString(), recommendation: String(body.recommendation || ""), response: String(body.recommendation_feedback || "") });
        const task = tasksDoc.tasks.find((item) => String(item.id || item.task_id) === execution.current.task_id); if (task) { const actualMinutes = Math.floor(Number(execution.current.elapsed_seconds || 0) / 60); const newlyAccounted = Math.max(0, actualMinutes - Number(execution.current.accounted_minutes || 0)); execution.current.accounted_minutes = actualMinutes; task.status = "Paused"; task.context_dump = contextDump; task.next_step = contextDump.next_step; task.accumulated_actual_minutes = Number(task.accumulated_actual_minutes || 0) + newlyAccounted; task.remaining_duration_minutes = Math.max(0, Number(task.estimated_minutes || task.total_work_minutes || 0) - task.accumulated_actual_minutes); task.updated_at = now.toISOString(); }
        planDoc = invalidatePlan(planDoc, [execution.current.task_id], { now: now.toISOString() }).plan; planUpdateRequired = true;
      } else if (action === "resume" && execution.current?.status === "paused") {
        execution.current.status = "running"; execution.current.resumed_at = now.toISOString(); delete execution.current.paused_at; const task = tasksDoc.tasks.find((item) => String(item.id || item.task_id) === execution.current.task_id); if (task) { task.status = "Ready"; task.updated_at = now.toISOString(); } planUpdateRequired = true;
      } else if (action === "complete" && execution.current) {
        if (execution.current.status === "running") { const resumed = new Date(execution.current.resumed_at || execution.current.started_at).getTime(); execution.current.elapsed_seconds = Number(execution.current.elapsed_seconds || 0) + Math.max(0, Math.floor((now.getTime() - resumed) / 1000)); }
        const completed = { ...execution.current, status: "completed", completed_at: now.toISOString() }; execution.sessions.push(completed); execution.current = null;
        const task = tasksDoc.tasks.find((item) => String(item.id || item.task_id) === completed.task_id); if (task) { const sessionMinutes = Math.floor(Number(completed.elapsed_seconds || 0) / 60); const newlyAccounted = Math.max(0, sessionMinutes - Number(completed.accounted_minutes || 0)); completed.accounted_minutes = sessionMinutes; task.accumulated_actual_minutes = Number(task.accumulated_actual_minutes || 0) + newlyAccounted; task.remaining_duration_minutes = Math.max(0, Number(task.estimated_minutes || task.total_work_minutes || 0) - task.accumulated_actual_minutes); if (body.complete_task === true) { task.status = "Completed"; task.progress = 100; task.remaining_duration_minutes = 0; } else if (task.status === "Paused") task.status = "Ready"; task.updated_at = now.toISOString(); }
        planDoc = invalidatePlan(planDoc, [completed.task_id], { now: now.toISOString() }).plan; planUpdateRequired = true;
      } else return json(response, 400, { error: "invalid_focus_transition", message: "当前专注状态不支持该操作" });
      await atomicWorkspaceJson(workspace, { "execution.json": execution, "tasks.json": tasksDoc, "plan.json": planDoc }); await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: now.toISOString(), type: `focus_${action}`, payload: { task_id: body.task_id || execution.current?.task_id || null } });
      return json(response, 200, { execution, plan_update_required: planUpdateRequired, snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/profile") {
      const body = await readBody(request); await ensureWorkspace(workspace, userId); const now = new Date().toISOString();
      const identity = JSON.parse(await fs.readFile(path.join(workspace, "identity.json"), "utf8")); const profile = JSON.parse(await fs.readFile(path.join(workspace, "profile.json"), "utf8"));
      const displayName = String(body.display_name || "").trim(); const timezone = String(body.timezone || identity.timezone || "Asia/Shanghai").trim();
      if (!displayName || displayName.length > 60) return json(response, 400, { error: "invalid_display_name", message: "请填写 1–60 个字符的名字" });
      try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); } catch { return json(response, 400, { error: "invalid_timezone", message: "时区格式无效" }); }
      const rawUpdate = { display_name: displayName, timezone, primary_goal: String(body.primary_goal || "").trim(), work_style: String(body.work_style || "").trim(), planning_preference: String(body.planning_preference || "balanced").trim() };
      identity.display_name = displayName; identity.timezone = timezone; profile.raw_user_input = { ...(profile.raw_user_input || {}), profile_update: rawUpdate }; profile.structured_profile = { ...(profile.structured_profile || {}), primary_goal: rawUpdate.primary_goal, work_style: rawUpdate.work_style, planning_preference: rawUpdate.planning_preference }; profile.updated_at = now;
      await atomicJson(workspace, "identity.json", identity); await atomicJson(workspace, "profile.json", profile); await appendJsonl(workspace, userId, "history.jsonl", { timestamp: now, type: "profile_updated", raw_input: rawUpdate, interpretation: "Updated self-reported profile fields.", updated_files: ["identity.json", "profile.json"] });
      return json(response, 200, { message: "个人信息已保存", snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/calendar/move") {
      const body = await readBody(request); const sessionId = String(body.session_id || ""); const targetDate = String(body.target_date || ""); const now = new Date().toISOString();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) return json(response, 400, { error: "invalid_target_date", message: "目标日期无效" });
      await ensureWorkspace(workspace, userId); const planDoc = normalizePlanDocument(JSON.parse(await fs.readFile(path.join(workspace, "plan.json"), "utf8"))); const previous = structuredClone(planDoc); const source = planDoc.candidate || planDoc.active;
      if (!source) return json(response, 404, { error: "plan_not_found", message: "当前没有可移动的计划" });
      const working = structuredClone(source); const session = working.sessions?.find((item) => String(item.session_id) === sessionId);
      if (!session) return json(response, 404, { error: "session_not_found", message: "未找到该日历任务" });
      await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: now, type: "calendar_drag", payload: { session_id: sessionId, from: session.start, target_date: targetDate } });
      const sourceDate = String(session.start).slice(0, 10); const dayDelta = Math.round((Date.parse(`${targetDate}T00:00:00Z`) - Date.parse(`${sourceDate}T00:00:00Z`)) / 86400000); const shiftDate = (value) => { const dateKey = String(value).slice(0, 10); const shifted = new Date(`${dateKey}T00:00:00Z`); shifted.setUTCDate(shifted.getUTCDate() + dayDelta); return `${shifted.toISOString().slice(0, 10)}${String(value).slice(10)}`; };
      session.start = shiftDate(session.start_at || session.start); session.end = shiftDate(session.end_at || session.end); session.start_at = session.start; session.end_at = session.end; session.reason = `用户将任务拖动到 ${targetDate}`; working.rationale = "已根据你的日历拖动生成候选计划；已生效计划保持不变。"; working.generated_at = now;
      const revised = createProposedPlan({ ...planDoc, candidate: null }, working, { now, weekId: working.week_id || mondayWeekId(session.start) }); planDoc.candidate = revised.candidate; planDoc.next_plan_revision = revised.next_plan_revision;
      await atomicJson(workspace, "plan.json", planDoc); const validationScript = path.join(skillRoot, "scripts", "validate_plan.py"); const { stdout } = await execFileAsync("python3", [validationScript, workspace], { maxBuffer: 1_000_000 }); const validation = JSON.parse(stdout);
      if (!validation.valid) { await atomicJson(workspace, "plan.json", previous); return json(response, 409, { error: "invalid_plan", message: validation.violations.map((item) => item.message).join("；"), violations: validation.violations }); }
      await appendJsonl(workspace, userId, "history.jsonl", { timestamp: now, type: "calendar_session_moved", raw_input: body, interpretation: { session_id: sessionId, target_date: targetDate }, updated_files: ["plan.json"] });
      return json(response, 200, { message: "已生成待确认的日历调整", requires_confirmation: true, snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/behavior") { const body = await readBody(request); if (typeof body.type !== "string" || !body.type.trim()) return json(response, 400, { error: "event_type_required" }); await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: new Date().toISOString(), type: body.type.trim(), payload: body.payload || {} }); return json(response, 201, { saved: true }); }
    json(response, 404, { error: "not_found" });
  } catch (error) { json(response, 500, { error: "runtime_failed", message: error instanceof Error ? error.message : "Unknown error" }); }
});

server.listen(PORT, "127.0.0.1", () => console.log(`HumanOS runtime listening on ${PORT}`));
