"""Tier 1: zero-cost rules (Arabic + English, Arabic-Indic digits)."""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, timedelta

from . import escalation
from .textutil import extract_amounts, fold, is_arabic, to_ascii_digits

INTENTS = ("log_transaction", "ask_money", "budget_guard", "clarify", "smalltalk", "other")

QUESTION_RE = re.compile(
    r"[?؟]|\b(how much|how many|what|can i|could i|should i|do i|am i|will i|is it|where|when|which)\b"
    r"|\b(كام|قد ايه|قديه|ازاي|هل|ايه|فين|امتي|مين|اقدر|ينفع|يكفي|كفايه)\b"
)
MONEY_RE = re.compile(
    r"\b(budget|spen[dt]|money|afford|buy|cost|left|remaining|expenses?|income|salary|save|saving|"
    r"transport\w*|food|dining|groceries|rent|bills?|categor\w*|daily|per day|limit|surplus)\b"
    r"|صرف|مصروف|فلوس|ميزاني|مواصلات|اكل|ادخر|وفر|اشتري|ادفع|رصيد|باقي|متبقي|اقدر|مرتب|فاتوره|ايجار|فايض|يوميا|النهارده"
)
LOG_VERB_RE = re.compile(
    r"\b(spent|paid|bought|got|received|earned|lunch|dinner|breakfast|coffee|taxi|uber|rent)\b"
    r"|اشتريت|دفعت|صرفت|قبضت|استلمت|غدا|غداء|عشا|فطار|قهوه|تاكسي|اوبر"
)
INCOME_RE = re.compile(
    r"\b(salary|paycheck|payroll|income|bonus|freelance|refund|received|got paid|earned)\b"
    r"|قبضت|مرتب|راتب|استلمت|مكافاه|دخل|فريلانس"
)
AFFORD_RE = re.compile(
    r"\b(afford|can i (buy|spend|get|pay)|should i (buy|spend|get|pay)|is it ok(ay)? to (buy|spend))\b"
    r"|(اقدر|ينفع|هينفع|ممكن)\s+(اشتري|ادفع|اصرف)"
)
LAST_MONTH_RE = re.compile(r"last month|previous month|الشهر اللي فات|الشهر الماضي|الشهر السابق|الشهر اللى فات")
# "show my last 3 expenses": a READ request. The number is a limit, never an amount.
LIST_RE = re.compile(
    r"\b(last|latest|recent)\s+(\d+\s+)?(?!month|week|year)(\w+\s+)?(expenses?|transactions?|purchases?)\b"
    r"|\b(expenses?|transactions?)\s+(list|history)\b"
    r"|(اخر|اخير)\s*(\d+\s*)?(مصروفات|مصروف|عمليات|عمليه|معاملات|معامله)"
    r"|(وريني|اعرض)\s+مصروفاتي"
)
SINGULAR_LIST_RE = re.compile(r"\b(last|latest|recent)\s+(expense|transaction|purchase)\b|(اخر|اخير)\s+(مصروف|عمليه|معامله)")
GUARD_RE = re.compile(
    r"\b(overspend\w*|over\s+(my\s+)?budget|on\s+track|spending\s+(too\s+much|too\s+fast)|within\s+(my\s+)?budget)\b"
    r"|بصرف\s+كتير|زياده\s+عن\s+الميزانيه|ماشي\s+كويس|(تعديت|عديت|اتخطيت)\s+الميزانيه|الميزانيه\s+(ماشيه|كويسه)"
)
CUTBACK_RE = re.compile(
    r"\b(cut\s+(back|down)|save\s+more|reduce\s+(my\s+)?(spending|expenses)|where\s+can\s+i\s+save|ways\s+to\s+save)\b"
    r"|اقلل|اوفر|اخفض"
)
SPENT_PAST_RE = re.compile(r"\b(spent|did\s+i\s+spend|have\s+i\s+spent)\b|صرفت|دفعت")
TODAY_RE = re.compile(r"\b(today)\b|النهارده|انهارده|النهارده|اليوم")
SURPLUS_RE = re.compile(r"surplus|under budget|left in|saved|فايض|وفرت|لسه فيها")
DAILY_RE = re.compile(r"\b(per day|daily|a day|today)\b|يوميا|في اليوم|النهارده|كل يوم")
YESTERDAY_RE = re.compile(r"yesterday|امبارح|مبارح|اول امس")

