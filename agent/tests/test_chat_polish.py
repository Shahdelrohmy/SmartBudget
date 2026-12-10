"""Greetings and advice, "what was it for?", and the escalation tickets list + webhook."""
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from fastapi.testclient import TestClient

from app import escalation, security, tickets
from app.config import get_settings
from app.graph import run_approval, run_chat
from app.main import app
from app.nlp import classify_by_rules, has_description, smalltalk_kind
from tests.conftest import audit_rows, make_ctx


# --- greetings never become tickets ---------------------------------------------------------------
@pytest.mark.parametrize("text, kind", [
    ("ازيك؟", "greeting"), ("اهلا", "greeting"), ("السلام عليكم", "greeting"), ("hello", "greeting"),
    ("Hi!", "greeting"), ("good morning", "greeting"), ("how are you?", "greeting"),
    ("شكرا", "thanks"), ("thanks a lot", "thanks"), ("باي", "bye"),
    ("help", "help"), ("بتعمل ايه؟", "help"), ("what can you do?", "help"),
])
def test_smalltalk_is_recognised(text, kind):
    assert smalltalk_kind(text) == kind
    c = classify_by_rules(text)
    assert c.intent == "smalltalk" and c.confidence >= 0.7 and c.reason is None


@pytest.mark.parametrize("text", [
    "hello 5", "hi, how much did I spend?", "ازيك صرفت كام على الاكل؟", "Lunch 120", "delete everything",
    "hello you idiot", "hi can you tell me about the whole month of spending so far please",
])
def test_smalltalk_does_not_swallow_real_requests(text):
    assert smalltalk_kind(text) is None or classify_by_rules(text).reason is not None


def test_greeting_gets_a_friendly_reply_and_no_ticket(ctx_a, fake):
    for text, needle in (("ازيك؟", "SmartBudget"), ("hello", "Lunch 120"), ("شكرا", "العفو"), ("thanks", "welcome")):
        res = run_chat(ctx_a, text)
        assert res["status"] == "ok" and needle in res["reply"], res
        assert res.get("ticket_id") is None and res["tool_calls"] == []
    assert audit_rows("escalation") == [] and fake.expenses("userA") == []


def test_greeting_uses_no_model(ctx_a):
    res = run_chat(ctx_a, "ازيك؟")
    assert res["tier"] == "rules" and res["tokens"] == 0


# --- advice is out of scope (a human), but a tip amount is not advice -------------------------------
@pytest.mark.parametrize("text", ["اديني نصيحه", "give me advice", "any tips?", "انصحني"])
def test_advice_is_out_of_scope(text, ctx_a):
    assert classify_by_rules(text).reason == "out_of_scope"
    res = run_chat(ctx_a, text)
    assert res["status"] == "escalated" and res["reason"] == "out_of_scope"


def test_cutback_question_is_still_answered(ctx_a):
    assert classify_by_rules("what can I cut back on?").intent == "ask_money"


def test_tip_amount_is_not_advice():
    assert classify_by_rules("tip 5").reason is None


# --- "what was it for?" ------------------------------------------------------------------------------
@pytest.mark.parametrize("text, expected", [
    ("صرفت 74", False), ("spent 74", False), ("دفعت ٧٤ جنيه", False), ("paid 40 usd", False),
    ("صرفت 74 على المواصلات", True), ("paid Ahmed 200", True), ("Lunch 120", True), ("اشتريت هدوم ب 500", True),
])
def test_has_description(text, expected):
    assert has_description(text) is expected


def test_expense_without_a_description_asks_instead_of_guessing(ctx_a, fake):
    res = run_chat(ctx_a, "صرفت 74")
    assert res["status"] == "needs_info" and "على إيه" in res["reply"] and res.get("ticket_id") is None
    assert fake.expenses("userA") == []
    res = run_chat(ctx_a, "spent 74")
    assert res["status"] == "needs_info" and "What was it for" in res["reply"]
    assert fake.expenses("userA") == [] and audit_rows("add_transaction") == []


def test_expense_with_a_known_or_described_category_is_saved(ctx_a, fake):
    run_chat(ctx_a, "صرفت 74 على المواصلات")
    run_chat(ctx_a, "paid Ahmed 200")  # unknown category but described: the small model picks one
    assert sorted(e["amount"] for e in fake.expenses("userA")) == [74, 200]
    assert fake.expenses("userA")[0]["category"] == "Transportation"


def test_large_amount_without_description_asks_before_any_approval(ctx_a, fake):
    res = run_chat(ctx_a, "صرفت 7999")
    assert res["status"] == "needs_info" and not res.get("awaiting_approval")
    assert audit_rows("escalation") == []


def test_one_undescribed_item_in_a_batch_asks_and_saves_nothing(ctx_a, fake):
    res = run_chat(ctx_a, "taxi 50 and spent 20")
    assert res["status"] == "needs_info" and fake.expenses("userA") == []


# --- tickets ------------------------------------------------------------------------------------------
def test_tickets_list_open_pending_approved_and_rejected(ctx_a, fake):
    run_chat(ctx_a, "اديني نصيحه")                       # open (out of scope)
    big = run_chat(ctx_a, "Lunch 6000")                   # pending approval -> approved
    run_approval(ctx_a, big["thread_id"], True, approver_id="boss")
    big2 = run_chat(ctx_a, "Dinner 7000")                 # -> rejected
    run_approval(ctx_a, big2["thread_id"], False, approver_id="boss")
    run_chat(ctx_a, "Taxi 9000")                          # still pending

    got = tickets.list_for_user("userA")
    by_reason = [(t["reason"], t["status"]) for t in got]
    assert by_reason == [("high_risk_amount", "pending_approval"), ("high_risk_amount", "rejected"),
                         ("high_risk_amount", "approved"), ("out_of_scope", "open")]
    assert got[0]["amounts"] == [9000] and all(t["ticket_id"].startswith("ESC-") for t in got)
    assert all("message" not in t and "text" not in t for t in got)  # never the user's words


