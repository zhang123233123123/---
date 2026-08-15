"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";

type Message = { from: "os" | "you"; body: string };
type Task = Record<string, unknown> & { id?: string; task_id?: string; title?: string; status?: string };
type Session = Record<string, unknown> & { session_id?: string; task_id?: string; title?: string; start?: string; end?: string; start_at?: string; end_at?: string; status?: string };
type Plan = Record<string, unknown> & { sessions?: Session[]; rationale?: string; status?: string; plan_status?: string; plan_revision?: number };
type Snapshot = {
  identity?: Record<string, unknown>;
  profile?: Record<string, unknown>;
  state?: Record<string, unknown>;
  weekly_context?: { current?: Record<string, unknown>; history?: Record<string, unknown>[] };
  tasks?: { tasks?: Task[] };
  plan?: { candidate?: Plan | null; active?: Plan | null; history?: Plan[]; active_plan_revision?: number | null };
  execution?: { current?: Record<string, unknown> | null; sessions?: Record<string, unknown>[]; interruptions?: Record<string, unknown>[] };
};
type MobilePanel = "chat" | "calendar" | "tasks";
type WorkspaceView = "workspace" | "focus" | "profile";
type OnboardingData = { display_name: string; timezone: string; primary_goal: string; work_style: string; planning_preference: string };
type AuthUser = { user_id: string; email: string };
type WeeklyTaskDraft = { task_id?: string; title: string; deadline: string; deadline_time: string; total_work_minutes: string; priority: string; expected_difficulty: string };

const initialMessage = "早上好。我已经准备好和你一起安排今天。你想先处理哪件事？";

