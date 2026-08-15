# HumanOS New Version

HumanOS is a personal planning workspace driven by Codex. The web interface
provides conversation, calendar, task and state check-in views; the runtime
binds every request to a user workspace and lets the HumanOS skill update that
user's structured files.

## Repository layout

```text
future-web/                         Web interface
runtime/server.mjs                  Codex runtime and HTTP API
skills/humanos-personal-agent/      Agent instructions, contracts and scripts
templates/user/                     Empty schema-compatible user workspace
users/                              Local placeholder only; real data is ignored
```

Runtime account records, user workspaces, environment files, dependencies and
build output are intentionally excluded from Git.

## Requirements

- Node.js 22.13 or newer
- Python 3
- Codex CLI, authenticated with `codex login`
- A DeepSeek API key for concrete session-time generation

## Local development

Install and start the web interface:

```bash
cd future-web
npm install
npm run dev
```

In another terminal, start the Codex runtime from the repository root:

```bash
HUMANOS_ROOT="$PWD" HUMANOS_SESSION_SECRET="replace-with-a-long-random-secret" DEEPSEEK_API_KEY="your-key" PORT=8787 node runtime/server.mjs
```

The runtime creates persistent data under `data/users/<user-id>/`. Registration
creates a UUID-backed workspace, passwords are stored as salted scrypt hashes,
and an HttpOnly signed session cookie binds every API request to that workspace.
User-provided chat text never selects a workspace.

## Runtime API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Runtime and agent availability |
| `GET` | `/api/auth/session` | Current signed-in account |
| `POST` | `/api/auth/register` | Create an account and isolated workspace |
| `POST` | `/api/auth/login` | Authenticate and start a session |
| `POST` | `/api/auth/logout` | Clear the current session |
| `POST` | `/api/focus` | Start, pause, resume or complete a focus session |
| `POST` | `/api/profile` | Update the signed-in user's self-reported profile |
| `POST` | `/api/calendar/move` | Create a validated candidate plan from a calendar drag |
| `GET` | `/api/snapshot` | Current structured user state |
| `GET` | `/api/conversation` | Recent conversation turns |
| `POST` | `/api/chat` | Start a Codex job |
| `GET` | `/api/jobs?id=...` | Poll a Codex job |
| `POST` | `/api/state-checkin` | Persist self-reported state |
| `POST` | `/api/state-checkin/dismiss` | Record the daily check-in choice |
| `POST` | `/api/tasks/reconcile` | Apply a stable-ID Weekly Setup task diff |
| `POST` | `/api/plans/generate` | Ask DeepSeek for a validated proposed revision |
| `POST` | `/api/plans/confirm` | Confirm the complete proposed revision |
| `POST` | `/api/plans/cancel` | Discard a proposed revision |
| `POST` | `/api/week/rollover` | Archive the old week and initialize the next |
| `POST` | `/api/behavior` | Record a user behavior event |

## Production mapping

The current DigitalOcean deployment uses `/root/humanos-app/` as
`HUMANOS_ROOT`, with `future-web/` as the frontend source and
`runtime/server.mjs` on port `8787`. Nginx should expose only HTTPS and proxy
same-origin API requests to the runtime. Do not commit production user data or
Codex credentials.

## Verification

```bash
node --test runtime/planning-core.test.mjs
python3 -m unittest discover -s skills/humanos-personal-agent/tests -p 'test_*.py' -v
cd future-web
npm run lint
npm test
```