# Greetings, thanks and "what can you do?": answered with a fixed message, never a ticket.
GREETING_RE = re.compile(
    r"\b(hi+|hello+|hey+|yo|good\s+(morning|afternoon|evening)|how\s+are\s+you|how\s+r\s+u|what'?s\s+up|sup)\b"
    r"|ازيك|ازيكو|اهلا|اهلين|مرحبا|مرحبتين|هاي|هلا|السلام\s+عليكم|سلام|صباح\s+(الخير|النور)|مساء\s+(الخير|النور)"
    r"|عامل\s+ايه|عامله\s+ايه|اخبارك|ايه\s+الاخبار|الو"
)
THANKS_RE = re.compile(r"\b(thanks?|thank\s+you|thx|ty)\b|شكرا|متشكر|تسلم|مشكور")
BYE_RE = re.compile(r"\b(bye|goodbye|see\s+you)\b|باي|مع\s+السلامه|سلام\s+عليكم\s+ورحمه")
HELP_RE = re.compile(
    r"^\s*(help|help\s+me)\s*$|what\s+can\s+you\s+do|how\s+do\s+you\s+work|how\s+to\s+use"
    r"|بتعمل\s+ايه|تعمل\s+ايه|تقدر\s+تعمل\s+ايه|مساعده|ساعدني|ازاي\s+استخدمك"
)
# Asking for general advice is outside tier-1 (logging + budget questions): it goes to a human.
ADVICE_RE = re.compile(
    r"\b(advice|advise|tips?|recommend\w*|suggest\w*|guidance)\b|نصيحه|نصايح|انصحني|اقترح|توصيه|توصيات"
)

EXPENSE_CATEGORIES = {
    "Dining": r"lunch|dinner|breakfast|coffee|restaurant|cafe|pizza|burger|sandwich|takeout|dining|food|بيتزا|برجر|شاي|غدا|غداء|عشا|عشاء|فطار|فطور|قهوه|اكل|مطعم|كافيه|ساندوتش|اكلات",
    "Groceries": r"grocer\w*|supermarket|market|hypermarket|vegetables|fruit|سوبر ?ماركت|خضار|فاكهه|بقاله|هايبر|بقالة",
    "Transportation": r"uber|taxi|careem|bus|metro|fuel|petrol|gas|transport\w*|train|مواصلات|تاكسي|اوبر|كريم|ميكروباص|بنزين|مترو|اتوبيس|توك توك|موتوسيكل",
    "Utilities": r"electric\w*|water|internet|wifi|phone|bill|utilit\w*|كهربا\w*|مياه|نت|انترنت|غاز|فاتوره|فواتير|رصيد",
    "Housing": r"rent|mortgage|housing|ايجار|سكن",
    "Health": r"doctor|pharmacy|medicine|dentist|gym|health|دكتور|صيدليه|دواء|علاج|كشف|جيم",
    "Entertainment": r"movie|cinema|netflix|game|spotify|concert|entertainment|سينما|فيلم|لعبه|نتفليكس|خروجه|كورة|ترفيه",
    "Shopping": r"clothes|shoes|amazon|mall|gift|shopping|ملابس|هدوم|جزمه|شراء|هديه|هدايا|شوبينج",
}
INCOME_SOURCES = {
    "Salary": r"salary|paycheck|payroll|مرتب|راتب",
    "Freelance": r"freelance|invoice|client|فريلانس|مشروع",
    "Gifts": r"gift|هديه",
    "Refunds": r"refund|استرداد|مرتجع",
}
_CAT_RE = {k: re.compile(v) for k, v in EXPENSE_CATEGORIES.items()}
_SRC_RE = {k: re.compile(v) for k, v in INCOME_SOURCES.items()}
CATEGORY_NAMES = list(EXPENSE_CATEGORIES) + ["Other"]


@dataclass
class Classification:
    intent: str
    confidence: float
    tier: str = "rules"
    reason: str | None = None  # set when a fixed escalation rule already decided


def smalltalk_kind(text: str) -> str | None:
    """"greeting" | "thanks" | "bye" | "help" for a short message with no amount and no money talk, else None."""
    f = fold(text)
    if extract_amounts(text) or len(f.split()) > 6 or MONEY_RE.search(f):
        return None
    if HELP_RE.search(f):
        return "help"
    if THANKS_RE.search(f):
        return "thanks"
    if BYE_RE.search(f):
        return "bye"
    if GREETING_RE.search(f):
        return "greeting"
    return None


