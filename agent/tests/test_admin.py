"""Admin dashboard API: every user's tickets, counts, resolving with a note the user can read."""
import pytest
from fastapi.testclient import TestClient

from app import tickets
from app.graph import run_approval, run_chat
from app.main import app
from tests.conftest import audit_rows, make_ctx


@pytest.fixture
def client(fake):
    return TestClient(app)


@pytest.fixture
def admin(fake, user_a):
    fake.add_user("boss")
    fake.admins.add("boss")
    return {"Authorization": "Bearer admin-token-boss"}


def _ids(res):
    return [t["ticket_id"] for t in res.json()["tickets"]]


def test_admin_sees_every_users_tickets_and_counts(client, admin, user_a, user_b):
    run_chat(make_ctx(user_a), "give me advice")
    run_chat(make_ctx(user_b), "اديني نصيحه")
    big = run_chat(make_ctx(user_a), "Lunch 6000")
    run_approval(make_ctx(user_a), big["thread_id"], True, approver_id="boss")

    res = client.get("/admin/tickets", headers=admin)
    body = res.json()
    assert res.status_code == 200 and body["total"] == 3
    assert body["counts"] == {"open": 2, "pending_approval": 0, "approved": 1, "rejected": 0, "resolved": 0,
                              "failed": 0}
    assert {t["user_id"] for t in body["tickets"]} == {"userA", "userB"}
    assert [t["ticket_id"] for t in client.get("/admin/tickets?status=approved", headers=admin).json()["tickets"]] \
        == [big["ticket_id"]]


def test_non_admins_and_wrong_tokens_are_refused(client, user_a, fake):
    fake.add_user("boss")  # exists, but is NOT in fake.admins
    for headers, code in (({}, 401), ({"Authorization": "Bearer nope"}, 401),
                          ({"Authorization": "Bearer admin-token-boss"}, 403),      # not an admin
                          ({"Authorization": f"Bearer {user_a['agent']}"}, 403),    # the chat token is not an admin token
                          ({"Authorization": f"Bearer {user_a['full']}"}, 403)):
        assert client.get("/admin/tickets", headers=headers).status_code == code, headers
        assert client.post("/admin/tickets/ESC-AAAAAAAA/resolve", json={"note": "x"}, headers=headers).status_code == code


def test_bad_status_filter(client, admin):
    assert client.get("/admin/tickets?status=bogus", headers=admin).status_code == 400


def test_resolving_closes_the_ticket_and_the_user_sees_the_note(client, admin, user_a):
    res = run_chat(make_ctx(user_a), "give me advice")
    r = client.post(f"/admin/tickets/{res['ticket_id']}/resolve", json={"note": "  Try the Savings page.  "},
                    headers=admin)
    assert r.status_code == 200
    assert r.json() == {"ticket_id": res["ticket_id"], "status": "resolved", "user_id": "userA"}

    [mine] = tickets.list_for_user("userA")
    assert mine["status"] == "resolved" and mine["resolution"]["note"] == "Try the Savings page."
    assert "user_id" not in mine
    [row] = audit_rows("ticket_resolution")
    assert row["user_id"] == "userA" and '"by": "boss"' in row["args"]  # who resolved it is on record
    assert client.get("/admin/tickets", headers=admin).json()["counts"]["resolved"] == 1


def test_a_ticket_can_only_be_resolved_once_and_only_if_open(client, admin, user_a):
    open_t = run_chat(make_ctx(user_a), "give me advice")["ticket_id"]
    pending = run_chat(make_ctx(user_a), "Lunch 6000")["ticket_id"]
    url = "/admin/tickets/{}/resolve"
    assert client.post(url.format(open_t), json={"note": "ok"}, headers=admin).status_code == 200
    assert client.post(url.format(open_t), json={"note": "again"}, headers=admin).status_code == 409
    assert client.post(url.format(pending), json={"note": "no"}, headers=admin).status_code == 409  # approve/reject instead
    assert client.post(url.format("ESC-00000000"), json={"note": "x"}, headers=admin).status_code == 404
    assert len(audit_rows("ticket_resolution")) == 1


def test_resolve_needs_a_note(client, admin, user_a):
    t = run_chat(make_ctx(user_a), "give me advice")["ticket_id"]
    for body in ({}, {"note": ""}, {"note": "x" * 501}):
        assert client.post(f"/admin/tickets/{t}/resolve", json=body, headers=admin).status_code == 422


def test_a_user_still_only_sees_their_own_tickets(user_a, user_b):
    run_chat(make_ctx(user_a), "give me advice")
    assert tickets.list_for_user("userB") == []
