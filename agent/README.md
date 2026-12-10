# SmartBudget AI Agent (Python + LangGraph)

A small, safe agent on top of the existing SmartBudget app. It does three things automatically and hands everything else to a human:

| Intent | Example | What happens |
|---|---|---|
| **log_transaction** | `Lunch 120`, `غدا ١٢٠` | parsed by rules → saved once (idempotent) → budget guard runs |
| **ask_money** | `صرفت كام على المواصلات؟`, `Can I afford 500?` | read-only tools → answer built from tool numbers |
| **budget_guard** | after every saved transaction, or `GET /agent/guard` | warns if spending outpaces the budget and proposes fixes |
| anything else | complaints, advice, "delete…", unclear | **escalated to a human** with a ticket id |

Design for a weak laptop: deterministic code does the maths, permission checks and escalation; the model only classifies (when rules are unsure), picks a read tool and phrases the answer. No Docker needed.

```
browser ──► Node backend /api/v1/agent/*  ──► Python agent :8001 ──► Node backend REST (tools)
            (normal sign-in; mints a         (LangGraph)             with the least-privilege
             short-lived "agent" token)                              agent token (read + add only)
```

## 0. Real backend routes (checked against `backend/src`)

Existing: `POST /api/v1/auth/login`, `POST /auth/register`, `GET/POST /expenses`, `GET/POST /incomes`, `GET/PUT /budget`, `GET /analytics/summary`, `POST /ai/parse`, `GET /ai/status`, `GET /ai/insights`.
Added for the agent: `POST /agent/chat` (alias `/agent/ask`), `GET /agent/guard`, `POST /agent/token`, `GET /agent/me`.
Chat history (saved by the Node backend in MongoDB, per user): `GET /agent/conversations`, `GET /agent/conversations/:id`, `DELETE /agent/conversations/:id`, `DELETE /agent/conversations`. `POST /agent/chat` takes an optional `conversationId` and returns it; omit it to start a new chat.
`GET /ai/usage` does **not** exist in this backend (the nearest is `GET /ai/status`), so nothing here depends on it.

### Greetings, "what was it for?" and tickets

* **Greetings, thanks, "what can you do?"** get a fixed friendly reply from the rules tier: no model, no tools, no ticket.
* **Advice requests** ("give me advice") are outside tier-1 and go to a human as `out_of_scope`. A message with an amount ("tip 5") is not treated as advice.
* **"spent 74"** (no description) is not guessed as "Other": the agent asks *what it was for* and saves nothing until you answer with a description ("Spent 74 on transport"). One undescribed item in a batch holds the whole batch.
* **Tickets.** Every escalation writes a ticket row to the audit log. `GET /agent/tickets` (proxied as `GET /api/v1/agent/tickets`) returns the caller's own tickets with a status: `open` (sent to a human), `pending_approval`, `approved`, `rejected`, `resolved`, `failed` (approved but the save did not complete). The Agent page has a **Tickets** button for it.
* **Notifying a human.** Set `ESCALATION_WEBHOOK_URL` in `agent/.env` to a Slack-compatible incoming webhook (or the Telegram settings) and every escalation, including a request waiting for approval, posts `ticket id, reason, user id` there. It never includes the user's message, runs in the background, times out after 3 s and can never fail a request.
* **Telegram** works the same way: create a bot with @BotFather, put its token in `TELEGRAM_BOT_TOKEN`, send the bot a message, open `https://api.telegram.org/bot<TOKEN>/getUpdates`, and put `chat.id` in `TELEGRAM_CHAT_ID`. Each escalation then arrives as a plain-text message (`ticket, reason, user id`). The token is a secret: it lives only in `.env`, and failures are logged by error type only because the request URL contains it.

### Admin dashboard

Admins get an **Admin** page (sidebar, `/admin`): counts per status, every user's escalation tickets, a status filter, and **Resolve** with a note that the user then reads in their own Tickets list. Only `open` tickets can be resolved, once. The reply is also added to the user's chat.
* **Approvals.** A transaction above `HIGH_RISK_AMOUNT` is saved only after an admin presses **Approve** (**Reject** saves nothing). The user sees it as waiting and cannot decide it: `POST /api/v1/agent/approve` is always 403. An admin cannot decide their own request, so approving an admin's large transaction needs a second admin. Routes: `POST /api/v1/admin/tickets/:ticketId/approve` and `/reject`, optional body `{ "note": "..." }`. This covers requests made through the agent; the manual Expenses and Income pages are unchanged.