_FILLER = {
    "spent", "paid", "bought", "got", "for", "on", "i", "a", "an", "the", "my", "and", "yesterday", "today",
    "egp", "usd", "eur", "le", "l", "e", "pound", "pounds", "dollar", "dollars", "euro", "euros",
    "صرفت", "دفعت", "اشتريت", "جبت", "ب", "علي", "على", "في", "ف", "ل", "من", "و", "انا", "جنيه", "جنيها",
    "دولار", "ريال", "يورو", "امبارح", "مبارح", "النهارده", "انهارده", "اليوم",
}


def has_description(text: str) -> bool:
    """True if the message says what the money was for, beyond verbs, numbers and currency words."""
    f = re.sub(r"[\d.,]+", " ", fold(text))
    return any(tok not in _FILLER for tok in re.findall(r"[a-z\u0621-\u064a]+", f))


def category_of(text: str, kind: str = "expense") -> str | None:
    f = fold(text)
    table = _SRC_RE if kind == "income" else _CAT_RE
    for name, rx in table.items():
        if rx.search(f):
            return name
    return None


MAX_ITEMS = 3  # transactions accepted from one message


def has_log_evidence(text: str) -> bool:
    """A message only counts as "logging a transaction" if it says what was bought/earned: a logging
    verb or a known category word. A bare number ("hello 5") is not enough."""
    f = fold(text)
    return bool(LOG_VERB_RE.search(f) or INCOME_RE.search(f)
                or category_of(text, "expense") or category_of(text, "income"))


def classify_by_rules(text: str) -> Classification:
    """Cheapest first. Fixed escalation keywords win over everything; READ requests are decided
    BEFORE any amount rule, so "my last 3 expenses" can never be mistaken for "log 3"."""
    f = fold(text)
    if escalation.is_delete_request(text):
        return Classification("other", 1.0, reason="delete_request")
    if escalation.is_abusive(text):
        return Classification("other", 1.0, reason="angry_or_abusive")
    if escalation.is_out_of_scope(text):
        return Classification("other", 0.95, reason="out_of_scope")

    kind = smalltalk_kind(text)
    if kind:
        return Classification("smalltalk", 0.95)

    if LIST_RE.search(f):
        return Classification("ask_money", 0.92)
    if GUARD_RE.search(f):
        return Classification("budget_guard", 0.92)
    if CUTBACK_RE.search(f):
        return Classification("ask_money", 0.9)
    if ADVICE_RE.search(f) and not extract_amounts(text):  # "tip 5" is a gratuity, not a request
        return Classification("other", 0.95, reason="out_of_scope")

    amounts = extract_amounts(text)
    asks = bool(QUESTION_RE.search(f))
    money = bool(MONEY_RE.search(f))
    words = len(f.split())

    if asks and (money or amounts):
        return Classification("ask_money", 0.92)
    if asks:
        return Classification("other", 0.4)

    evidence = has_log_evidence(text)
    if not amounts:
        if words <= 3 and evidence:
            return Classification("clarify", 0.9)  # "Lunch": ask "how much?" instead of escalating
        if money:
            return Classification("ask_money", 0.6)  # money talk, no clear question
        return Classification("other", 0.3)

    items = parse_transactions(text)
    if items is None or len(items) > MAX_ITEMS:
        return Classification("log_transaction", 0.5)  # numbers we cannot attribute: ambiguous
    if len(items) > 1:
        return Classification("log_transaction", 0.85 if evidence else 0.55)
    if not evidence:
        return Classification("log_transaction", 0.55)  # "tip 5", "hello 5": let a human/model look
    if words <= 8:
        return Classification("log_transaction", 0.92)
    return Classification("log_transaction", 0.72 if words <= 15 else 0.5)


# --------------------------------------------------------------------------- #
@dataclass
class ParsedTransaction:
    kind: str
    amount: float
    category: str | None
    note: str
    date: str | None  # None = today (decided by the tool, in the user's time zone)
    days_ago: int = 0


