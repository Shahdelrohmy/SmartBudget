"""A user's own escalation tickets, read back from the audit log.

There is no separate ticket store: `escalation.escalate()` writes one `escalation` row per ticket and the
approval step writes a `human_approval` row, so the audit log is the single source of truth. Only the
caller's own rows are ever returned.
"""
from __future__ import annotations

import json

from . import audit

from .errors import AgentError

STATUS_FOR_RESULT = {"escalated": "open", "pending_approval": "pending_approval"}
TICKET_TOOLS = ("escalation", "human_approval", "ticket_resolution")
STATUSES = ("open", "pending_approval", "approved", "rejected", "resolved")


class TicketNotFound(AgentError):
    code = "NOT_FOUND"
    user_message = "No such ticket."


class TicketConflict(AgentError):
    code = "CONFLICT"
    user_message = "This ticket cannot be resolved."


def _build(rows: list[dict]) -> list[dict]:
    """Rows are newest first. Combines each ticket with its approval decision or admin resolution."""
    decisions: dict[str, str] = {}
    resolutions: dict[str, dict] = {}
    tickets: list[dict] = []
    for r in rows:
        args = json.loads(r["args"] or "{}")
        ticket = args.get("ticket_id")
        if not ticket:
            continue
        if r["tool"] == "human_approval":
            decisions.setdefault(ticket, r["result_status"])  # newest decision wins
        elif r["tool"] == "ticket_resolution":
            resolutions.setdefault(ticket, {"note": args.get("note"), "at": r["ts"]})
        elif r["tool"] == "escalation":
            tickets.append({
                "ticket_id": ticket, "user_id": r["user_id"], "reason": args.get("reason"), "created_at": r["ts"],
                "status": STATUS_FOR_RESULT.get(r["result_status"], r["result_status"]),
                "amounts": args.get("amounts"), "resolution": None,
            })
    for t in tickets:
        if t["status"] == "pending_approval" and t["ticket_id"] in decisions:
            t["status"] = decisions[t["ticket_id"]]  # "approved" | "rejected"
        elif t["status"] == "open" and t["ticket_id"] in resolutions:
            t["status"] = "resolved"
            t["resolution"] = resolutions[t["ticket_id"]]
    return tickets


def list_for_user(user_id: str, limit: int = 50) -> list[dict]:
    """A user's own tickets. The resolution note is what the admin wrote for them; user_id is not repeated."""
    out = _build(audit.read_audit(user_id=user_id, limit=1000, tools=TICKET_TOOLS))[:limit]
    for t in out:
        t.pop("user_id", None)
    return out


def list_all(status: str | None = None, limit: int = 200) -> dict:
    """Admin view: every user's tickets, newest first, with counts per status."""
    tickets = _build(audit.read_audit(limit=20000, tools=TICKET_TOOLS))
    counts = {s: 0 for s in STATUSES}
    for t in tickets:
        counts[t["status"]] = counts.get(t["status"], 0) + 1
    shown = [t for t in tickets if status is None or t["status"] == status][:limit]
    return {"tickets": shown, "counts": counts, "total": len(tickets)}


def resolve(ticket_id: str, note: str, admin_id: str) -> dict:
    """An admin closes an open (escalated) ticket with a note the user can read. Pending approvals belong to
    the user, so they cannot be resolved here."""
    match = next((t for t in _build(audit.read_audit(limit=20000, tools=TICKET_TOOLS))
                  if t["ticket_id"] == ticket_id), None)
    if match is None:
        raise TicketNotFound()
    if match["status"] != "open":
        raise TicketConflict(f"Ticket {ticket_id} is {match['status']}; only open tickets can be resolved.")
    audit.log_tool_call(user_id=match["user_id"], tool="ticket_resolution",
                        args={"ticket_id": ticket_id, "note": note, "by": admin_id},
                        result_status="resolved", latency_ms=0, request_id=None)
    return {"ticket_id": ticket_id, "status": "resolved"}
