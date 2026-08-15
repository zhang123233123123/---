import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request("http://localhost/", { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

test("server-renders the HumanOS entry experience", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<title>HumanOS — Personal Operating System<\/title>/i);
  assert.match(html, /HUMAN/);
  assert.match(html, /ENTER WORKSPACE/);
  assert.match(html, /PRIVATE MEMORY/);
  assert.doesNotMatch(html, /codex-preview|react-loading-skeleton/i);
});

test("includes first-use onboarding and bound-workspace persistence", async () => {
  const [page, runtime, css] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../runtime/server.mjs", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(page, /function Onboarding/);
  assert.match(page, /function AuthScreen/);
  assert.match(page, /`\/api\/auth\/\$\{mode\}`/);
  assert.match(page, /创建账号/);
  assert.match(page, /\/api\/onboarding/);
  assert.match(page, /建立我的 HumanOS/);
  assert.match(page, /onboarding_status !== "active"/);
  assert.match(runtime, /request\.url === "\/api\/onboarding"/);
  assert.match(runtime, /onboarding_completed/);
  assert.match(runtime, /atomicJson\(workspace, "identity\.json"/);
  assert.match(runtime, /atomicJson\(workspace, "profile\.json"/);
  assert.match(runtime, /request\.url === "\/api\/auth\/register"/);
  assert.match(runtime, /request\.url === "\/api\/auth\/login"/);
  assert.match(runtime, /HttpOnly; SameSite=Strict/);
  assert.match(runtime, /timingSafeEqual/);
  assert.match(runtime, /workspaceFor\(userId\)/);
  assert.match(page, /function FocusPage/);
  assert.match(page, /function ProfilePage/);
  assert.match(page, /draggable=\{!disabled\}/);
  assert.match(runtime, /request\.url === "\/api\/focus"/);
  assert.match(runtime, /request\.url === "\/api\/profile"/);
  assert.match(runtime, /request\.url === "\/api\/calendar\/move"/);
  assert.match(runtime, /validate_plan\.py/);
  assert.match(runtime, /request\.url === "\/api\/tasks\/reconcile"/);
  assert.match(runtime, /request\.url === "\/api\/plans\/confirm"/);
  assert.match(runtime, /request\.url === "\/api\/week\/rollover"/);
  assert.match(runtime, /request\.url === "\/api\/state-checkin\/dismiss"/);
  assert.match(page, /Add plan to calendar/);
  assert.match(page, /Good morning\. Has anything changed today\?/);
  assert.match(page, /Reason|What happened\?/);
  assert.match(page, /progress: pauseNote\.trim\(\)/);
  assert.match(page, /next_step: pauseNote\.trim\(\)/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(page, /candidate\s*\?\s*\(candidate\.sessions/);
});