def parse_transaction(text: str) -> ParsedTransaction | None:
    amounts = extract_amounts(text)
    if len(amounts) != 1 or amounts[0] <= 0:
        return None
    f = fold(text)
    kind = "income" if INCOME_RE.search(f) else "expense"
    note = to_ascii_digits(re.sub(r"\s+", " ", text).strip())[:120]  # same note whichever digits were typed
    return ParsedTransaction(
        kind=kind, amount=amounts[0], category=category_of(text, kind), note=note, date=None,
        days_ago=1 if YESTERDAY_RE.search(f) else 0,
    )


_DIGIT = "\\d\u0660-\u0669\u06f0-\u06f9"
_SPLIT_RE = re.compile(
    rf"\s+(?:and|then|plus|&)\s+|(?<![{_DIGIT}])[,;،؛]|[,;،؛](?![{_DIGIT}])|\s+و\s+|\s+و(?=[{_DIGIT}])", re.I)
# "3 shirts for 600" / "3 قمصان بـ 600": the number after for/at/@/ب is the price, the first is a quantity
_PRICE_RE = re.compile(r"\d+(?:\.\d+)?\s+[^\d\s]+(?:\s+[^\d\s]+)?\s+(?:for|at|@|ب|بسعر)\s*(\d[\d,]*(?:\.\d+)?)")


def parse_transactions(text: str) -> list[ParsedTransaction] | None:
    """One message -> one or more transactions; None if the numbers cannot be attributed.
    "Lunch 120" -> 1 · "50 for uber and 20 for coffee" -> 2 · "3 shirts for 600" -> 1 (price 600)."""
    amounts = extract_amounts(text)
    if not amounts:
        return None
    if len(amounts) == 1:
        p = parse_transaction(text)
        return [p] if p else None
    f = fold(text)
    price = _PRICE_RE.search(f)
    if price and len(amounts) == 2:
        base = parse_transaction(re.sub(r"\d[\d.,]*", " ", text, count=0) + f" {price.group(1)}")
        if base:
            base.note = to_ascii_digits(re.sub(r"\s+", " ", text).strip())[:120]
            return [base]
    segments = [seg.strip() for seg in _SPLIT_RE.split(text) if seg and seg.strip()]
    if len(segments) < 2:
        return None
    whole_yesterday = bool(YESTERDAY_RE.search(f))
    items = []
    for seg in segments:
        if len(extract_amounts(seg)) != 1:
            return None  # a segment with no amount or two amounts: do not guess
        p = parse_transaction(seg)
        if p is None:
            return None
        if whole_yesterday:
            p.days_ago = 1
        items.append(p)
    return items


# --------------------------------------------------------------------------- #
@dataclass
class PlannedCall:
    tool: str
    args: dict


def plan_tools(text: str, today: date) -> list[PlannedCall]:
    """Deterministic planner: the fallback when the small model's tool choice is unusable."""
    f = fold(text)
    amounts = extract_amounts(text)
    month = None
    if LAST_MONTH_RE.search(f):
        prev = (today.replace(day=1) - timedelta(days=1))
        month = prev.strftime("%Y-%m")
    cat = category_of(text)
    cat_arg = {"category": cat} if cat else {}
    if amounts and AFFORD_RE.search(f):
        calls = [PlannedCall("get_spending_status", {}), PlannedCall("daily_limit", {})]
        if cat:
            calls.append(PlannedCall("categories_with_surplus", {}))  # does THAT category still have room?
    elif CUTBACK_RE.search(f):
        calls = [PlannedCall("get_spending_status", {}), PlannedCall("categories_with_surplus", {})]
    elif LIST_RE.search(f):
        n = int(amounts[0]) if amounts and 1 <= amounts[0] <= 20 else (1 if SINGULAR_LIST_RE.search(f) else 5)
        calls = [PlannedCall("recent_expenses", {"limit": n, **cat_arg})]
    elif SPENT_PAST_RE.search(f) and (YESTERDAY_RE.search(f) or TODAY_RE.search(f)):
        day = today - timedelta(days=1) if YESTERDAY_RE.search(f) else today
        calls = [PlannedCall("recent_expenses", {"limit": 20, "date": day.isoformat(), **cat_arg})]
    elif SURPLUS_RE.search(f):
        calls = [PlannedCall("categories_with_surplus", {})]
    elif DAILY_RE.search(f) and not cat:
        calls = [PlannedCall("daily_limit", {})]
    else:
        calls = [PlannedCall("get_spending_status", {"month": month} if month else {})]
    return calls