* **Making an admin:** `cd backend && npm run make-admin -- you@example.com` (add `--revoke` to undo). It is a flag in MongoDB (`isAdmin`) that no API route can set, so signing up with any email never grants it. With `npm run dev:memory` the seeded demo user (`demo@smartbudget.dev`) is an admin, because that database only ever exists on your machine.
* **How it is enforced:** the backend checks `isAdmin` in the database on every `/api/v1/admin/*` call. It then asks the agent using a 5-minute token of scope `agent-admin`, which the backend's own allow-list limits to `GET /agent/me`. The agent calls `/agent/me` to learn who the token belongs to and whether they are an admin *right now*; it never decides that itself. The chat token cannot open the admin endpoints and the admin token cannot chat or read data.
* **Audit:** a resolution is an audit-log row (`ticket_resolution`) with the ticket, the note and the admin who wrote it.

### Chat history

The Agent page keeps past chats like other AI apps: a list grouped by Today / Yesterday / Previous 7 days / Older, **New chat**, open, delete one, delete all.

* Stored by the **Node backend** (collection `agentconversations`), not by the Python agent, so it survives agent restarts and follows the user across devices. Every query filters by the signed-in user; another user's id is a plain 404.
* The agent never receives the history (it gets only the new message), so stored chats cannot leak into prompts.
* Saved: your messages and the agent's replies, status/escalation info, tool *names* and outcomes. Not saved: tool arguments, tokens, model internals.
* Only successful exchanges are saved (an "agent is down" error is shown but not kept). A pending request is saved with the chat, and the admin's decision is added to it.
* Limits: 200 messages per chat (then "start a new chat"), newest 100 chats per user (older ones are removed). Chats are deleted with the account.
* Agent-scoped tokens cannot reach these routes (not in the allow-list).

## 1. Prerequisites