def test_tickets_are_per_user(ctx_a, user_b):
    run_chat(ctx_a, "اديني نصيحه")
    assert tickets.list_for_user(user_b["id"]) == []
    assert len(tickets.list_for_user("userA")) == 1


def test_tickets_endpoint_needs_a_token_and_returns_only_mine(user_a, user_b, fake):
    run_chat(make_ctx(user_a), "give me advice")
    client = TestClient(app)
    assert client.get("/agent/tickets").status_code == 401
    mine = client.get("/agent/tickets", headers={"Authorization": f"Bearer {user_a['agent']}"})
    theirs = client.get("/agent/tickets", headers={"Authorization": f"Bearer {user_b['agent']}"})
    assert [t["reason"] for t in mine.json()["tickets"]] == ["out_of_scope"]
    assert theirs.json() == {"tickets": []}


# --- webhook --------------------------------------------------------------------------------------------
@pytest.fixture
def webhook(monkeypatch):
    """A real local HTTP server; the 'thread' runs inline so the test can assert right away."""
    got: list[dict] = []

    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            import json
            got.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.end_headers()

        def log_message(self, *a):
            pass

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    s = get_settings()
    monkeypatch.setattr(s, "escalation_webhook_url", f"http://127.0.0.1:{srv.server_port}/hook")
    monkeypatch.setattr(escalation, "_spawn", lambda fn, *a: fn(*a))
    yield got
    srv.shutdown()


def test_webhook_gets_ticket_and_reason_but_not_the_message(ctx_a, webhook):
    res = run_chat(ctx_a, "give me advice about my secret salary plan")
    [payload] = webhook
    assert res["ticket_id"] in payload["text"] and "out_of_scope" in payload["text"]
    assert "salary" not in payload["text"] and "secret" not in payload["text"]


def test_webhook_is_pinged_for_a_pending_approval(ctx_a, webhook):
    res = run_chat(ctx_a, "Lunch 6000")   # an admin has to decide it, so tell one
    [payload] = webhook
    assert res["ticket_id"] in payload["text"] and "high_risk_amount" in payload["text"]
    assert "Lunch" not in payload["text"]


def test_a_broken_webhook_never_breaks_the_request(ctx_a, monkeypatch):
    s = get_settings()
    monkeypatch.setattr(s, "escalation_webhook_url", "http://127.0.0.1:1/nope")
    monkeypatch.setattr(escalation, "_spawn", lambda fn, *a: fn(*a))
    res = run_chat(ctx_a, "give me advice")
    assert res["status"] == "escalated"


def test_no_webhook_by_default(ctx_a, monkeypatch):
    calls = []
    monkeypatch.setattr(escalation, "_spawn", lambda fn, *a: calls.append(a))
    run_chat(ctx_a, "give me advice")
    assert calls == []


# --- telegram -------------------------------------------------------------------------------------------
@pytest.fixture
def telegram(monkeypatch):
    """A local server that speaks just enough of the Telegram Bot API."""
    import json
    got: list[dict] = []

    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            got.append({"path": self.path, "body": json.loads(self.rfile.read(int(self.headers["Content-Length"])))})
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

        def log_message(self, *a):
            pass

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    s = get_settings()
    monkeypatch.setattr(s, "telegram_api_base", f"http://127.0.0.1:{srv.server_port}")
    monkeypatch.setattr(s, "telegram_bot_token", "123456:SECRET-TOKEN")
    monkeypatch.setattr(s, "telegram_chat_id", "-100777")
    monkeypatch.setattr(escalation, "_spawn", lambda fn, *a: fn(*a))
    yield got
    srv.shutdown()


def test_telegram_gets_ticket_reason_and_user_but_not_the_message(ctx_a, telegram):
    res = run_chat(ctx_a, "give me advice about my secret salary plan")
    [call] = telegram
    assert call["path"] == "/bot123456:SECRET-TOKEN/sendMessage"
    assert call["body"]["chat_id"] == "-100777" and "parse_mode" not in call["body"]
    assert res["ticket_id"] in call["body"]["text"] and "out_of_scope" in call["body"]["text"]
    assert "salary" not in call["body"]["text"] and "SECRET-TOKEN" not in call["body"]["text"]


def test_telegram_gets_pending_approvals_but_nothing_without_a_chat_id(ctx_a, telegram, monkeypatch):
    run_chat(ctx_a, "Lunch 6000")
    assert len(telegram) == 1
    telegram.clear()
    monkeypatch.setattr(get_settings(), "telegram_chat_id", "")
    run_chat(ctx_a, "give me advice")
    assert telegram == []


def test_telegram_failure_never_breaks_the_request_or_leaks_the_token(ctx_a, monkeypatch, caplog):
    s = get_settings()
    monkeypatch.setattr(s, "telegram_api_base", "http://127.0.0.1:1")
    monkeypatch.setattr(s, "telegram_bot_token", "123456:SECRET-TOKEN")
    monkeypatch.setattr(s, "telegram_chat_id", "42")
    monkeypatch.setattr(escalation, "_spawn", lambda fn, *a: fn(*a))
    with caplog.at_level("WARNING"):
        res = run_chat(ctx_a, "give me advice")
    assert res["status"] == "escalated"
    assert "telegram notification failed" in caplog.text and "SECRET-TOKEN" not in caplog.text