export default function Home() {
  const [booted, setBooted] = useState(false);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [messages, setMessages] = useState<Message[]>([{ from: "os", body: initialMessage }]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>("chat");
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>("workspace");
  const [weeklySetupOpen, setWeeklySetupOpen] = useState(false);
  const [weeklyTasks, setWeeklyTasks] = useState<WeeklyTaskDraft[]>([]);
  const [checkinOpen, setCheckinOpen] = useState(false);
  const [checkin, setCheckin] = useState({ focus: "", energy: "", stress: "", emotion: "", daily_note: "" });
  const [onboarding, setOnboarding] = useState<OnboardingData>({ display_name: "", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai", primary_goal: "", work_style: "", planning_preference: "balanced" });

  async function loadSnapshot() {
    setLoading(true);
    try {
      const session = await fetch("/api/auth/session", { cache: "no-store" });
      if (session.status === 401) { setAuthUser(null); setSnapshot(null); setError(""); return; }
      if (!session.ok) throw new Error("无法检查登录状态");
      setAuthUser((await session.json()).user);
      const [response, conversation] = await Promise.all([fetch("/api/snapshot", { cache: "no-store" }), fetch("/api/conversation", { cache: "no-store" })]);
      if (!response.ok) throw new Error("无法读取个人空间");
      const body = await response.json();
      setSnapshot(body.snapshot);
      if (conversation.ok) {
        const turns = (await conversation.json()).turns || [];
        if (turns.length) setMessages(turns.map((turn: Record<string, unknown>) => ({ from: turn.role === "user" ? "you" : "os", body: String(turn.content || "") })));
      }
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "连接失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => void loadSnapshot(), 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (snapshot?.identity?.onboarding_status !== "active") return;
    const today = localDateKey(new Date());
    if (snapshot?.state?.last_daily_checkin_date !== today) setCheckinOpen(true);
  }, [snapshot?.identity?.onboarding_status, snapshot?.state?.last_daily_checkin_date]);

  const allTasks = snapshot?.tasks?.tasks || [];
  const displayedWeekId = String(snapshot?.weekly_context?.current?.week_id || localWeekId());
  const tasks = allTasks.filter((task) => !task.removed_from_week && String(task.week_id || displayedWeekId) === displayedWeekId && !["completed", "Completed", "archived", "Archived"].includes(String(task.status)));
  const candidate = snapshot?.plan?.candidate || null;
  const active = snapshot?.plan?.active || null;
  const selectedTask = tasks.find((task) => taskKey(task) === selectedTaskId) || tasks[0] || null;
  const needsWeekRollover = Boolean(snapshot?.weekly_context?.current?.week_id && snapshot.weekly_context.current.week_id !== localWeekId());
  const unfinishedTasks = tasks;

  async function submitMessage(raw: string) {
    const message = raw.trim();
    if (!message || sending) return;
    setMessages((items) => [...items, { from: "you", body: message }]);
    setInput("");
    setSending(true);
    setError("");
    try {
      const requestId = crypto.randomUUID();
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": requestId },
        body: JSON.stringify({ message, request_id: requestId }),
      });
      const accepted = await response.json();
      if (!response.ok) throw new Error(accepted.message || "Codex 暂时没有回应");
      let job = accepted.job;
      for (let attempt = 0; attempt < 90 && job?.status === "running"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const status = await fetch(`/api/jobs?id=${encodeURIComponent(job.id)}`, { cache: "no-store" });
        if (!status.ok) throw new Error("无法读取 Codex 任务状态");
        job = (await status.json()).job;
      }
      if (job?.status !== "completed") throw new Error(job?.message || "Codex 处理超时");
      setSnapshot(job.snapshot);
      setMessages((items) => [...items, { from: "os", body: job.response?.message || job.response?.user_message || "已更新你的个人空间。" }]);
      setMobilePanel("calendar");
    } catch (reason) {
      const messageText = reason instanceof Error ? reason.message : "请重试";
      setError(messageText);
      setMessages((items) => [...items, { from: "os", body: `连接失败：${messageText}` }]);
    } finally {
      setSending(false);
    }
  }

  function transmit(event: FormEvent) {
    event.preventDefault();
    void submitMessage(input);
  }

  async function recordBehavior(type: string, payload: Record<string, unknown> = {}) {
    try { await fetch("/api/behavior", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type, payload }) }); } catch { /* non-blocking evidence */ }
  }

  async function submitCheckin(event: FormEvent) {
    event.preventDefault(); setSending(true); setError("");
    try {
      const response = await fetch("/api/state-checkin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...checkin, local_date: localDateKey(new Date()) }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.message || "状态保存失败");
      setSnapshot(body.snapshot); setCheckinOpen(false);
      const planResponse = await fetch("/api/plans/generate", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (planResponse.ok) setSnapshot((await planResponse.json()).snapshot);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "状态保存失败"); }
    finally { setSending(false); }
  }

  async function dismissCheckin(action: "keep_plan" | "not_now") {
    setSending(true); setError("");
    try {
      const response = await fetch("/api/state-checkin/dismiss", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, local_date: localDateKey(new Date()) }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.message || "无法关闭签到");
      setSnapshot(body.snapshot); setCheckinOpen(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "无法关闭签到"); }
    finally { setSending(false); }
  }

  async function submitOnboarding(event: FormEvent) {
    event.preventDefault(); setSending(true); setError("");
    try {
      const response = await fetch("/api/onboarding", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(onboarding) });
      const body = await response.json(); if (!response.ok) throw new Error(body.message || "用户建立失败");
      setSnapshot(body.snapshot);
      setMessages([{ from: "os", body: body.message || `欢迎你，${onboarding.display_name}。` }]);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "用户建立失败"); }
    finally { setSending(false); }
  }

  async function submitAuth(mode: "login" | "register", email: string, password: string) {
    setSending(true); setError("");
    try {
      const response = await fetch(`/api/auth/${mode}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.message || (mode === "login" ? "登录失败" : "注册失败"));
      setAuthUser(body.user); setSnapshot(body.snapshot); setMessages([{ from: "os", body: mode === "register" ? "账号已建立。接下来，请完成你的个人资料。" : initialMessage }]);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "请重试"); }
    finally { setSending(false); }
  }

  async function logout() {
    setSending(true);
    try { await fetch("/api/auth/logout", { method: "POST" }); } finally { setAuthUser(null); setSnapshot(null); setMessages([{ from: "os", body: initialMessage }]); setSending(false); }
  }

  async function focusAction(action: string, payload: Record<string, unknown> = {}) {
    setSending(true); setError("");
    try { const response = await fetch("/api/focus", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...payload }) }); const body = await response.json(); if (!response.ok) throw new Error(body.message || "无法更新专注状态"); setSnapshot(body.snapshot); if (body.plan_update_required) { const generated = await fetch("/api/plans/generate", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); if (generated.ok) setSnapshot((await generated.json()).snapshot); } }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法更新专注状态"); }
    finally { setSending(false); }
  }

  async function saveProfile(payload: Record<string, unknown>) {
    setSending(true); setError("");
    try { const response = await fetch("/api/profile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }); const body = await response.json(); if (!response.ok) throw new Error(body.message || "无法保存个人信息"); setSnapshot(body.snapshot); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法保存个人信息"); throw reason; }
    finally { setSending(false); }
  }

  async function moveCalendarSession(sessionId: string, targetDate: string) {
    setSending(true); setError("");
    try { const response = await fetch("/api/calendar/move", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id: sessionId, target_date: targetDate }) }); const body = await response.json(); if (!response.ok) throw new Error(body.message || "无法移动日历任务"); setSnapshot(body.snapshot); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法移动日历任务"); }
    finally { setSending(false); }
  }

  async function planAction(action: "confirm" | "cancel") {
    if (!candidate) return;
    setSending(true); setError("");
    try {
      const response = await fetch(`/api/plans/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan_revision: candidate.plan_revision }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.message || "无法更新计划");
      setSnapshot(body.snapshot);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "无法更新计划"); }
    finally { setSending(false); }
  }

  async function startNewWeek(useLastWeek: boolean) {
    setSending(true); setError("");
    try {
      const response = await fetch("/api/week/rollover", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ week_id: localWeekId(), use_last_week: useLastWeek, carry_task_ids: useLastWeek ? unfinishedTasks.map(taskKey) : [] }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.message || "无法开始新一周");
      setSnapshot(body.snapshot); setInput("Help me confirm this week’s available time, unfinished tasks, fixed events, and weekly goal: "); setMobilePanel("chat");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "无法开始新一周"); }
    finally { setSending(false); }
  }

  function openWeeklySetup() {
    setWeeklyTasks(tasks.filter((task) => !task.removed_from_week && !["completed", "Completed", "archived", "Archived"].includes(String(task.status))).map(taskDraft));
    setWeeklySetupOpen(true);
  }

  async function saveWeeklySetup() {
    setSending(true); setError("");
    try {
      const response = await fetch("/api/tasks/reconcile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ week_id: localWeekId(), tasks: weeklyTasks.filter((task) => task.title.trim()).map((task) => ({
        ...(task.task_id ? { task_id: task.task_id, id: task.task_id } : {}),
        title: task.title.trim(), deadline: task.deadline || null, deadline_time: task.deadline_time || null,
        total_work_minutes: Number(task.total_work_minutes || 0), priority: task.priority, expected_difficulty: task.expected_difficulty,
      })) }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.message || "无法保存本周任务");
      setSnapshot(body.snapshot); setWeeklySetupOpen(false);
      if (body.diff?.affected_task_ids?.length) {
        const generated = await fetch("/api/plans/generate", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        const generatedBody = await generated.json();
        if (generated.ok) setSnapshot(generatedBody.snapshot);
        else setError(generatedBody.message || "任务已保存，但计划暂时无法更新");
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : "无法保存本周任务"); }
    finally { setSending(false); }
  }

  if (!booted) return <Boot onEnter={() => setBooted(true)} />;
  if (loading) return <main className="onboarding-root"><div className="noise"/><div className="onboarding-loading">正在读取你的个人空间…</div></main>;
  if (!authUser) return <AuthScreen disabled={sending} error={error} onSubmit={submitAuth} />;
  if (snapshot?.identity?.onboarding_status !== "active") return <Onboarding values={onboarding} disabled={sending} error={error} onChange={(name, value) => setOnboarding((current) => ({ ...current, [name]: value }))} onSubmit={submitOnboarding} />;

  return <main className="workbench-root">
    <div className="noise" />
    <div className="workbench-shell">
      <header className="workbench-topbar">
        <div className="brand"><span className="brand-pixel">H</span><div><b>HUMAN.OS</b><small>PERSONAL WORKSPACE · {String(snapshot?.identity?.display_name || "USER").toUpperCase()}</small></div></div>
        <nav className="primary-nav"><button className={workspaceView === "workspace" ? "active" : ""} onClick={() => setWorkspaceView("workspace")}>工作台</button><button className={workspaceView === "focus" ? "active" : ""} onClick={() => setWorkspaceView("focus")}>FOCUS</button><button className={workspaceView === "profile" ? "active" : ""} onClick={() => setWorkspaceView("profile")}>个人</button></nav>
        <div className="topbar-actions"><span className="account-email">{authUser.email}</span><button className="logout-button" onClick={() => void logout()} disabled={sending}>退出</button><div className={`agent-status ${sending ? "thinking" : ""}`}><i />{sending ? "CODEX THINKING" : "CODEX ONLINE"}</div></div>
      </header>

      {workspaceView === "focus" && <FocusPage tasks={tasks} current={snapshot?.execution?.current || null} sessions={snapshot?.execution?.sessions || []} disabled={sending} onAction={(action, payload) => void focusAction(action, payload)} />}
      {workspaceView === "profile" && <ProfilePage email={authUser.email} identity={snapshot?.identity || {}} profile={snapshot?.profile || {}} disabled={sending} error={error} onSave={saveProfile} />}

      {workspaceView === "workspace" && <><nav className="mobile-switcher">
        <MobileButton active={mobilePanel === "chat"} onClick={() => setMobilePanel("chat")}>对话</MobileButton>
        <MobileButton active={mobilePanel === "calendar"} onClick={() => setMobilePanel("calendar")}>日历</MobileButton>
        <MobileButton active={mobilePanel === "tasks"} onClick={() => setMobilePanel("tasks")}>任务</MobileButton>
      </nav>

      {error && <div className="workspace-error">{error}<button onClick={() => void loadSnapshot()}>重试</button></div>}

      {needsWeekRollover && <section className="week-rollover"><small>WEEKLY RESET</small><h2>New week. You have {unfinishedTasks.length} unfinished tasks.</h2><p>Would you like to use last week as a starting point?</p><div><button disabled={sending} onClick={() => void startNewWeek(true)}>Use last week as a starting point</button><button disabled={sending} onClick={() => void startNewWeek(false)}>Start fresh</button></div><span>You’ll still review available time, unfinished tasks, fixed events, and this week’s goal.</span></section>}

      <div className="workbench-grid">
        <section className={`chat-column mobile-${mobilePanel}`}>
          <PanelTitle eyebrow="AGENT" title="Ask HumanOS" trailing={sending ? "处理中" : "已连接"} />
          <StateCheckin state={snapshot?.state || {}} open={checkinOpen} values={checkin} disabled={sending} onOpen={() => setCheckinOpen((value) => !value)} onChange={(name, value) => setCheckin((current) => ({ ...current, [name]: value }))} onSubmit={submitCheckin} onDismiss={(action) => void dismissCheckin(action)} />
          <div className="message-list">
            {messages.map((message, index) => <div className={`wb-message ${message.from}`} key={index}><span>{message.from === "os" ? "OS" : "YOU"}</span><p>{message.body}</p></div>)}
            {sending && <div className="wb-message os waiting"><span>OS</span><p><i/><i/><i/> 正在读取并更新你的空间</p></div>}
          </div>
          <form className="wb-command" onSubmit={transmit}>
            <textarea aria-label="发送给 HumanOS" disabled={sending} value={input} onChange={(event) => setInput(event.target.value)} placeholder={sending ? "HumanOS 正在处理…" : "Add a task, change a time, report a blocker, or ask why…"} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void submitMessage(input); } }} />
            <button disabled={sending || !input.trim()}>{sending ? "···" : "发送 ↗"}</button>
          </form>
        </section>

        <section className={`calendar-column mobile-${mobilePanel}`}>
          <PanelTitle eyebrow="WEEK MAP" title="本周日历" trailing={candidate ? "候选待确认" : active ? "计划已生效" : "尚未排期"} />
          {!candidate && active?.plan_status === "needs_update" && <div className="plan-needs-update">Your task information changed. The current plan needs an update.</div>}
          {candidate && <CandidateBar plan={candidate} disabled={sending} onConfirm={() => { void recordBehavior("plan_confirm_requested", { plan_revision: candidate.plan_revision }); void planAction("confirm"); }} onRevise={() => { void recordBehavior("plan_revision_requested", { plan_revision: candidate.plan_revision }); setInput("I want to adjust this draft plan: "); setMobilePanel("chat"); }} onCancel={() => { void recordBehavior("plan_cancel_requested", { plan_revision: candidate.plan_revision }); void planAction("cancel"); }} />}
          <Calendar active={active} candidate={candidate} tasks={tasks} loading={loading} disabled={sending} onMove={(sessionId, targetDate) => void moveCalendarSession(sessionId, targetDate)} onSelectTask={(id) => { setSelectedTaskId(id); setMobilePanel("tasks"); }} />
          <div className="calendar-legend"><span><i className="active-dot"/>已生效</span><span><i className="candidate-dot"/>候选计划</span></div>
          {(candidate || active) && <div className="planning-basis"><b>本次安排依据</b><span>{String((candidate || active)?.rationale || "任务、截止时间、现有日历与最新有效状态")}</span></div>}
        </section>

        <aside className={`task-column mobile-${mobilePanel}`}>
          <PanelTitle eyebrow="TASK DETAIL" title="任务详情" trailing={`${tasks.length} 项`} />
          <button className="weekly-setup-open" disabled={sending} onClick={openWeeklySetup}>Edit this week’s tasks</button>
          <div className="task-list">
            {tasks.map((task) => <button className={taskKey(task) === taskKey(selectedTask || {}) ? "selected" : ""} key={taskKey(task)} onClick={() => setSelectedTaskId(taskKey(task))}><span>{String(task.status || "queued")}</span><b>{String(task.title || "未命名任务")}</b><small>{formatDeadline(task.deadline)}</small></button>)}
            {!loading && tasks.length === 0 && <Empty title="还没有真实任务" detail="在左侧告诉 Codex 你需要完成什么。" />}
          </div>
          {selectedTask && <TaskDetail task={selectedTask} disabled={sending} onAction={(text) => void submitMessage(text)} />}
        </aside>
      </div></>}
      {weeklySetupOpen && <WeeklySetup tasks={weeklyTasks} disabled={sending} onChange={setWeeklyTasks} onCancel={() => setWeeklySetupOpen(false)} onSave={() => void saveWeeklySetup()} />}
    </div>
  </main>;
}

