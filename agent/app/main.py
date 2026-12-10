"""FastAPI service: POST /agent/chat, GET /agent/guard, GET /agent/tickets, /admin/tickets*, GET /health."""
from __future__ import annotations

import logging

from fastapi import FastAPI, Header, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import budget_guard, observability, tickets
from .config import get_settings
from .errors import (AgentError, AuthError, BackendRejected, BackendUnavailable, CircuitOpen, LLMUnavailable,
                     PermissionDenied)
from .graph import UnknownThread, run_chat
from .llm import get_llm
from .security import authenticate, authenticate_admin, use_context
from .tools.base import backend

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("smartbudget.agent")

app = FastAPI(title="SmartBudget AI Agent", version="1.0.0")

STATUS = {AuthError: 401, PermissionDenied: 403, BackendUnavailable: 503, CircuitOpen: 503,
          LLMUnavailable: 503, UnknownThread: 404, BackendRejected: 400, tickets.TicketNotFound: 404,
          tickets.TicketConflict: 409}


@app.on_event("startup")
def _startup() -> None:
    s = get_settings()
    ls = observability.langsmith_enabled()
    log.info("agent starting | backend=%s | llm=%s (%s) | fast=%s main=%s | langsmith=%s",
             s.backend_url, "MOCK" if s.mock_llm else s.llm_base_url, "mock" if s.mock_llm else "openai-compatible",
             s.ai_model_fast, s.ai_model_main, "on" if ls else "off")
    if not backend().ping():
        log.warning("SmartBudget backend is NOT reachable at %s. Start it: cd backend && npm run dev", s.backend_url)
    if not s.mock_llm and not get_llm().ping():
        log.warning("LLM server NOT reachable at %s. Start it: `ollama serve` then `ollama pull %s` and "
                    "`ollama pull %s` (or set MOCK_LLM=true to demo without Ollama).",
                    s.llm_base_url, s.ai_model_fast, s.ai_model_main)


@app.exception_handler(AgentError)
async def _agent_error(_: Request, exc: AgentError):
    status = next((c for t, c in STATUS.items() if isinstance(exc, t)), 500)
    return JSONResponse(status_code=status, content={"error": {"code": exc.code, "message": exc.detail}})


def _auth(authorization: str | None):
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise AuthError("Missing bearer token. Get one with POST /api/v1/agent/token on the backend.")
    return authenticate(token)


class ChatBody(BaseModel):
    message: str = Field(min_length=1, max_length=2000)


@app.post("/agent/chat")
def chat(body: ChatBody, authorization: str | None = Header(None)):
    ctx = _auth(authorization)
    return run_chat(ctx, body.message)


@app.post("/agent/approve")
def approve(authorization: str | None = Header(None)):
    """Kept only to refuse clearly: users cannot approve their own requests."""
    _auth(authorization)
    raise PermissionDenied("Only an admin can approve or reject a request.")


@app.get("/agent/guard")
def guard(authorization: str | None = Header(None)):
    ctx = _auth(authorization)
    with use_context(ctx):
        return budget_guard.run().model_dump()


@app.get("/agent/tickets")
def my_tickets(authorization: str | None = Header(None)):
    """The caller's own escalation tickets (never anyone else's)."""
    ctx = _auth(authorization)
    return {"tickets": tickets.list_for_user(ctx.user_id)}


def _admin(authorization: str | None) -> str:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise AuthError("Missing bearer token.")
    return authenticate_admin(token)


class ResolveBody(BaseModel):
    note: str = Field(min_length=1, max_length=500)


@app.get("/admin/tickets")
def admin_tickets(status: str | None = None, limit: int = 200, authorization: str | None = Header(None)):
    """Every user's tickets. Admin-proof token required (see security.authenticate_admin)."""
    _admin(authorization)
    if status is not None and status not in tickets.STATUSES:
        raise BackendRejected("Unknown status filter.")
    return tickets.list_all(status, max(1, min(limit, 500)))


class DecisionBody(BaseModel):
    approve: bool
    note: str | None = Field(None, max_length=500)


@app.get("/admin/tickets/{ticket_id}")
def admin_ticket(ticket_id: str, authorization: str | None = Header(None)):
    _admin(authorization)
    ticket = tickets.get(ticket_id)
    ticket.pop("thread_id", None)
    return ticket


@app.post("/admin/tickets/{ticket_id}/decision")
def admin_decide(ticket_id: str, body: DecisionBody, authorization: str | None = Header(None),
                 x_owner_token: str | None = Header(None)):
    """Approve or reject. Needs the admin proof AND the requester's agent token (the backend mints both),
    so the transaction is written to the requester's account with their least-privilege token."""
    admin_id = _admin(authorization)
    if not x_owner_token:
        raise AuthError("Missing the requester's agent token.")
    owner = authenticate(x_owner_token)
    return tickets.decide(ticket_id, body.approve, admin_id=admin_id, owner=owner,
                          note=(body.note or "").strip() or None)


@app.post("/admin/tickets/{ticket_id}/resolve")
def admin_resolve(ticket_id: str, body: ResolveBody, authorization: str | None = Header(None)):
    admin_id = _admin(authorization)
    return tickets.resolve(ticket_id, body.note.strip(), admin_id)


@app.get("/health")
def health():
    s = get_settings()
    be = backend().ping()
    llm_ok = True if s.mock_llm else get_llm().ping()
    alerts = observability.health_alerts()
    status = "ok" if be and llm_ok and not alerts["active_daily_alerts"] else "degraded"
    return {
        "status": status,
        "backend": {"url": s.backend_url, "reachable": be,
                    "circuit_open": backend().breaker.is_open,
                    **({} if be else {"hint": "Start MongoDB and the backend: cd backend && npm run dev"})},
        "llm": {"mode": "mock" if s.mock_llm else "openai-compatible", "base_url": s.llm_base_url,
                "fast": s.ai_model_fast, "main": s.ai_model_main, "reachable": llm_ok,
                **({} if llm_ok else {"hint": f"Start Ollama: ollama serve; ollama pull {s.ai_model_fast}; "
                                              f"ollama pull {s.ai_model_main}"})},
        "langsmith": observability.langsmith_enabled(),
        "escalation": {"high_risk_amount": s.high_risk_amount, "confidence_threshold": s.confidence_threshold,
                       "max_tool_calls": s.max_tool_calls},
        "tiers": observability.tier_share(),
        "alerts": alerts,
    }
