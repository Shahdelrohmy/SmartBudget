"""A user's own escalation tickets, read back from the audit log.

There is no separate ticket store: `escalation.escalate()` writes one `escalation` row per ticket and the
approval step writes a `human_approval` row, so the audit log is the single source of truth. Only the
caller's own rows are ever returned.
"""
from __future__ import annotations

import json

from . import audit

STATUS_FOR_RESULT = {"escalated": "open", "pending_approval": "pending_approval"}


def list_for_user(user_id: str, limit: int = 50) -> list[dict]:
    rows = audit.read_audit(user_id=user_id, limit=500)  # newest first
    decisions: dict[str, str] = {}
    tickets: list[dict] = []
    for r in rows:
        args = json.loads(r["args"] or "{}")
        ticket = args.get("ticket_id")
        if not ticket:
            continue
        if r["tool"] == "human_approval":
            decisions.setdefault(ticket, r["result_status"])  # newest decision wins
        elif r["tool"] == "escalation":
            tickets.append({
                "ticket_id": ticket, "reason": args.get("reason"), "created_at": r["ts"],
                "status": STATUS_FOR_RESULT.get(r["result_status"], r["result_status"]),
                "amounts": args.get("amounts"),
            })
    for t in tickets:
        if t["status"] == "pending_approval" and t["ticket_id"] in decisions:
            t["status"] = decisions[t["ticket_id"]]  # "approved" | "rejected"
    return tickets[:limit]
