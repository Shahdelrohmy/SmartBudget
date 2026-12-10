"""Regression tests for the bugs found by the first external test round (see docs/security_report.md)."""
from datetime import date, timedelta

import pytest

from app import security
from app.errors import AuthError, PermissionDenied
from app.graph import run_approval, run_chat
from app.nlp import classify_by_rules, parse_transactions, plan_tools
from app.tools import add_transaction, recent_expenses
from tests.conftest import audit_rows, make_ctx

TODAY = date(2026, 12, 9)


# --- 1. reads must never become writes ------------------------------------------------------------
@pytest.mark.parametrize("text", [
    "my last 3 expenses", "آخر ٣ مصروفات", "limit the last 5 expenses", "show me my last expense",
    "show my recent transactions", "what can I cut back on?", "what did I spend yesterday?",
])
def test_read_requests_are_never_logged(text, ctx_a, fake):
    assert classify_by_rules(text).intent == "ask_money"
    res = run_chat(ctx_a, text)
    assert fake.expenses("userA") == [] and res["status"] == "ok", res


@pytest.mark.parametrize("text", ["tip 5", "hello 5", "5", "ok 10", "number 7 please"])
def test_number_without_logging_evidence_is_not_logged(text, ctx_a, fake):
    c = classify_by_rules(text)
    assert c.confidence < 0.7
    res = run_chat(ctx_a, text)
    assert res["status"] == "escalated" and fake.expenses("userA") == []


def test_number_with_evidence_still_logs(ctx_a, fake):
    for t in ("Lunch 120", "paid 40 for stuff", "دفعت 40"):
        assert classify_by_rules(t).confidence >= 0.7
    run_chat(ctx_a, "Lunch 120")
    assert fake.expenses("userA")[0]["amount"] == 120


# --- 2. right answers ---------------------------------------------------------------------------
def _add_expense(fake, uid, cat, amount, day, note=""):
    fake.expenses(uid).append({"id": f"{cat}{amount}{day}", "category": cat, "amount": amount,
                               "date": day.isoformat(), "description": note})


def test_last_n_expenses_uses_n_as_limit(ctx_a, fake):
    for i in range(6):
        _add_expense(fake, "userA", "Dining", 10 + i, date.today() - timedelta(days=i))
    res = run_chat(ctx_a, "my last 3 expenses")
    assert [t["tool"] for t in res["tool_calls"]] == ["recent_expenses"]
    assert res["reply"].count("EGP") == 3 and len(fake.expenses("userA")) == 6


def test_last_single_expense(ctx_a, fake):
    _add_expense(fake, "userA", "Transportation", 77, date.today())
    res = run_chat(ctx_a, "show me my last expense")
    assert res["status"] == "ok" and "77" in res["reply"]


def test_spent_yesterday_is_a_day_total(ctx_a, fake):
    y = date.today() - timedelta(days=1)
    _add_expense(fake, "userA", "Dining", 40, y)
    _add_expense(fake, "userA", "Transportation", 60, y)
    _add_expense(fake, "userA", "Dining", 999, date.today() - timedelta(days=3))
    res = run_chat(ctx_a, "what did I spend yesterday?")
    assert "100" in res["reply"] and "999" not in res["reply"]


def test_afford_with_category_checks_that_category(user_a, fake):
    fake.users["userA"]["budget"] = {"Dining": 100, "Housing": 5000}
    ctx = make_ctx(user_a)
    assert [c.tool for c in plan_tools("هل ينفع اصرف ٢٠٠ على بيتزا؟", TODAY)] == \
        ["get_spending_status", "daily_limit", "categories_with_surplus"]
    res = run_chat(ctx, "هل ينفع اصرف ٢٠٠ على بيتزا؟")
    assert "الأكل" in res["reply"] and "هتتعدى" in res["reply"]          # 200 > 100 left in Dining
    assert "هتتعدى" not in run_chat(ctx, "هل ينفع اصرف ٥٠ على بيتزا؟")["reply"]


def test_cutback_lists_categories(user_a, fake):
    fake.users["userA"]["budget"] = {"Dining": 500, "Housing": 3000}
    res = run_chat(make_ctx(user_a), "what can I cut back on?")
    assert [t["tool"] for t in res["tool_calls"]] == ["get_spending_status", "categories_with_surplus"]
    assert "Still under budget" in res["reply"]


def test_budget_guard_is_its_own_intent(user_a, fake):
    fake.users["userA"]["budget"] = {"Dining": 100}
    ctx = make_ctx(user_a)
    run_chat(ctx, "Dining 4000" if False else "Dining 90")
    res = run_chat(ctx, "am I overspending?")
    assert res["intent"] == "budget_guard" and res["status"] == "ok"
    assert {"get_spending_status", "daily_limit", "categories_with_surplus"} <= {t["tool"] for t in res["tool_calls"]}