function Boot({ onEnter }: { onEnter: () => void }) { return <main className="boot-screen"><div className="noise"/><section className="boot-card"><div className="boot-mark"><span>H</span></div><p className="eyebrow">PERSONAL OPERATING SYSTEM</p><h1>HUMAN<span>.OS</span></h1><p className="boot-copy">Conversation, calendar and tasks — one workspace maintained by Codex.</p><div className="boot-meta"><span>NODE / PERSONAL</span><span className="online">● READY</span></div><button className="enter" onClick={onEnter}>ENTER WORKSPACE <b>→</b></button><p className="privacy">PRIVATE MEMORY · CANDIDATE FIRST · CODEX LINK</p></section></main> }

function FocusPage({ tasks, current, sessions, disabled, onAction }: { tasks: Task[]; current: Record<string, unknown> | null; sessions: Record<string, unknown>[]; disabled: boolean; onAction: (action: string, payload?: Record<string, unknown>) => void }) {
  const [taskId, setTaskId] = useState(""); const [minutes, setMinutes] = useState("25"); const [now, setNow] = useState(() => Date.now());
  const [pauseOpen, setPauseOpen] = useState(false); const [pauseReason, setPauseReason] = useState("Tired"); const [pauseNote, setPauseNote] = useState(""); const [pauseSuggestion, setPauseSuggestion] = useState("Rest");
  useEffect(() => { if (current?.status !== "running") return; const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [current?.status]);
  const elapsed = Number(current?.elapsed_seconds || 0) + (current?.status === "running" ? Math.max(0, Math.floor((now - new Date(String(current.resumed_at || current.started_at)).getTime()) / 1000)) : 0);
  const planned = Number(current?.planned_minutes || minutes || 25) * 60; const remaining = Math.max(0, planned - elapsed); const progress = Math.min(100, planned ? elapsed / planned * 100 : 0);
  return <section className="focus-page"><div className="focus-main"><header><small>DEEP WORK SESSION</small><h1>{current ? String(current.title || "当前任务") : "准备进入专注"}</h1><p>{current ? String(current.re_entry_cue || "一次只做一件事。") : "选择一项真实任务，为它留出一段不被切断的时间。"}</p></header><div className="focus-clock" style={{ "--focus-progress": `${progress * 3.6}deg` } as React.CSSProperties}><div><strong>{formatDuration(remaining)}</strong><span>{current?.status === "paused" ? "PAUSED" : current ? "FOCUSING" : "READY"}</span></div></div>{!current ? <div className="focus-setup"><label><span>选择任务</span><select value={taskId} onChange={(event) => setTaskId(event.target.value)}><option value="">请选择…</option>{tasks.filter((task) => !["completed", "Completed"].includes(String(task.status))).map((task) => <option key={taskKey(task)} value={taskKey(task)}>{String(task.title || "未命名任务")}</option>)}</select></label><label><span>专注时长</span><select value={minutes} onChange={(event) => setMinutes(event.target.value)}><option value="15">15 分钟</option><option value="25">25 分钟</option><option value="45">45 分钟</option><option value="60">60 分钟</option></select></label><button disabled={disabled || !taskId} onClick={() => onAction("start", { task_id: taskId, planned_minutes: Number(minutes) })}>开始专注 →</button></div> : <div className="focus-controls">{current.status === "running" ? <button disabled={disabled} onClick={() => setPauseOpen(true)}>暂停</button> : <button disabled={disabled} onClick={() => onAction("resume")}>继续</button>}<button className="complete" disabled={disabled} onClick={() => onAction("complete")}>结束本次</button><button className="complete-task" disabled={disabled} onClick={() => onAction("complete", { complete_task: true })}>完成任务</button></div>}{pauseOpen && <div className="pause-popover"><header><b>How are things going?</b><button onClick={() => setPauseOpen(false)}>×</button></header><label><span>What happened?</span><select value={pauseReason} onChange={(event) => setPauseReason(event.target.value)}>{["Tired", "Stuck", "Waiting for material or reply", "Interrupted", "Took longer than expected", "Priority changed", "Other"].map((reason) => <option key={reason}>{reason}</option>)}</select></label><label><span>Where did you stop, and what should you do first when you return?</span><textarea value={pauseNote} onChange={(event) => setPauseNote(event.target.value)} placeholder="Stopped at… / Return with…" /></label><label><span>Choose the next adjustment</span><select value={pauseSuggestion} onChange={(event) => setPauseSuggestion(event.target.value)}><option>Rest</option><option>Reduce current task</option><option>Switch to a lighter task</option></select></label><button disabled={disabled || !pauseNote.trim()} onClick={() => { onAction("pause", { reason: pauseReason, progress: pauseNote.trim(), next_step: pauseNote.trim(), recommendation: pauseSuggestion, recommendation_feedback: "accepted" }); setPauseOpen(false); setPauseNote(""); }}>Accept suggestion and pause</button></div>}</div><aside className="focus-history"><header><small>SESSION LOG</small><b>最近专注</b></header>{sessions.slice(-6).reverse().map((session) => <div className="focus-log" key={String(session.session_id)}><span>{String(session.title || "专注会话")}</span><b>{formatDuration(Number(session.elapsed_seconds || 0))}</b><small>{formatDeadline(session.completed_at)}</small></div>)}{sessions.length === 0 && <Empty title="还没有专注记录" detail="开始第一次专注后，记录会出现在这里。"/>}</aside></section>;
}

function ProfilePage({ email, identity, profile, disabled, error, onSave }: { email: string; identity: Record<string, unknown>; profile: Record<string, unknown>; disabled: boolean; error: string; onSave: (payload: Record<string, unknown>) => Promise<void> }) {
  const structured = (profile.structured_profile || {}) as Record<string, unknown>; const confirmed = Array.isArray(profile.confirmed_preferences) ? profile.confirmed_preferences : [];
  const [values, setValues] = useState({ display_name: String(identity.display_name || ""), timezone: String(identity.timezone || "Asia/Shanghai"), primary_goal: String(structured.primary_goal || ""), work_style: String(structured.work_style || ""), planning_preference: String(structured.planning_preference || "balanced") }); const [saved, setSaved] = useState(false);
  function change(name: string, value: string) { setSaved(false); setValues((current) => ({ ...current, [name]: value })); }
  async function submit(event: FormEvent) { event.preventDefault(); await onSave(values); setSaved(true); }
  return <section className="profile-page"><aside className="profile-summary"><div className="profile-avatar">{values.display_name.slice(0, 1).toUpperCase() || "U"}</div><small>HUMAN.OS IDENTITY</small><h1>{values.display_name || "未命名用户"}</h1><p>{email}</p><dl><DataRow label="账号状态" value="ACTIVE"/><DataRow label="个人时区" value={values.timezone}/><DataRow label="建立时间" value={formatDeadline(identity.created_at)}/></dl><div className="confirmed-preferences"><span>CONFIRMED PATTERNS</span>{confirmed.length ? confirmed.map((item, index) => <p key={index}>{typeof item === "string" ? item : JSON.stringify(item)}</p>) : <p>还没有已确认的长期偏好。</p>}</div></aside><form className="profile-form" onSubmit={submit}><header><small>PERSONAL PROFILE</small><h2>个人信息</h2><p>这些信息会帮助 Codex 理解你的目标和工作方式。</p></header><div className="profile-fields"><label><span>显示名称</span><input required maxLength={60} value={values.display_name} onChange={(event) => change("display_name", event.target.value)}/></label><label><span>时区</span><input required value={values.timezone} onChange={(event) => change("timezone", event.target.value)}/></label><label className="wide"><span>当前核心目标</span><textarea value={values.primary_goal} onChange={(event) => change("primary_goal", event.target.value)} placeholder="你现在最想推进什么？"/></label><label className="wide"><span>工作节奏</span><textarea value={values.work_style} onChange={(event) => change("work_style", event.target.value)} placeholder="什么时间更专注，什么情况容易被打断？"/></label><fieldset className="wide"><legend>计划密度</legend><div className="profile-choice">{[["balanced","平衡"],["structured","紧凑"],["gentle","宽松"]].map(([value,label]) => <label className={values.planning_preference === value ? "selected" : ""} key={value}><input type="radio" checked={values.planning_preference === value} onChange={() => change("planning_preference", value)}/><span>{label}</span></label>)}</div></fieldset></div>{error && <p className="onboarding-error">{error}</p>}<footer><span>{saved ? "✓ 已保存" : `最后更新：${formatDeadline(profile.updated_at)}`}</span><button disabled={disabled || !values.display_name.trim()}>{disabled ? "保存中…" : "保存个人信息"}</button></footer></form></section>;
}

function AuthScreen({ disabled, error, onSubmit }: { disabled: boolean; error: string; onSubmit: (mode: "login" | "register", email: string, password: string) => Promise<void> }) {
  const [mode, setMode] = useState<"login" | "register">("login"); const [email, setEmail] = useState(""); const [password, setPassword] = useState("");
  function submit(event: FormEvent) { event.preventDefault(); void onSubmit(mode, email, password); }
  return <main className="auth-root"><div className="noise"/><section className="auth-shell"><div className="auth-visual"><div className="brand"><span className="brand-pixel">H</span><div><b>HUMAN.OS</b><small>SECURE PERSONAL NODE</small></div></div><div><p className="eyebrow">YOUR TIME · YOUR MEMORY</p><h1>你的每一天，<br/><em>都从这里开始。</em></h1><p>HumanOS 会在独立的私人空间中，记住你的任务、节奏与计划。</p></div><div className="auth-signal"><span>● ENCRYPTED SESSION</span><span>PRIVATE WORKSPACE</span></div></div><div className="auth-panel"><div className="auth-tabs"><button className={mode === "login" ? "active" : ""} onClick={() => setMode("login")}>登录</button><button className={mode === "register" ? "active" : ""} onClick={() => setMode("register")}>注册</button></div><div className="auth-heading"><small>{mode === "login" ? "WELCOME BACK" : "CREATE YOUR NODE"}</small><h2>{mode === "login" ? "继续你的计划" : "建立个人账号"}</h2><p>{mode === "login" ? "登录后返回你的任务、日历和记忆。" : "每个账号都拥有完全独立的 HumanOS 空间。"}</p></div><form className="auth-form" onSubmit={submit}><label><span>邮箱</span><input type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@example.com"/></label><label><span>密码</span><input type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} minLength={8} maxLength={128} required value={password} onChange={(event) => setPassword(event.target.value)} placeholder={mode === "register" ? "至少 8 个字符" : "输入你的密码"}/></label>{error && <p className="onboarding-error">{error}</p>}<button className="auth-submit" disabled={disabled}>{disabled ? "正在验证…" : mode === "login" ? "进入 HUMAN.OS  →" : "创建账号  →"}</button></form><p className="auth-switch">{mode === "login" ? "还没有账号？" : "已经有账号？"}<button onClick={() => setMode(mode === "login" ? "register" : "login")}>{mode === "login" ? "立即注册" : "返回登录"}</button></p></div></section></main>;
}

function Onboarding({ values, disabled, error, onChange, onSubmit }: { values: OnboardingData; disabled: boolean; error: string; onChange: (name: keyof OnboardingData, value: string) => void; onSubmit: (event: FormEvent) => void }) {
  const options = [["balanced", "平衡", "重点与余量兼顾"], ["structured", "紧凑", "明确、结构化"], ["gentle", "宽松", "更多缓冲时间"]];
  return <main className="onboarding-root"><div className="noise"/><section className="onboarding-shell"><header><div className="brand"><span className="brand-pixel">H</span><div><b>HUMAN.OS</b><small>NEW PERSONAL NODE</small></div></div><span>SETUP 01 / 01</span></header><div className="onboarding-grid"><div className="onboarding-intro"><p className="eyebrow">INITIALIZE YOUR WORKSPACE</p><h1>先让 HumanOS<br/><em>认识真实的你。</em></h1><p>这些信息用来建立你的个人规划空间。它们只会绑定到当前用户，之后也可以修改。</p><div className="setup-points"><span>01 个人身份</span><span>02 工作节奏</span><span>03 规划偏好</span></div></div><form className="onboarding-form" onSubmit={onSubmit}><label><span>我们该怎么称呼你？ *</span><input required maxLength={60} value={values.display_name} onChange={(event) => onChange("display_name", event.target.value)} placeholder="例如：小简"/></label><label><span>你现在最想推进的事</span><textarea value={values.primary_goal} onChange={(event) => onChange("primary_goal", event.target.value)} placeholder="例如：完成论文，同时保持稳定作息"/></label><label><span>你通常怎样工作？</span><textarea value={values.work_style} onChange={(event) => onChange("work_style", event.target.value)} placeholder="例如：上午更专注，下午适合处理琐事"/></label><fieldset><legend>你希望计划怎样安排？</legend><div className="preference-options">{options.map(([value, title, detail]) => <label key={value} className={values.planning_preference === value ? "selected" : ""}><input type="radio" name="preference" value={value} checked={values.planning_preference === value} onChange={() => onChange("planning_preference", value)}/><b>{title}</b><small>{detail}</small></label>)}</div></fieldset><label><span>时区</span><input required value={values.timezone} onChange={(event) => onChange("timezone", event.target.value)} /></label>{error && <p className="onboarding-error">{error}</p>}<button className="create-user" disabled={disabled || !values.display_name.trim()}>{disabled ? "正在建立个人空间…" : "建立我的 HumanOS  →"}</button><small className="privacy-note">你的资料仅用于当前个人空间</small></form></div></section></main>;
}

function PanelTitle({ eyebrow, title, trailing }: { eyebrow: string; title: string; trailing: string }) { return <header className="wb-panel-title"><div><small>{eyebrow}</small><h2>{title}</h2></div><span>{trailing}</span></header> }

function StateCheckin({ state, open, values, disabled, onOpen, onChange, onSubmit, onDismiss }: { state: Record<string, unknown>; open: boolean; values: Record<string, string>; disabled: boolean; onOpen: () => void; onChange: (name: string, value: string) => void; onSubmit: (event: FormEvent) => void; onDismiss: (action: "keep_plan" | "not_now") => void }) {
  const reported = typeof state.reported_at === "string" ? new Date(state.reported_at) : null;
  const [renderedAt] = useState(Date.now);
  const fresh = state.source === "user_self_report" && reported && renderedAt - reported.getTime() <= 6 * 60 * 60 * 1000;
  return <div className={`state-checkin ${fresh ? "fresh" : "stale"}`}><button className="checkin-summary" onClick={onOpen}><span>{fresh ? `Focus ${state.focus ?? "—"}/7 · Energy ${state.energy ?? "—"}/7` : "Good morning. Has anything changed today?"}</span><b>{open ? "Close" : fresh ? "Update" : "Check in"}</b></button>{open && <form onSubmit={onSubmit}><div className="checkin-grid"><CheckinField label="Focus 1–7" name="focus" value={values.focus} onChange={onChange}/><CheckinField label="Energy 1–7" name="energy" value={values.energy} onChange={onChange}/><CheckinField label="Stress 1–7" name="stress" value={values.stress} onChange={onChange}/><label><span>Mood</span><input value={values.emotion} onChange={(event) => onChange("emotion", event.target.value)}/></label></div><textarea value={values.daily_note} onChange={(event) => onChange("daily_note", event.target.value)} placeholder="Add, move, cancel, or block a task…"/><div className="checkin-actions"><button type="button" disabled={disabled} onClick={() => onDismiss("keep_plan")}>Keep today’s plan</button><button disabled={disabled || !values.focus || !values.energy || !values.stress}>Review changes</button><button type="button" disabled={disabled} onClick={() => onDismiss("not_now")}>Not now</button></div></form>}</div>
}

function CheckinField({ label, name, value, onChange }: { label: string; name: string; value: string; onChange: (name: string, value: string) => void }) { return <label><span>{label}</span><input type="number" min="1" max="7" value={value} onChange={(event) => onChange(name, event.target.value)}/></label> }

function CandidateBar({ plan, disabled, onConfirm, onRevise, onCancel }: { plan: Plan; disabled: boolean; onConfirm: () => void; onRevise: () => void; onCancel: () => void }) { const suggestions = Array.isArray(plan.parallel_suggestions) ? plan.parallel_suggestions.length : 0; const conflicts = Array.isArray(plan.violations) ? plan.violations.length : 0; return <div className="candidate-bar"><div><b>{plan.sessions?.length || 0} sessions · {conflicts} conflicts · {suggestions} suggestions</b><p>{String(plan.rationale || "Review the draft directly on the calendar.")}</p></div><div><button disabled={disabled || conflicts > 0} onClick={onConfirm}>Add plan to calendar</button><button disabled={disabled} onClick={onRevise}>Ask HumanOS</button><button disabled={disabled} onClick={onCancel}>Keep current plan</button></div></div> }

function WeeklySetup({ tasks, disabled, onChange, onCancel, onSave }: { tasks: WeeklyTaskDraft[]; disabled: boolean; onChange: (tasks: WeeklyTaskDraft[]) => void; onCancel: () => void; onSave: () => void }) {
  function patch(index: number, name: keyof WeeklyTaskDraft, value: string) { onChange(tasks.map((task, taskIndex) => taskIndex === index ? { ...task, [name]: value } : task)); }
  return <div className="weekly-setup-backdrop"><section className="weekly-setup"><header><div><small>WEEKLY SETUP</small><h2>Review this week’s tasks</h2><p>Editing a row keeps its task ID, progress, history, and memory.</p></div><button onClick={onCancel}>×</button></header><div className="weekly-task-table"><div className="weekly-task-head"><span>Task</span><span>Deadline</span><span>Deadline time (optional)</span><span>Total work</span><span>Priority</span><span>Expected difficulty</span><span /></div>{tasks.map((task, index) => <div className="weekly-task-row" data-task-id={task.task_id || "new"} key={task.task_id || `new-${index}`}><input aria-label="Task" value={task.title} onChange={(event) => patch(index, "title", event.target.value)}/><input aria-label="Deadline" type="date" value={task.deadline} onChange={(event) => patch(index, "deadline", event.target.value)}/><input aria-label="Deadline time (optional)" type="time" value={task.deadline_time} onChange={(event) => patch(index, "deadline_time", event.target.value)}/><input aria-label="Total work" type="number" min="15" step="15" value={task.total_work_minutes} onChange={(event) => patch(index, "total_work_minutes", event.target.value)}/><select aria-label="Priority" value={task.priority} onChange={(event) => patch(index, "priority", event.target.value)}><option>High priority</option><option>Medium priority</option><option>Low priority</option></select><select aria-label="Expected difficulty" value={task.expected_difficulty} onChange={(event) => patch(index, "expected_difficulty", event.target.value)}><option>Light effort</option><option>Moderate effort</option><option>Demanding effort</option></select><button aria-label="Remove task" onClick={() => onChange(tasks.filter((_, taskIndex) => taskIndex !== index))}>Remove</button></div>)}</div><p className="deadline-help">Only fill a deadline time when there is a specific submission time. HumanOS chooses the task’s start time.</p><button className="add-weekly-task" onClick={() => onChange([...tasks, { title: "", deadline: "", deadline_time: "", total_work_minutes: "60", priority: "Medium priority", expected_difficulty: "Moderate effort" }])}>+ Add task</button><footer><button disabled={disabled} onClick={onCancel}>Cancel</button><button disabled={disabled || tasks.some((task) => !task.title.trim())} onClick={onSave}>Save tasks and review plan</button></footer></section></div>;
}

function Calendar({ active, candidate, tasks, loading, disabled, onMove, onSelectTask }: { active: Plan | null; candidate: Plan | null; tasks: Task[]; loading: boolean; disabled: boolean; onMove: (sessionId: string, targetDate: string) => void; onSelectTask: (id: string) => void }) {
  const [dragging, setDragging] = useState<string | null>(null); const [dropTarget, setDropTarget] = useState<string | null>(null);
  const sessions = useMemo(() => candidate
    ? (candidate.sessions || []).map((session) => ({ ...session, layer: "candidate" }))
    : (active?.sessions || []).map((session) => ({ ...session, layer: "active" })), [active, candidate]);
  const week = useMemo(() => weekDays(), []);
  if (loading) return <div className="calendar-loading">正在读取真实计划…</div>;
  return <div className="real-calendar">
    <aside className="calendar-time-scale" aria-label="Calendar time scale"><span className="scale-spacer" />{Array.from({ length: 19 }, (_, index) => <time key={index}>{String(index + 6).padStart(2, "0")}:00</time>)}</aside>
    {week.map((date) => {
      const dateKey = localDateKey(date);
      const daySessions = sessions.filter((session) => typeof (session.start_at || session.start) === "string" && String(session.start_at || session.start).slice(0, 10) === dateKey);
      return <div className={`calendar-day ${dropTarget === dateKey ? "drop-target" : ""}`} key={dateKey} onDragOver={(event) => { if (!disabled) { event.preventDefault(); setDropTarget(dateKey); } }} onDragLeave={() => setDropTarget(null)} onDrop={(event) => { event.preventDefault(); const sessionId = event.dataTransfer.getData("text/humanos-session") || dragging; setDropTarget(null); setDragging(null); if (sessionId) onMove(sessionId, dateKey); }}><header><span>{date.toLocaleDateString("zh-CN", { weekday: "short" })}</span><b>{date.getDate()}</b></header><div className="day-events">{daySessions.map((session, index) => <button draggable={!disabled} style={{ ...sessionPosition(session, daySessions), "--draft-delay": `${(index % 5) * -0.42}s` } as React.CSSProperties} className={`calendar-event ${session.layer} ${dragging === session.session_id ? "dragging" : ""}`} key={String(session.session_id || `${session.title}-${session.start_at || session.start}`)} onDragStart={(event) => { const id = String(session.session_id || ""); setDragging(id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/humanos-session", id); }} onDragEnd={() => { setDragging(null); setDropTarget(null); }} onClick={() => { const id = String(session.task_id || ""); if (id) onSelectTask(id); }}><time>{formatTime(session.start_at || session.start)}–{formatTime(session.end_at || session.end)}</time><strong>{String(session.title || taskTitle(tasks, String(session.task_id || "")) || "计划时段")}</strong><small>{session.layer === "candidate" ? "Draft · draggable" : "Confirmed"}</small></button>)}{daySessions.length === 0 && <span className="free-day">{dropTarget === dateKey ? "放到这一天" : "空闲"}</span>}</div></div>;
    })}
  </div>;
}

function TaskDetail({ task, disabled, onAction }: { task: Task; disabled: boolean; onAction: (text: string) => void }) { const title = String(task.title || "未命名任务"); return <div className="task-detail"><span className="detail-status">{String(task.status || "queued")}</span><h3>{title}</h3><dl><DataRow label="截止时间" value={formatDeadline(task.deadline)}/><DataRow label="预计时长" value={task.estimated_minutes ? `${task.estimated_minutes} 分钟` : "未设置"}/><DataRow label="优先级" value={String(task.priority || "未设置")}/><DataRow label="进度" value={task.progress === undefined ? "未记录" : `${task.progress}%`}/><DataRow label="下一步" value={String(task.next_action || "未记录")}/></dl><div className="task-actions"><button disabled={disabled} onClick={() => onAction(`将任务“${title}”标记为已完成`)}>完成任务</button><button disabled={disabled} onClick={() => onAction(`我想调整任务“${title}”：`)}>调整任务</button></div></div> }

function DataRow({ label, value }: { label: string; value: string }) { return <div><dt>{label}</dt><dd>{value}</dd></div> }
function Empty({ title, detail }: { title: string; detail: string }) { return <div className="wb-empty"><b>{title}</b><p>{detail}</p></div> }
function MobileButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) { return <button className={active ? "active" : ""} onClick={onClick}>{children}</button> }
function taskKey(task: Task) { return String(task.id || task.task_id || task.title || "task"); }
function taskTitle(tasks: Task[], id: string) { return tasks.find((task) => taskKey(task) === id)?.title; }
function taskDraft(task: Task): WeeklyTaskDraft { const deadline = String(task.deadline || ""); return { task_id: taskKey(task), title: String(task.title || ""), deadline: deadline.slice(0, 10), deadline_time: String(task.deadline_time || (deadline.includes("T") ? deadline.slice(11, 16) : "")), total_work_minutes: String(task.total_work_minutes ?? task.estimated_minutes ?? 60), priority: priorityLabel(task.priority), expected_difficulty: difficultyLabel(task.expected_difficulty || task.difficulty) }; }
function priorityLabel(value: unknown) { const normalized = String(value || "").toLowerCase(); return normalized.includes("high") ? "High priority" : normalized.includes("low") ? "Low priority" : "Medium priority"; }
function difficultyLabel(value: unknown) { const normalized = String(value || "").toLowerCase(); return normalized.includes("demand") || normalized.includes("hard") ? "Demanding effort" : normalized.includes("light") || normalized.includes("easy") ? "Light effort" : "Moderate effort"; }
function sessionPosition(session: Session, daySessions: Array<Session & { layer: string }>) { const rawStart = String(session.start_at || session.start || ""); const start = new Date(rawStart); const end = new Date(String(session.end_at || session.end || "")); if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return {}; const startMinutes = start.getHours() * 60 + start.getMinutes(); const duration = Math.max(15, Math.round((end.getTime() - start.getTime()) / 60000)); const parallel = daySessions.filter((item) => String(item.start_at || item.start || "") === rawStart); const lane = Math.max(0, parallel.indexOf(session as Session & { layer: string })); const width = parallel.length > 1 ? 100 / parallel.length : 100; return { "--event-top": `${Math.max(0, startMinutes - 360) * 0.67}px`, "--event-height": `${Math.max(34, duration * 0.67)}px`, "--event-left": `${lane * width + 1}%`, "--event-right": `${100 - (lane + 1) * width + 1}%` }; }
function formatTime(value: unknown) { if (typeof value !== "string") return "--:--"; const date = new Date(value); return Number.isNaN(date.getTime()) ? value.slice(11, 16) : date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }); }
function formatDeadline(value: unknown) { if (!value) return "无截止时间"; const date = new Date(String(value)); return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }); }
function formatDuration(seconds: number) { const safe = Math.max(0, Math.floor(seconds)); return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`; }
function localDateKey(date: Date) { const year = date.getFullYear(); const month = String(date.getMonth() + 1).padStart(2, "0"); const day = String(date.getDate()).padStart(2, "0"); return `${year}-${month}-${day}`; }
function localWeekId() { const today = new Date(); const monday = new Date(today); const day = today.getDay() || 7; monday.setDate(today.getDate() - day + 1); monday.setHours(0, 0, 0, 0); return localDateKey(monday); }
function weekDays() { const now = new Date(); const monday = new Date(now); const day = now.getDay() || 7; monday.setDate(now.getDate() - day + 1); monday.setHours(0, 0, 0, 0); return Array.from({ length: 7 }, (_, index) => { const date = new Date(monday); date.setDate(monday.getDate() + index); return date; }); }
