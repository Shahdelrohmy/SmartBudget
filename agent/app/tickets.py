"""A user's own escalation tickets, read back from the audit log.

There is no separate ticket store: `escalation.escalate()` writes one `escalation` row per ticket, an admin's
decision writes a `human_approval` row and an admin's reply a `ticket_resolution` row, so the audit log is the
single source of truth. A user is only ever given their own rows.
"""
from __future__ import annotations

import json
import threading

from . import audit
from .errors import AgentError, PermissionDenied
from .graph import run_approval
from .security import AuthContext

STATUS_FOR_RESULT = {"escalated": "open", "pending_approval": "pending_approval"}
TICKET_TOOLS = ("escalation", "human_approval", "ticket_resolution")
STATUSES = ("open", "pending_approval", "approved", "rejected", "resolved", "failed")
_decision_lock = threading.Lock()  # two admins must not decide the same request at once


class TicketNotFound(AgentError):
    code = "NOT_FOUND"
    user_message = "No such ticket."


class TicketConflict(AgentError):
    code = "CONFLICT"
    user_message = "This ticket cannot be changed."


def _build(rows: list[dict]) -> list[dict]:
    """Rows are newest first. Combines each ticket with its approval decision or admin resolution."""
    decisions: dict[str, str] = {}
    notes: dict[str, dict] = {}
    resolutions: dict[str, dict] = {}
    tickets: list[dict] = []
    for r in rows:
        args = json.loads(r["args"] or "{}")
        ticket = args.get("ticket_id")
        if not ticket:
            continue
        if r["tool"] == "human_approval":
            decisions.setdefault(ticket, r["result_status"])  # newest decision wins
            if args.get("note"):
                notes.setdefault(ticket, {"note": args["note"], "at": r["ts"]})
        elif r["tool"] == "ticket_resolution":
            resolutions.setdefault(ticket, {"note": args.get("note"), "at": r["ts"]})
        elif r["tool"] == "escalation":
            tickets.append({
                "ticket_id": ticket, "user_id": r["user_id"], "reason": args.get("reason"), "created_at": r["ts"],
                "status": STATUS_FOR_RESULT.get(r["result_status"], r["result_status"]),
                "amounts": args.get("amounts"), "lines": args.get("lines"), "resolution": None,
                "thread_id": r["request_id"],
            })
    for t in tickets:
        if t["status"] == "pending_approval" and t["ticket_id"] in decisions:
            t["status"] = decisions[t["ticket_id"]]  # "approved" | "rejected" | "failed"
            t["resolution"] = notes.get(t["ticket_id"])
        elif t["status"] == "open" and t["ticket_id"] in resolutions:
            t["status"] = "resolved"
            t["resolution"] = resolutions[t["ticket_id"]]
    return tickets


def list_for_user(user_id: str, limit: int = 50) -> list[dict]:
    """A user's own tickets. The resolution note is what the admin wrote for them; user_id is not repeated."""
    out = _build(audit.read_audit(user_id=user_id, limit=1000, tools=TICKET_TOOLS))[:limit]
    for t in out:
        t.pop("user_id", None)
        t.pop("thread_id", None)
    return out


def list_all(status: str | None = None, limit: int = 200) -> dict:
    """Admin view: every user's tickets, newest first, with counts per status."""
    tickets = _build(audit.read_audit(limit=20000, tools=TICKET_TOOLS))
    counts = {s: 0 for s in STATUSES}
    for t in tickets:
        counts[t["status"]] = counts.get(t["status"], 0) + 1
    shown = [t for t in tickets if status is None or t["status"] == status][:limit]
    for t in shown:
        t.pop("thread_id", None)
    return {"tickets": shown, "counts": counts, "total": len(tickets)}


def get(ticket_id: str) -> dict:
    """One ticket, whoever it belongs to. Callers must already have checked that the requester is an admin."""
    match = next((t for t in _build(audit.read_audit(limit=20000, tools=TICKET_TOOLS))
                  if t["ticket_id"] == ticket_id), None)
    if match is None:
        raise TicketNotFound()
    return match


def resolve(ticket_id: str, note: str, admin_id: str) -> dict:
    """An admin closes an open (escalated) ticket with a note the user can read. Pending approvals are
    approved or rejected instead (see `decide`)."""
    with _decision_lock:
        match = get(ticket_id)
        if match["status"] != "open":
            raise TicketConflict(f"Ticket {ticket_id} is {match['status']}; only open tickets can be resolved.")
        audit.log_tool_call(user_id=match["user_id"], tool="ticket_resolution",
                            args={"ticket_id": ticket_id, "note": note, "by": admin_id},
                            result_status="resolved", latency_ms=0, request_id=None)
    return {"ticket_id": ticket_id, "status": "resolved", "user_id": match["user_id"]}


def decide(ticket_id: str, approve: bool, *, admin_id: str, owner: AuthContext, note: str | None = None) -> dict:
    """An admin approves or rejects another user's pending transaction. Nothing is saved before this."""
    with _decision_lock:
        match = get(ticket_id)
        if match["user_id"] == admin_id:
            raise PermissionDenied("You cannot approve or reject your own request. Ask another admin.")
        if owner.user_id != match["user_id"]:
            raise PermissionDenied("That token does not belong to the user who made this request.")
        if match["status"] != "pending_approval":
            raise TicketConflict(f"Ticket {ticket_id} is {match['status']}; only pending requests can be decided.")

        def failed() -> None:
            audit.log_tool_call(user_id=match["user_id"], tool="human_approval",
                                args={"ticket_id": ticket_id, "by": admin_id, "note": note},
                                result_status="failed", latency_ms=0, request_id=match["thread_id"])

        try:
            result = run_approval(owner, match["thread_id"], approve, approver_id=admin_id, note=note)
        except Exception:
            if get(ticket_id)["status"] == "approved":  # approved, but the save never finished
                failed()
            raise
        status = "approved" if approve else "rejected"
        if approve and result["status"] != "ok":  # e.g. the backend was down: do not claim it was saved
            failed()
            status = "failed"
    return {"ticket_id": ticket_id, "status": status, "user_id": match["user_id"],
            "thread_id": match["thread_id"], "result": result}