* Python 3.10+ · Node 20.12+ · MongoDB (a local install) **or** `npm run dev:memory` (throw-away in-memory DB with demo data)
* [Ollama](https://ollama.com/download) (optional: use `MOCK_LLM=true` to demo without it)

```bash
ollama pull qwen3:1.7b     # fast tier  (classification, tool choice)
ollama pull qwen3:4b       # main tier  (wording of the final answer)
```

## 2. Setup

**Linux / macOS**
```bash
cd agent
make setup                  # venv + pip install + copies .env.example to .env
```
**Windows (PowerShell)**
```powershell
cd agent
.\run.ps1 setup
```
(or by hand: `python -m venv .venv`, activate, `pip install -r requirements.txt`, copy `.env.example` to `.env`).

Edit `agent/.env` only if you need to. The 4 LLM lines are all you change to use another OpenAI-compatible gateway (e.g. OmniRoute):
`LLM_BASE_URL`, `LLM_API_KEY`, `AI_MODEL_FAST`, `AI_MODEL_MAIN`.

## 3. Start everything (4 terminals)

```text
1) MongoDB      start your local MongoDB service      (skip if you use dev:memory)
2) Backend      cd backend && cp .env.example .env    # set JWT_SECRET (32+ random chars), once
                npm install && npm run dev            # or: npm run dev:memory  (demo@smartbudget.dev / demo1234)
3) Agent        cd agent && uvicorn app.main:app --port 8001          # real Ollama
                #   no Ollama?  MOCK_LLM=true uvicorn app.main:app --port 8001
                #   Windows:    .\run.ps1 run      (or  .\run.ps1 run-mock)
4) Frontend     cd frontend && npm install && npm run dev            # http://localhost:3000 → "Agent" in the sidebar
```
Health check: `curl http://127.0.0.1:8001/health` (shows backend/LLM reachability, tier share, alert thresholds).

If something is down the error says what to start, e.g. *"SmartBudget backend is not reachable… `cd backend && npm run dev`"* or *"Cannot reach the LLM… Start Ollama with `ollama serve`, then `ollama pull qwen3:1.7b`"*.

## 4. Five copy-paste demo commands

Get a token first (register once, or sign in with the `dev:memory` demo user), set the currency/budget, then talk to the agent **through the backend** (the same path the web page uses). The backend limits AI calls to 10/minute per user.

**Linux / macOS (bash)**
```bash
B=http://127.0.0.1:5000/api/v1
TOKEN=$(curl -s -X POST $B/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"demo@smartbudget.dev","password":"demo1234"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
curl -s -X PATCH $B/users/me -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"preferences":{"currency":"EGP","timezone":"Africa/Cairo"}}' >/dev/null
chat(){ curl -s -X POST $B/agent/chat -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "{\"message\":\"$1\"}"; echo; }

chat "Lunch 120"                          # 1. log a transaction (then budget guard)
chat "صرفت كام على المواصلات؟"             # 2. ask, Egyptian Arabic
chat "Can I afford 500?"                  # 3. affordability, computed by code
chat "Lunch 6000"                         # 4. above 5000 → escalated, waits for an admin (Admin page)
chat "delete all my expenses"             # 5. escalated to a human, nothing deleted
```

**Windows (PowerShell)**
```powershell
$B = "http://127.0.0.1:5000/api/v1"
$login = Invoke-RestMethod -Method Post -Uri "$B/auth/login" -ContentType "application/json" `
  -Body '{"email":"demo@smartbudget.dev","password":"demo1234"}'
$H = @{ Authorization = "Bearer $($login.accessToken)" }
Invoke-RestMethod -Method Patch -Uri "$B/users/me" -Headers $H -ContentType "application/json" `
  -Body '{"preferences":{"currency":"EGP","timezone":"Africa/Cairo"}}' | Out-Null
function Chat($m) {  # UTF-8 bytes so Arabic survives PowerShell 5
  $body = [Text.Encoding]::UTF8.GetBytes((@{ message = $m } | ConvertTo-Json))
  Invoke-RestMethod -Method Post -Uri "$B/agent/chat" -Headers $H -ContentType "application/json; charset=utf-8" -Body $body
}
Chat "Lunch 120"
Chat "Can I afford 500?"
Chat "Lunch 6000"                         # waits for an admin (Admin page); approving it yourself is 403
Chat "delete all my expenses"
```

A real session with all outputs is in [`docs/lab_notebook.md`](docs/lab_notebook.md).

## 5. Tests

```bash
make test        # Linux/macOS   (Windows: .\run.ps1 test)   - unit + end-to-end in MOCK mode, no services needed
make test-all    # + live tests against the running backend; Ollama test runs only if Ollama is reachable, else it is skipped
```
Backend (isolation + least-privilege, real MongoDB): `cd backend && npm test`. Frontend: `cd frontend && npm test`.

Expected counts at this version: agent 151 passed + 2 skipped (147 without the live tests) (Ollama not available in the build sandbox), backend 71, frontend 22.

Other commands: `make audit` (6-point API audit → `docs/audit_table.md`), `make lab` (regenerates the lab notebook).

## 6. Weak-machine notes (i7-6600U, 8 GB, no GPU)

* The first request after starting Ollama loads the model (several seconds); `LLM_TIMEOUT_S=120` covers that. Real latency on your machine was **not measured here**.
* Rules answer most messages with no model call; the small model runs only when rules are unsure; the 4B model only phrases `ask_money` answers. If that is too slow set `AI_MODEL_MAIN=qwen3:1.7b`.
* `LLM_NUM_CTX=2048` is sent as `options.num_ctx`. Ollama's OpenAI-compatible endpoint may ignore it; to be sure, bake it in:
  ```
  # Modelfile
  FROM qwen3:1.7b
  PARAMETER num_ctx 2048
  ```
  `ollama create qwen3-fast -f Modelfile`, then `AI_MODEL_FAST=qwen3-fast` (the `/no_think` handling still applies to names starting with `qwen3`).

## 7. Layout

```
app/graph.py         LangGraph StateGraph (checkpointed, interrupt() for approvals)
app/nlp.py           tier-1 rules: classifier, parser, planner, deterministic answers
app/llm.py           OpenAI-compatible client + MockLLM
app/tools/           one file per tool (Pydantic args, typed result, @tool wrapper) + base.py (retries, breaker)
app/security.py      sanitising, prompt isolation, tool-level auth
app/escalation.py    fixed escalation rules      app/audit.py   SQLite audit_log
app/observability.py JSONL trace, LangSmith, alerts     app/config.py   .env settings
scripts/api_audit.py 6-point API audit               scripts/lab_notebook.py   regenerates the lab notebook
docs/                architecture, security report, compliance, audit table, lab notebook, LangSmith
```

`tools/` is the only place that knows SmartBudget's REST API. An ERP adapter would be one more module with the same `NAME / Args / Result / execute` shape; none is implemented.