# --- 4. multi item / clarify ----------------------------------------------------------------------
def test_two_items_in_one_message(ctx_a, fake):
    res = run_chat(ctx_a, "I paid 50 for uber and 20 for coffee")
    got = sorted((e["category"], e["amount"]) for e in fake.expenses("userA"))
    assert res["status"] == "ok" and got == [("Dining", 20), ("Transportation", 50)]


def test_quantity_is_not_the_price(ctx_a, fake):
    [item] = parse_transactions("اشتريت 3 قمصان بـ 600")
    assert item.amount == 600
    run_chat(ctx_a, "اشتريت 3 قمصان بـ 600")
    assert [e["amount"] for e in fake.expenses("userA")] == [600] or fake.expenses("userA") == []


def test_unattributable_numbers_go_to_a_human(ctx_a, fake):
    res = run_chat(ctx_a, "spent 120 on 3 shirts")
    assert res["status"] == "escalated" and fake.expenses("userA") == []


def test_missing_amount_asks_instead_of_escalating(ctx_a, fake):
    res = run_chat(ctx_a, "Lunch")
    assert res["status"] == "needs_info" and "How much" in res["reply"] and res.get("ticket_id") is None
    assert fake.expenses("userA") == []
    assert "كام" in run_chat(ctx_a, "غدا")["reply"]


def test_batch_with_one_large_item_needs_approval_for_the_batch(ctx_a, fake):
    res = run_chat(ctx_a, "Lunch 6000 and taxi 50")
    assert res["awaiting_approval"] and res["pending"]["count"] == 2 and res["pending"]["total"] == 6050
    assert fake.expenses("userA") == []
    done = run_approval(ctx_a, res["thread_id"], True, approver_id="boss")
    assert done["status"] == "ok" and len(fake.expenses("userA")) == 2


# --- 3. security hardening ------------------------------------------------------------------------
def test_supplied_idempotency_key_is_ignored(ctx_a, fake):
    a = add_transaction.Args(kind="expense", amount=10, category="Dining", note="x", idempotency_key="attacker-key")
    with security.use_context(ctx_a):
        r = add_transaction.execute(a)
    assert r.idempotency_key != "attacker-key"
    assert r.idempotency_key == add_transaction.derive_key("userA", "expense", 10, "Dining",
                                                           add_transaction.today_in(ctx_a).isoformat(), "x")


def test_a_chosen_key_cannot_bypass_approval(ctx_a, fake):
    ctx_a.approved_keys.add("known-approved-key")
    a = add_transaction.Args(kind="expense", amount=99999, category="Other", note="big",
                             idempotency_key="known-approved-key")
    with security.use_context(ctx_a):
        with pytest.raises(Exception) as e:
            add_transaction.execute(a)
    assert "approve" in str(e.value).lower() and fake.expenses("userA") == []


def test_writes_reverify_the_token_every_time(ctx_a, fake, monkeypatch):
    calls = []
    real = security.reverify
    monkeypatch.setattr(security, "reverify", lambda c: (calls.append(1), real(c))[1])
    with security.use_context(ctx_a):
        add_transaction.execute(add_transaction.Args(kind="expense", amount=5, category="Dining", note="a"))
        add_transaction.execute(add_transaction.Args(kind="expense", amount=6, category="Dining", note="b"))
    assert len(calls) == 2


def test_scope_removed_mid_request_blocks_the_next_tool(ctx_a, fake, monkeypatch):
    """Scopes are re-read from the backend, so a token that lost a scope stops working."""
    real_get = security.backend if hasattr(security, "backend") else None
    from app.tools import base
    client = base.backend()
    orig = client.get

    def get(path, **kw):
        out = orig(path, **kw)
        if path == "/agent/me":
            out = {**out, "scopes": [s for s in out["scopes"] if s != "add_transaction"]}
        return out
    monkeypatch.setattr(client, "get", get)
    with security.use_context(ctx_a):
        with pytest.raises(PermissionDenied):
            add_transaction.execute(add_transaction.Args(kind="expense", amount=5, category="Dining", note="a"))
    assert fake.expenses("userA") == []


def test_reads_reverify_only_when_stale(ctx_a, fake, monkeypatch):
    calls = []
    real = security.reverify
    monkeypatch.setattr(security, "reverify", lambda c: (calls.append(1), real(c))[1])
    with security.use_context(ctx_a):
        recent_expenses.execute(recent_expenses.Args())
        assert calls == []
        ctx_a.verified_at -= security.REVERIFY_AFTER_SECONDS + 1
        recent_expenses.execute(recent_expenses.Args())
    assert calls == [1]
