"""Only an admin, and never the requester, can approve or reject a high-risk transaction."""
import pytest
from fastapi.testclient import TestClient

from app import tickets
from app.errors import PermissionDenied
from app.graph import get_graph, run_approval, run_chat
from app.main import app
from tests.conftest import audit_rows, make_ctx


@pytest.fixture
def client(fake):
    return TestClient(app)


@pytest.fixture
def boss(fake):
    agent, full = fake.add_user("boss")
    fake.admins.add("boss")
    return {"id": "boss", "agent": agent, "full": full}


@pytest.fixture
def pending(fake, user_a):
    return run_chat(make_ctx(user_a), "Lunch 6000")


def _headers(owner_token, admin="boss"):
    return {"Authorization": f"Bearer admin-token-{admin}", "X-Owner-Token": owner_token}


def _decide(client, ticket_id, headers, approve=True, **extra):
    return client.post(f"/admin/tickets/{ticket_id}/decision", json={"approve": approve, **extra}, headers=headers)


def _status():
    return tickets.list_for_user("userA")[0]["status"]


def test_nothing_is_saved_while_the_request_waits(fake, pending):
    assert pending["awaiting_approval"] and fake.expenses("userA") == []
    assert ("POST", "/expenses") not in fake.calls and _status() == "pending_approval"


def test_the_requester_gets_403_on_every_direct_route(client, fake, user_a, boss, pending):
    mine = {"Authorization": f"Bearer {user_a['agent']}"}
    body = {"thread_id": pending["thread_id"], "approve": True}
    assert client.post("/agent/approve", json=body, headers=mine).status_code == 403
    for token in (user_a["agent"], user_a["full"], "admin-token-userA"):
        headers = {"Authorization": f"Bearer {token}", "X-Owner-Token": user_a["agent"]}
        for approve in (True, False):
            assert _decide(client, pending["ticket_id"], headers, approve).status_code == 403, token
    assert fake.expenses("userA") == [] and _status() == "pending_approval"
    assert audit_rows("human_approval") == []


def test_the_graph_itself_refuses_self_approval(fake, user_a, pending):
    with pytest.raises(PermissionDenied):
        run_approval(make_ctx(user_a), pending["thread_id"], True, approver_id="userA")
    assert fake.expenses("userA") == [] and _status() == "pending_approval"


def test_resuming_without_a_reviewer_counts_as_no(fake, user_a, pending):
    from langgraph.types import Command

    from app.security import use_context
    with use_context(make_ctx(user_a)):
        get_graph().invoke(Command(resume={"approved": True}), {"configurable": {"thread_id": pending["thread_id"]}})
    assert fake.expenses("userA") == []


def test_an_admin_cannot_approve_their_own_request(client, fake, boss):
    mine = run_chat(make_ctx(boss), "Lunch 6000")
    assert _decide(client, mine["ticket_id"], _headers(boss["agent"])).status_code == 403
    assert fake.expenses("boss") == []


def test_admin_approves_and_it_is_saved_once_in_the_requesters_account(client, fake, user_a, boss, pending):
    res = _decide(client, pending["ticket_id"], _headers(user_a["agent"]), note="Checked with the receipt.")
    assert res.status_code == 200 and res.json()["status"] == "approved" and res.json()["user_id"] == "userA"
    assert [e["amount"] for e in fake.expenses("userA")] == [6000] and fake.expenses("boss") == []
    [mine] = tickets.list_for_user("userA")
    assert mine["status"] == "approved" and mine["resolution"]["note"] == "Checked with the receipt."
    assert '"by": "boss"' in audit_rows("human_approval")[0]["args"]
    assert _decide(client, pending["ticket_id"], _headers(user_a["agent"])).status_code == 409
    assert len(fake.expenses("userA")) == 1


def test_admin_rejects_and_nothing_is_saved(client, fake, user_a, boss, pending):
    res = _decide(client, pending["ticket_id"], _headers(user_a["agent"]), approve=False)
    assert res.json()["status"] == "rejected" and fake.expenses("userA") == [] and _status() == "rejected"
    assert _decide(client, pending["ticket_id"], _headers(user_a["agent"])).status_code == 409
    assert fake.expenses("userA") == []


def test_the_owner_token_must_match_the_requester(client, fake, user_a, user_b, boss, pending):
    assert _decide(client, pending["ticket_id"], _headers(user_b["agent"])).status_code == 403
    assert _decide(client, pending["ticket_id"], {"Authorization": "Bearer admin-token-boss"}).status_code == 401
    assert fake.expenses("userA") == [] and fake.expenses("userB") == []


def test_a_failed_save_is_reported_as_failed_not_approved(client, fake, user_a, boss, pending, monkeypatch):
    from app.errors import BackendUnavailable
    from app.tools import add_transaction

    def boom(args):
        raise BackendUnavailable("down")

    monkeypatch.setattr(add_transaction, "execute", boom)
    res = _decide(client, pending["ticket_id"], _headers(user_a["agent"]))
    assert res.json()["status"] == "failed" and fake.expenses("userA") == []
    ticket = next(t for t in tickets.list_for_user("userA") if t["ticket_id"] == pending["ticket_id"])
    assert ticket["status"] == "failed"


def test_the_admin_sees_what_they_are_deciding(client, boss, pending):
    res = client.get(f"/admin/tickets/{pending['ticket_id']}", headers={"Authorization": "Bearer admin-token-boss"})
    [line] = res.json()["lines"]
    assert line["amount"] == 6000 and line["category"] == "Dining" and res.json()["user_id"] == "userA"


def test_users_never_see_each_others_tickets_or_replies(client, user_a, user_b, boss):
    t = run_chat(make_ctx(user_a), "give me advice")["ticket_id"]
    client.post(f"/admin/tickets/{t}/resolve", json={"note": "for A only"},
                headers={"Authorization": "Bearer admin-token-boss"})
    other = client.get("/agent/tickets", headers={"Authorization": f"Bearer {user_b['agent']}"})
    assert other.json() == {"tickets": []}
    mine = client.get("/agent/tickets", headers={"Authorization": f"Bearer {user_a['agent']}"}).json()
    assert mine["tickets"][0]["resolution"]["note"] == "for A only"
    assert client.get(f"/admin/tickets/{t}", headers={"Authorization": f"Bearer {user_b['agent']}"}).status_code == 403