# --------------------------------------------------------------------------- #
# Deterministic answers (also the safety net for the LLM's wording)
# --------------------------------------------------------------------------- #
AR_NAMES = {"Dining": "الأكل", "Groceries": "البقالة", "Transportation": "المواصلات", "Utilities": "الفواتير",
            "Housing": "السكن", "Health": "الصحة", "Entertainment": "الترفيه", "Shopping": "التسوق",
            "Other": "أخرى", "Salary": "المرتب", "Freelance": "الفريلانس", "Gifts": "الهدايا",
            "Refunds": "المرتجعات", "Investments": "الاستثمارات"}


def label(name: str, arabic: bool) -> str:
    return AR_NAMES.get(name, name) if arabic else name


def money(x: float, cur: str) -> str:
    s = f"{x:,.2f}".rstrip("0").rstrip(".")
    return f"{s} {cur}".strip()


def facts_from_results(results: dict[str, dict]) -> dict:
    return results


def compose_ask(text: str, results: dict[str, dict], currency: str) -> str:
    """Build the answer from tool results only. No model involved."""
    ar = is_arabic(text)
    f = fold(text)
    amounts = extract_amounts(text)
    st, dl, sp, rc = (results.get(k) for k in
                      ("get_spending_status", "daily_limit", "categories_with_surplus", "recent_expenses"))
    cur = currency or ""
    cat = category_of(text)
    lines: list[str] = []

    if rc is not None and (LIST_RE.search(f) or rc.get("date")):
        if rc.get("date"):
            who = f" ({label(rc['category'], ar)})" if rc.get("category") else ""
            if rc["count"] == 0:
                lines.append(f"مفيش مصروفات بتاريخ {rc['date']}{who}." if ar else f"No expenses on {rc['date']}{who}.")
            else:
                lines.append((f"بتاريخ {rc['date']} صرفت {money(rc['total'], cur)}{who} في {rc['count']} مصروف." if ar else
                              f"On {rc['date']} you spent {money(rc['total'], cur)}{who} across {rc['count']} "
                              f"expense{'s' if rc['count'] != 1 else ''}."))
        elif rc["items"]:
            rows = "; ".join(f"{i['date']} {label(i['category'], ar)} {money(i['amount'], cur)}" for i in rc["items"])
            lines.append(f"آخر مصروفاتك: {rows}." if ar else f"Your latest expenses: {rows}.")
        else:
            lines.append("مفيش مصروفات." if ar else "No expenses found.")
    elif amounts and AFFORD_RE.search(f) and st is not None:
        want = amounts[0]
        b = st.get("budget")
        cat_left = None
        if sp and cat:
            row = next((c for c in sp["categories"] if c["name"].lower() == cat.lower()), None)
            if row:
                cat_left = row["surplus"]
            elif cat.lower() in [n.lower() for n in sp.get("over_limit", [])]:
                cat_left = 0.0
        if not b:
            lines.append("مفيش ميزانية متسجلة، فمقدرش أحكم." if ar else
                         "You have no budget set, so I can't judge affordability.")
        else:
            rem = b["remaining"]
            fits_total, fits_cat = want <= rem, cat_left is None or want <= cat_left
            if fits_total and fits_cat:
                lines.append((f"أيوه، {money(want, cur)} داخلين في ميزانيتك. المتبقي {money(rem, cur)}، "
                              f"يعني هيفضل {money(rem - want, cur)} بعد الشراء.") if ar else
                             (f"Yes, {money(want, cur)} fits your budget. {money(rem, cur)} is left, "
                              f"so you would have {money(rem - want, cur)} after buying."))
            elif fits_total:
                lines.append((f"الميزانية الكلية تكفي ({money(rem, cur)} متبقي)، لكن بند {label(cat, True)} "
                              f"فاضل فيه {money(cat_left, cur)} بس، فهتتعدى بـ {money(want - cat_left, cur)}.") if ar else
                             (f"Your overall budget has room ({money(rem, cur)} left) but the {cat} category only has "
                              f"{money(cat_left, cur)} left, so you would go over it by {money(want - cat_left, cur)}."))
            else:
                lines.append((f"لأ، {money(want, cur)} أكتر من المتبقي في ميزانيتك ({money(max(rem, 0), cur)}). "
                              f"هتتعدى الميزانية بـ {money(want - max(rem, 0), cur)}.") if ar else
                             (f"Not within budget: {money(want, cur)} is more than the {money(max(rem, 0), cur)} "
                              f"left. You would go over by {money(want - max(rem, 0), cur)}."))
        if dl and dl.get("has_budget"):
            lines.append(f"حدك اليومي دلوقتي {money(dl['daily_limit'], cur)}." if ar else
                         f"Your daily limit is {money(dl['daily_limit'], cur)}.")
    elif st is not None and sp is not None and CUTBACK_RE.search(f):
        top = ", ".join(f"{label(c['name'], ar)} ({money(c['amount'], cur)})" for c in st["by_category"][:3])
        lines.append((f"أكتر بنود صرفت فيها: {top}." if ar else f"Where most of your money went: {top}.")
                     if top else ("لسه مصرفتش حاجة الشهر ده." if ar else "You haven't spent anything this month yet."))
        if sp["categories"]:
            room = ", ".join(f"{label(c['name'], ar)} ({money(c['surplus'], cur)})" for c in sp["categories"][:3])
            lines.append(f"لسه فاضل في: {room}." if ar else f"Still under budget: {room}.")
    elif st is not None:
        if cat:
            amt = next((c["amount"] for c in st["by_category"] if c["name"].lower() == cat.lower()), 0.0)
            lines.append(f"صرفت {money(amt, cur)} على {label(cat, True)} في {st['month']}." if ar else
                         f"You spent {money(amt, cur)} on {cat} in {st['month']}.")
        else:
            lines.append(f"في {st['month']} صرفت {money(st['expense'], cur)} ودخلك {money(st['income'], cur)}." if ar else
                         f"In {st['month']} you spent {money(st['expense'], cur)} and earned {money(st['income'], cur)}.")
        b = st.get("budget")
        if b:
            lines.append((f"استهلكت {b['percent_used']:g}% من الميزانية ({money(b['spent'], cur)} من {money(b['target'], cur)})." if ar else
                          f"You've used {b['percent_used']:g}% of your budget ({money(b['spent'], cur)} of {money(b['target'], cur)})."))
    elif dl is not None:
        if dl["has_budget"]:
            lines.append(f"تقدر تصرف {money(dl['daily_limit'], cur)} في اليوم لمدة {dl['days_left']} يوم." if ar else
                         f"You can spend {money(dl['daily_limit'], cur)} per day for {dl['days_left']} more days.")
        else:
            lines.append("مفيش ميزانية متسجلة." if ar else "You have no budget set.")
    elif sp is not None:
        if sp["categories"]:
            top = ", ".join(f"{label(c['name'], ar)} ({money(c['surplus'], cur)})" for c in sp["categories"][:3])
            lines.append(f"لسه فاضل في: {top}." if ar else f"Still under budget: {top}.")
        else:
            lines.append("مفيش فئات فيها فايض." if ar else "No category has money left.")
    elif rc is not None:
        lines.append("مفيش مصروفات." if not rc["items"] else "آخر مصروفاتك: " + "; ".join(
            f"{i['date']} {label(i['category'], True)} {money(i['amount'], cur)}" for i in rc["items"]) + ".")
    return " ".join(lines).strip()


def numbers_in(text: str) -> set[str]:
    return {n.rstrip("0").rstrip(".") if "." in n else n
            for n in re.findall(r"\d+(?:\.\d+)?", fold(text).replace(",", ""))}


def collect_numbers(obj) -> set[str]:
    """Every number that appears in tool results (as normalised strings)."""
    out: set[str] = set()

    def walk(o):
        if isinstance(o, bool):
            return
        if isinstance(o, (int, float)):
            for v in (o, round(o, 1), round(o, 0)):
                out.update(numbers_in(f"{v:.2f}"))
                out.update(numbers_in(f"{v:g}"))
        elif isinstance(o, str):
            out.update(numbers_in(o))
        elif isinstance(o, dict):
            for v in o.values():
                walk(v)
        elif isinstance(o, (list, tuple)):
            for v in o:
                walk(v)
    walk(obj)
    return out


def answer_is_grounded(answer: str, allowed: set[str]) -> bool:
    """Reject answers with numbers that no tool returned (or the user gave)."""
    return numbers_in(answer) <= allowed
