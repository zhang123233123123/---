import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const ROOT = process.env.HUMANOS_ROOT || "/root/humanos-app";
const PORT = Number(process.env.PORT || 8787);
const SESSION_SECRET = process.env.HUMANOS_SESSION_SECRET || randomBytes(32).toString("hex");
const ACCOUNTS_ROOT = path.join(ROOT, "accounts");
const USERS_ROOT = path.join(ROOT, "data", "users");
const skillRoot = path.join(ROOT, "skills", "humanos-personal-agent");
const jobs = new Map();
const execFileAsync = promisify(execFile);
const scryptAsync = promisify(scrypt);

if (!process.env.HUMANOS_SESSION_SECRET) console.warn("HUMANOS_SESSION_SECRET is unset; sessions will reset when the runtime restarts.");

function workspaceFor(userId) {
  if (!/^[a-f0-9-]{36}$/.test(userId)) throw new Error("Invalid bound user ID");
  return path.join(USERS_ROOT, userId);
}

function defaultsFor(userId) {
  return {
    identity: { user_id: userId, display_name: "", timezone: "Asia/Shanghai", created_at: null, onboarding_status: "not_started" },
    profile: { raw_user_input: {}, structured_profile: {}, work_rhythm: {}, confirmed_preferences: [], candidate_observations: [], updated_at: null },
    state: { reported_at: null, valid_until: null, source: "default", energy: null, focus: null, focus_difficulty: null, fatigue: null, stress: null, available_minutes: null, environment: "", free_text: "" },
    tasks: { tasks: [] }, plan: { candidate: null, active: null, history: [] },
    execution: { current: null, sessions: [], interruptions: [] },
    memory: { candidate_observations: [], confirmed_patterns: [], rejected_patterns: [] },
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
    const prompt = `Use the humanos-personal-agent skill.\nCURRENT_USER_WORKSPACE=${workspace}\nDETERMINISTIC_PLANNING_CONTEXT=${context.trim()}\nThe user said:\n${message}\nUse the complete planning context, including every open task, active session, confirmed preference and fresh self-reported state. If the state is stale and energy affects the decision, ask for a check-in instead of guessing. Update only appropriate files inside CURRENT_USER_WORKSPACE. Planning changes must remain candidate until explicit confirmation. Return JSON following the skill response contract.`;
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
      const id = randomUUID(); await appendJsonl(workspace, userId, "conversation.jsonl", { timestamp: new Date().toISOString(), job_id: id, role: "user", content: body.message.trim() });
      jobs.set(id, { id, user_id: userId, status: "running", created_at: new Date().toISOString() });
      runCodex(body.message.trim(), workspace).then(async (result) => { await appendJsonl(workspace, userId, "conversation.jsonl", { timestamp: new Date().toISOString(), job_id: id, role: "assistant", content: result.message || result.user_message || "已更新你的个人空间。", response: result }); jobs.set(id, { id, user_id: userId, status: "completed", response: result, snapshot: await snapshot(workspace, userId) }); }).catch((error) => { console.error(`[codex-job:${id}]`, error); jobs.set(id, { id, user_id: userId, status: "failed", message: error instanceof Error ? error.message : "Codex failed" }); });
      return json(response, 202, { job: { id, status: "running" } });
    }
    if (request.method === "POST" && request.url === "/api/state-checkin") {
      const body = await readBody(request); const numeric = (name, max) => body[name] === null || body[name] === undefined || body[name] === "" ? null : Math.max(0, Math.min(max, Number(body[name]))); const now = new Date(); const validUntil = new Date(now.getTime() + 6 * 60 * 60 * 1000);
      const state = { reported_at: now.toISOString(), valid_until: validUntil.toISOString(), source: "user_self_report", energy: numeric("energy", 100), focus: numeric("focus", 10), focus_difficulty: numeric("focus_difficulty", 10), fatigue: numeric("fatigue", 10), stress: numeric("stress", 10), available_minutes: numeric("available_minutes", 1440), environment: String(body.environment || ""), free_text: String(body.free_text || "") };
      await atomicJson(workspace, "state.json", state); await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: now.toISOString(), type: "state_checkin", payload: state }); return json(response, 200, { state, snapshot: await snapshot(workspace, userId) });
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
      if (action === "start") {
        if (execution.current?.status === "running") return json(response, 409, { error: "focus_already_running", message: "已有一个专注会话正在进行" });
        const taskId = String(body.task_id || ""); const task = tasksDoc.tasks.find((item) => String(item.id || item.task_id) === taskId);
        if (!task) return json(response, 404, { error: "task_not_found", message: "请选择一个真实任务" });
        execution.current = { session_id: randomUUID(), task_id: taskId, title: task.title, status: "running", started_at: now.toISOString(), resumed_at: now.toISOString(), elapsed_seconds: 0, planned_minutes: Math.max(5, Math.min(240, Number(body.planned_minutes) || 25)), re_entry_cue: String(task.next_action || "") };
      } else if (action === "pause" && execution.current?.status === "running") {
        const resumed = new Date(execution.current.resumed_at || execution.current.started_at).getTime(); execution.current.elapsed_seconds = Number(execution.current.elapsed_seconds || 0) + Math.max(0, Math.floor((now.getTime() - resumed) / 1000)); execution.current.status = "paused"; execution.current.paused_at = now.toISOString(); execution.current.re_entry_cue = String(body.re_entry_cue || execution.current.re_entry_cue || ""); execution.interruptions.push({ session_id: execution.current.session_id, task_id: execution.current.task_id, timestamp: now.toISOString(), reason: String(body.reason || "user_paused"), re_entry_cue: execution.current.re_entry_cue });
      } else if (action === "resume" && execution.current?.status === "paused") {
        execution.current.status = "running"; execution.current.resumed_at = now.toISOString(); delete execution.current.paused_at;
      } else if (action === "complete" && execution.current) {
        if (execution.current.status === "running") { const resumed = new Date(execution.current.resumed_at || execution.current.started_at).getTime(); execution.current.elapsed_seconds = Number(execution.current.elapsed_seconds || 0) + Math.max(0, Math.floor((now.getTime() - resumed) / 1000)); }
        const completed = { ...execution.current, status: "completed", completed_at: now.toISOString() }; execution.sessions.push(completed); execution.current = null;
        const task = tasksDoc.tasks.find((item) => String(item.id || item.task_id) === completed.task_id); if (task && body.complete_task === true) { task.status = "completed"; task.progress = 100; task.updated_at = now.toISOString(); }
        await atomicJson(workspace, "tasks.json", tasksDoc);
      } else return json(response, 400, { error: "invalid_focus_transition", message: "当前专注状态不支持该操作" });
      await atomicJson(workspace, "execution.json", execution); await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: now.toISOString(), type: `focus_${action}`, payload: { task_id: body.task_id || execution.current?.task_id || null } });
      return json(response, 200, { execution, snapshot: await snapshot(workspace, userId) });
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
      await ensureWorkspace(workspace, userId); const planDoc = JSON.parse(await fs.readFile(path.join(workspace, "plan.json"), "utf8")); const previous = structuredClone(planDoc); const source = planDoc.candidate || planDoc.active;
      if (!source) return json(response, 404, { error: "plan_not_found", message: "当前没有可移动的计划" });
      const candidate = structuredClone(planDoc.candidate || { ...source, status: "candidate", version: Number(source.version || 0) + 1, generated_at: now, confirmed_at: null }); const session = candidate.sessions?.find((item) => String(item.session_id) === sessionId);
      if (!session) return json(response, 404, { error: "session_not_found", message: "未找到该日历任务" });
      await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: now, type: "calendar_drag", payload: { session_id: sessionId, from: session.start, target_date: targetDate } });
      const sourceDate = String(session.start).slice(0, 10); const dayDelta = Math.round((Date.parse(`${targetDate}T00:00:00Z`) - Date.parse(`${sourceDate}T00:00:00Z`)) / 86400000); const shiftDate = (value) => { const dateKey = String(value).slice(0, 10); const shifted = new Date(`${dateKey}T00:00:00Z`); shifted.setUTCDate(shifted.getUTCDate() + dayDelta); return `${shifted.toISOString().slice(0, 10)}${String(value).slice(10)}`; };
      session.start = shiftDate(session.start); session.end = shiftDate(session.end); session.reason = `用户将任务拖动到 ${targetDate}`; candidate.rationale = "已根据你的日历拖动生成候选计划；已生效计划保持不变。"; candidate.generated_at = now; planDoc.candidate = candidate;
      await atomicJson(workspace, "plan.json", planDoc); const validationScript = path.join(skillRoot, "scripts", "validate_plan.py"); const { stdout } = await execFileAsync("python3", [validationScript, workspace], { maxBuffer: 1_000_000 }); const validation = JSON.parse(stdout);
      if (!validation.valid) { await atomicJson(workspace, "plan.json", previous); return json(response, 409, { error: "invalid_plan", message: validation.errors.join("；") }); }
      await appendJsonl(workspace, userId, "history.jsonl", { timestamp: now, type: "calendar_session_moved", raw_input: body, interpretation: { session_id: sessionId, target_date: targetDate }, updated_files: ["plan.json"] });
      return json(response, 200, { message: "已生成待确认的日历调整", requires_confirmation: true, snapshot: await snapshot(workspace, userId) });
    }
    if (request.method === "POST" && request.url === "/api/behavior") { const body = await readBody(request); if (typeof body.type !== "string" || !body.type.trim()) return json(response, 400, { error: "event_type_required" }); await appendJsonl(workspace, userId, "behavior.jsonl", { timestamp: new Date().toISOString(), type: body.type.trim(), payload: body.payload || {} }); return json(response, 201, { saved: true }); }
    json(response, 404, { error: "not_found" });
  } catch (error) { json(response, 500, { error: "runtime_failed", message: error instanceof Error ? error.message : "Unknown error" }); }
});

server.listen(PORT, "127.0.0.1", () => console.log(`HumanOS runtime listening on ${PORT}`));
