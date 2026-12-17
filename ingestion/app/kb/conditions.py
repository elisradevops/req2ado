"""Each category's conditions, learned from the whole knowledge base by content (owner decision 2026-12-15).

Today a category kept one pass condition: the first window's, the most common wording across documents, or the representative's after a
merge. What a second document says about the same quality under another heading (a training deck's slides on traceability) was lost. Here
the KB decides instead, in two steps (the offline map-group-reduce index of GraphRAG, Edge et al., arXiv 2404.16130):

1. find_statements: every window of every relevant document is read and every sentence that states what a requirement must be is listed
   verbatim, with the category it is about BY MEANING (or none, with the reason). Asked STATEMENT_RUNS times; only what most runs give
   is kept. A sentence the window does not contain is dropped (nothing invented). Cached per document.
   Each statement stands on its own (owner decision 2026-12-16): a proposition, "minimal" and "self-contained" (Chen et al. 2023,
   arXiv 2312.06648), made "interpretable out of context" (Choi et al. 2021, arXiv 2102.05169). One item of a list in a table cell is
   kept with its row label, verbatim too, and restated with the words of the two only (_grounded); a bare fragment with no row label
   is dropped. The rubric once held "rationale" as a condition of its own.
2. learn_conditions: per category, the model converges the statements, given the category's own definition in the KB (its pass
   condition) and the conditions the rubric holds now: what requires the same thing becomes one condition carrying all their quotes
   and sources (GraphRAG's per-element summaries, Edge et al. 2024, arXiv 2404.16130). What it places under no condition is listed
   as not graded with its reason, never made a condition by itself; a condition citing no real sentence is dropped.
3. _verify: a condition not worded as one of its statements is checked against its quotes in a separate call (Chain-of-Verification,
   Dhuliawala et al. 2023, arXiv 2309.11495); one stating more than its quotes is replaced by the KB's own words: the category's
   definition when it cites it, else its longest statement.

A sentence about no category is kept as an UngradedStatement for the KB page."""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections import Counter
from typing import TYPE_CHECKING

from pydantic import BaseModel

from app.config import settings
from app.kb.condition_model import Condition, ConditionQuote, UngradedStatement
from app.leveling.bounded_chunks import run_chunks_bounded
from app.loaders.figure_utils import document_words
from app.prompts import load_prompt
from app.request_identity import redact_identity

if TYPE_CHECKING:
    from app.kb.profile import Category, Conflict, DocumentCache, KbProfile

logger = logging.getLogger(__name__)

# Each window is read this many times (the proxy forces temperature 1): a sentence is kept only when most runs list it.
STATEMENT_RUNS = 3
# "definition": the KB's own definition of a category (a checklist row naming it with its pass condition).
STATEMENT_KINDS = ("condition", "rule", "definition")
_CACHE_SUFFIX = "#statements"


class Statement(BaseModel):
    quote: str
    source: str
    kind: str = "condition"
    # The category it is about (its name as the profile has it); None = about no category (see `reason`).
    category: str | None = None
    reason: str = ""
    # The row label or heading the quote belongs to, verbatim; "" when the quote is a whole sentence.
    context: str = ""
    # The quote standing on its own, in the words of `quote` and `context` only (_grounded); "" on statements stored before it existed.
    statement: str = ""

    @property
    def own_words(self) -> str:
        return self.statement or self.shown

    @property
    def shown(self) -> str:
        return f"{self.context}: {self.quote}" if self.context else self.quote


# Words a self-contained statement may add to its quote and row label: the subject, the joining words and the generic verbs that say a
# requirement has what the row names ("specify", "include"), never content. English and
# Hebrew (the languages of the knowledge bases); a Hebrew word may carry a one- or two-letter prefix (ה, ו, ב, ל, מ, ש, כ).
_JOINING_WORDS = frozenset(
    """a an the this that these those each every all any its it their is are be been being was were has have had must shall should
    will may can of to in on at for from with by as and or not no requirement requirements item items
    include includes state states stated specify specifies specified define defines defined record records recorded identify
    identifies identified contain contains provide provides present exist exists use uses
    של את הוא היא הם הן זה זו יש אין כל חייב חייבת חייבים צריך צריכה עם על אל או גם לא דרישה דרישות פריט""".split()
)
_HE_PREFIXES = "הובלמשכ"
# A quote of fewer words is a list item, not a sentence: alone it does not say what it requires ("rationale", "terms defined").
_WHOLE_SENTENCE_WORDS = 4
_WORD = re.compile(r"\w+")


def _words(text: str) -> list[str]:
    return _WORD.findall(text.casefold())


def _grounded(statement: str, quote: str, context: str) -> bool:
    """Whether every word of `statement` is a word of `quote` or `context`, or a joining word (nothing added from elsewhere)."""
    allowed = set(_words(quote)) | set(_words(context)) | _JOINING_WORDS

    def known(word: str) -> bool:
        if word in allowed or (word.endswith("s") and word[:-1] in allowed):
            return True
        for cut in (1, 2):
            if len(word) > cut + 1 and all(ch in _HE_PREFIXES for ch in word[:cut]) and word[cut:] in allowed:
                return True
        return False

    return all(known(w) for w in _words(statement))


def _flat(text: str) -> str:
    return " ".join(text.split())


def _key(text: str) -> str:
    from app.kb.profile import _key as profile_key

    return profile_key(text)


def statements_cache_file(document: str) -> str:
    """The document cache entry that holds a document's statements (beside its extraction, kept and dropped with it)."""
    return document + _CACHE_SUFFIX


def statements_version() -> str:
    return hashlib.sha256(
        json.dumps([load_prompt("classify_kb_statements"), STATEMENT_RUNS, STATEMENT_KINDS]).encode()
    ).hexdigest()[:24]


def _resolver(categories: list[dict]):
    """Maps a name the model gave (the category's name or any wording merged into it) to the category's name; unknown -> None."""
    names: dict[str, str] = {}
    for c in categories:
        for wording in [c["name"], *c.get("also_called", [])]:
            names.setdefault(_key(wording), c["name"])
    return lambda given: names.get(_key(given)) if isinstance(given, str) and given.strip() else None


def _valid(raw: object, window: str, resolve) -> dict[str, dict]:
    """One run's answer for one window: verbatim sentences only, keyed by their normalised text."""
    # Only the document's own words can be quoted: a vision model's description of an image is not, and bidi controls are not words.
    flat_window = _flat(document_words(window)).casefold()
    out: dict[str, dict] = {}
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("quote"), str):
            continue
        if item.get("example") is True:
            continue  # a cell of an example (a poor requirement, its problem, an improved one): not what every requirement must be
        quote = _flat(document_words(item["quote"]))
        if not quote or quote.casefold() not in flat_window:
            continue
        context = _flat(document_words(str(item.get("context") or "")))
        if context and context.casefold() not in flat_window:
            continue
        if not context and len(_words(quote)) <= 2:
            continue  # a bare fragment ("rationale"): without its row label it states nothing on its own
        kind = item.get("kind") if item.get("kind") in STATEMENT_KINDS else "condition"
        statement = _flat(str(item.get("statement") or ""))
        if not statement or not _grounded(statement, quote, context):
            # Only a short list item needs its row label to be read; a whole sentence (and a definition, whose row label is the
            # category's own name) stands on its own.
            short_item = context and kind != "definition" and len(_words(quote)) < _WHOLE_SENTENCE_WORDS
            statement = f"{context}: {quote}" if short_item else quote
        given = item.get("category")
        category = resolve(given)
        reason = _flat(str(item.get("reason") or ""))[:300]
        if category is None and isinstance(given, str) and given.strip():
            reason = f"names a category the knowledge base does not grade by: {_flat(given)[:80]}"
        out.setdefault(
            _key(f"{context} {quote}"),
            {"quote": quote, "kind": kind, "category": category, "reason": reason, "context": context, "statement": statement},
        )
    return out


def _agree(runs: list[dict[str, dict]], source: str) -> list[Statement]:
    """What most runs list, with the category and kind most of them gave (ties: the earliest run's answer)."""
    order: list[str] = []
    for run in runs:
        order.extend(k for k in run if k not in order)
    kept = []
    for key in order:
        answers = [run[key] for run in runs if key in run]
        if len(answers) * 2 <= len(runs):
            continue
        category = Counter(a["category"] for a in answers).most_common()
        top = max(c for _, c in category)
        chosen = next(a["category"] for a in answers if dict(category)[a["category"]] == top)
        kinds = Counter(a["kind"] for a in answers)
        kind = next(a["kind"] for a in answers if kinds[a["kind"]] == max(kinds.values()))
        first = answers[0]
        reason = next((a["reason"] for a in answers if a["category"] == chosen and a["reason"]), "")
        kept.append(
            Statement(
                quote=first["quote"],
                source=source,
                kind=kind,
                category=chosen,
                reason=reason,
                context=first["context"],
                statement=first["statement"],
            )
        )
    return kept


def find_statements(
    documents: dict[str, str],
    categories: list[dict],
    client: object,
    *,
    model: str,
    user_id: str | None = None,
    cache: DocumentCache | None = None,
) -> tuple[list[Statement], bool]:
    """Every normative sentence of `documents` (the relevant ones), with the category (`categories`: [{name, also_called,
    pass_condition}]) it is about. Returns ([], True) for a client without the step. ok is False when any call failed (that document's
    statements are then partial and not cached)."""
    from app.kb.profile import _cache_get, _cache_put, windows_of

    classify = getattr(client, "classify_kb_statements", None)
    if classify is None or not categories:
        return [], True
    resolve = _resolver(categories)
    version = statements_version()
    found: list[Statement] = []
    ok = True
    for name in sorted(documents):
        text = documents[name]
        fingerprint = hashlib.sha256(json.dumps([version, model, text, categories]).encode()).hexdigest()
        remembered = _cache_get(cache, statements_cache_file(name), fingerprint) if cache is not None else None
        if remembered is not None:
            found.extend(Statement.model_validate(s) for s in remembered.get("statements", []))
            continue
        windows = windows_of(text)
        calls = [(run, window) for run in range(STATEMENT_RUNS) for window in windows]
        outcomes = run_chunks_bounded(
            calls,
            lambda call: classify(name, call[1], categories, user_id=user_id),
            settings.kb_profile_concurrency,
        )
        runs: list[dict[str, dict]] = [{} for _ in range(STATEMENT_RUNS)]
        errors = 0
        for (run, window), outcome in zip(calls, outcomes):
            if outcome.error is not None:
                errors += 1
                logger.warning(
                    "KB statement listing failed for one window: %s",
                    redact_identity(" ".join(str(outcome.error).split()))[:200],
                )
                continue
            for key, value in _valid(outcome.value, window, resolve).items():
                runs[run].setdefault(key, value)
        statements = _agree(runs, name)
        found.extend(statements)
        if errors:
            ok = False
        elif cache is not None:
            _cache_put(cache, statements_cache_file(name), fingerprint, {"statements": [s.model_dump() for s in statements]})
    return _one_category_per_sentence(found, categories), ok


def _one_category_per_sentence(statements: list[Statement], categories: list[dict]) -> list[Statement]:
    """The same sentence stated in two places (two rows, two documents) and put under two categories would be graded twice: every copy
    goes to the one category whose own definition in the KB shares most words with it (ties: the category given first)."""
    definition = {c["name"]: c.get("pass_condition") or "" for c in categories}
    by_sentence: dict[str, list[Statement]] = {}
    for s in statements:
        if s.category is not None:
            by_sentence.setdefault(_key(s.quote), []).append(s)
    out = list(statements)
    for copies in by_sentence.values():
        given = list(dict.fromkeys(s.category for s in copies))
        if len(given) < 2:
            continue
        words = set(_words(copies[0].quote)) - _JOINING_WORDS
        chosen = max(given, key=lambda name: (len(words & set(_words(definition.get(name, "")))), -given.index(name)))
        for s in copies:
            if s.category != chosen:
                out[out.index(s)] = s.model_copy(update={"category": chosen})
    return out


def _condition_id(text: str) -> str:
    return "c" + hashlib.sha256(_key(text).encode()).hexdigest()[:10]


def _condition(text: str, members: list[Statement]) -> Condition:
    quotes, seen = [], set()
    for s in members:
        if (s.source, _key(s.context), _key(s.quote)) not in seen:
            seen.add((s.source, _key(s.context), _key(s.quote)))
            quotes.append(ConditionQuote(quote=s.quote, source=s.source, context=s.context))
    origin = "rule" if members and all(s.kind == "rule" for s in members) else "condition"
    return Condition(id=_condition_id(text), text=_flat(text), quotes=quotes, origin=origin)


def condition_basis(category_name: str, statements: list[Statement], definition: str = "") -> str:
    """What a category's conditions were learned from: while it is unchanged, so are its conditions."""
    parts = [
        load_prompt("synthesize_category_conditions"),
        load_prompt("verify_category_conditions"),
        _key(category_name),
        _key(definition),
        sorted((s.source, _key(s.context), _key(s.quote), _key(s.statement), s.kind) for s in statements),
    ]
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def _kb_words(members: list[Statement]) -> str:
    """A condition's text in the KB's own words: the category's definition when it is among them, else the longest statement."""
    definition = next((s for s in members if s.kind == "definition"), None)
    return (definition or max(members, key=lambda s: len(s.own_words))).own_words


def _merged(entries: list[tuple[Condition, list[Statement]]]) -> list[tuple[Condition, list[Statement]]]:
    """One entry per condition text: the same condition twice keeps every quote and statement."""
    kept: list[tuple[Condition, list[Statement]]] = []
    for condition, members in entries:
        same = next((k for k in kept if k[0].id == condition.id), None)
        if same is None:
            kept.append((condition, list(members)))
        else:
            same[0].quotes.extend(q for q in condition.quotes if q not in same[0].quotes)
            same[1].extend(m for m in members if m not in same[1])
    return kept


def _verify(
    category: dict,
    entries: list[tuple[Condition, list[Statement]]],
    client: object,
    user_id: str | None,
    fixed: int = 0,
) -> tuple[list[tuple[Condition, list[Statement]]], bool, list[Statement]]:
    """The conditions checked in a separate call (decomposed, as Chain-of-Verification does): a condition the model worded itself must
    be stated by its quotes, else it gets the KB's own words (one worded as one of its statements keeps them: _grounded checked those
    words); a condition requiring the same thing as an earlier one is merged into it (one thing is never graded twice); a condition only
    the project's records could show is returned as dropped statements (never the category's definition). Returns (entries, ok,
    dropped). The first `fixed` entries are conditions a previous build settled: never re-worded, dropped or merged away; a new
    condition may be merged into one of them."""
    asked = {
        i
        for i, (c, members) in enumerate(entries)
        if i >= fixed
        and _key(c.text) not in {_key(m.own_words) for m in members} | {_key(m.quote) for m in members}
    }
    if len(entries) <= fixed:
        return entries, True, []
    supported: set[int] = set()
    same_as: dict[int, int] = {}
    records_only: set[int] = set()
    ok = True
    verify = getattr(client, "verify_category_conditions", None)
    if verify is not None:
        ids = {f"c{n + 1}": n for n in range(len(entries))}
        try:
            answer = verify(
                category,
                [{"id": key, "text": entries[n][0].text, "quotes": [m.shown for m in entries[n][1]]} for key, n in ids.items()],
                user_id=user_id,
            )
        except Exception as exc:  # noqa: BLE001 -- the KB's own words are used; the build is not stored and the next one retries
            logger.warning("KB condition check failed: %s", redact_identity(" ".join(str(exc).split()))[:200])
            ok = False
            answer = {}
        verdicts = answer.get("verdicts") if isinstance(answer, dict) else None
        for verdict in verdicts if isinstance(verdicts, list) else []:
            if not isinstance(verdict, dict) or verdict.get("id") not in ids:
                continue
            n = ids[verdict["id"]]
            if verdict.get("supported") is True:
                supported.add(n)
            if verdict.get("text_can_show") is False and n >= fixed:
                records_only.add(n)
            target = verdict.get("same_as")
            if target in ids and ids[target] < n and n >= fixed:
                same_as[n] = ids[target]

    def root(n: int) -> int:
        while n in same_as:
            n = same_as[n]
        return n

    groups: dict[int, list[Statement]] = {}
    for n, (_, members) in enumerate(entries):
        group = groups.setdefault(root(n), [])
        group.extend(m for m in members if m not in group)
    # A condition only the project's records could show (an approval, an acceptance) is not graded; the category's definition always is.
    dropped: list[Statement] = []
    for n in [n for n in groups if n in records_only and not any(m.kind == "definition" for m in groups[n])]:
        dropped.extend(groups.pop(n))
    out = []
    for n, members in groups.items():
        condition = entries[n][0]
        if n in asked and n not in supported:
            text = _kb_words(members)
        else:
            text = condition.text
        out.append((_condition(text, members), members))
    return _merged(out), ok, dropped


# The only reasons the converge step may leave a statement out of every condition (anything else it says is restated by a condition).
_REJECTED_BECAUSE = {
    "example": "it comes from an example, not from what every requirement must be",
    "project_record": "only the project's records can show it, not the requirement's text",
}


def _standing(text: str, members: list[Statement]) -> str:
    """A condition the model worded as a bare list item ("conflicts/assumptions recorded") takes that item's self-contained words."""
    item = next((m for m in members if m.context and _key(m.quote) == _key(text) and _key(m.own_words) != _key(text)), None)
    return item.own_words if item else text


def _unplaced(category: str, statement: Statement, reason: str) -> UngradedStatement:
    return UngradedStatement(quote=statement.shown, source=statement.source, reason=f"{category}: {reason}")


def _synthesise(category: Category, members: list[Statement], client: object, user_id: str | None, current: list[Condition]):
    """(conditions, contradicting condition pairs, unplaced statements, ok) for one category."""
    synthesise = getattr(client, "synthesize_category_conditions", None)
    payload = {
        "name": category.name,
        "also_called": [m for m in category.merged_from if _key(m) != _key(category.name)],
        "definition": category.pass_condition or "",
    }
    if len(members) <= 1 or synthesise is None:
        alone, ok, dropped = _verify(payload, _merged([(_condition(s.own_words, [s]), [s]) for s in members]), client, user_id)
        return [c for c, _ in alone], [], [_unplaced(category.name, s, _REJECTED_BECAUSE["project_record"]) for s in dropped], ok
    ids = {f"s{i + 1}": s for i, s in enumerate(members)}
    try:
        answer = synthesise(
            payload,
            [
                {"id": i, "statement": s.own_words, "quote": s.quote, "context": s.context, "source": s.source, "kind": s.kind}
                for i, s in ids.items()
            ],
            [{"text": c.text} for c in current],
            user_id=user_id,
        )
    except Exception as exc:  # noqa: BLE001 -- every statement stays a condition; the build is not stored and the next one retries
        logger.warning("KB condition merge failed: %s", redact_identity(" ".join(str(exc).split()))[:200])
        return [_condition(s.own_words, [s]) for s in members], [], [], False
    answer = answer if isinstance(answer, dict) else {}
    texts = [e.get("text") if isinstance(e, dict) else None for e in answer.get("conditions") or []]
    members_of: dict[int, list[str]] = {k: [] for k in range(len(texts))}
    reasons: dict[str, str] = {}
    for a in answer.get("assignments") or []:
        if not isinstance(a, dict) or a.get("id") not in ids or a["id"] in reasons:
            continue
        index = a.get("condition")
        if type(index) is int and 0 <= index < len(texts) and isinstance(texts[index], str) and texts[index].strip():
            if a["id"] not in {m for ms in members_of.values() for m in ms}:
                members_of[index].append(a["id"])
        elif a.get("rejected_because") in _REJECTED_BECAUSE:
            reasons[a["id"]] = _REJECTED_BECAUSE[a["rejected_because"]]
    entries: list[tuple[Condition, list[Statement]] | None] = []  # aligned with the model's indices (for contradictions)
    covered: set[str] = set()
    for index, text in enumerate(texts):
        cited = members_of[index]
        if not cited:
            entries.append(None)
            continue
        covered.update(cited)
        cited_members = [ids[i] for i in cited]
        entries.append((_condition(_standing(text, cited_members), cited_members), cited_members))
    placed = [e for e in entries if e is not None]
    # The category's own definition in the KB is always one of its conditions (owner rule: the proper definition is used); added before
    # the check, so a condition requiring the same thing is merged into it there.
    for i, s in ids.items():
        if s.kind == "definition" and i not in covered:
            covered.add(i)
            placed.append((_condition(s.own_words, [s]), [s]))
    verified, ok, dropped = _verify(payload, _merged(placed), client, user_id)
    final: dict[int, Condition | None] = {}
    for condition, members in placed:  # which final condition each of the model's conditions became (for contradictions)
        cited = set(map(id, members))
        final[id(condition)] = next((c for c, ms in verified if cited <= set(map(id, ms))), None)
    pairs = []
    for pair in answer.get("contradictions") or []:
        if (
            isinstance(pair, list)
            and len(pair) == 2
            and all(isinstance(i, int) and 0 <= i < len(entries) and entries[i] is not None for i in pair)
            and pair[0] != pair[1]
        ):
            a, b = (final[id(entries[i][0])] for i in pair)
            if a is not None and b is not None and a.id != b.id:
                pairs.append((a, b))
    unplaced = [
        _unplaced(
            category.name, s, reasons.get(i) or "the model placed it under none of this category's conditions"
        )
        for i, s in ids.items()
        if i not in covered
    ]
    unplaced += [_unplaced(category.name, s, _REJECTED_BECAUSE["project_record"]) for s in dropped]
    return [c for c, _ in verified], pairs, unplaced, ok


def condition_method() -> str:
    """How conditions are learned (the converge and check prompts): a build by another method converges every category again."""
    return hashlib.sha256(
        json.dumps([load_prompt("synthesize_category_conditions"), load_prompt("verify_category_conditions")]).encode()
    ).hexdigest()[:24]


def _sentence(source: str, shown: str) -> tuple[str, str]:
    return source, _key(shown)


def _carry_over(category: Category, members: list[Statement], held: Category, client: object, user_id: str | None):
    """(conditions, unplaced, ok) for a category the previous build learned by the same method: every sentence it placed stays under
    the same condition (same words, same id) or stays not graded with the same reason, with no call; only new sentences are converged,
    and only the conditions they start are checked. A condition left with no sentence is dropped."""
    where: dict[tuple[str, str], int | str] = {}
    for n, c in enumerate(held.conditions):
        for q in c.quotes:
            where[_sentence(q.source, q.shown())] = n
    for u in held.unplaced:
        where.setdefault(_sentence(u.source, u.quote), u.reason)
    kept: dict[int, list[Statement]] = {n: [] for n in range(len(held.conditions))}
    unplaced: list[UngradedStatement] = []
    new: list[Statement] = []
    for s in members:
        place = where.get(_sentence(s.source, s.shown))
        if isinstance(place, int):
            kept[place].append(s)
        elif isinstance(place, str):
            unplaced.append(UngradedStatement(quote=s.shown, source=s.source, reason=place))
        else:
            new.append(s)
    carried = [(_condition(held.conditions[n].text, ms), ms) for n, ms in kept.items() if ms]
    if not new:
        return [c for c, _ in carried], unplaced, True
    payload = {
        "name": category.name,
        "also_called": [m for m in category.merged_from if _key(m) != _key(category.name)],
        "definition": category.pass_condition or "",
    }
    synthesise = getattr(client, "synthesize_category_conditions", None)
    fresh: list[tuple[Condition, list[Statement]]] = []
    ok = True
    if synthesise is None:
        fresh = [(_condition(s.own_words, [s]), [s]) for s in new]
    else:
        ids = {f"s{i + 1}": s for i, s in enumerate(members)}
        new_ids = {i for i, s in ids.items() if any(s is n for n in new)}
        try:
            answer = synthesise(
                payload,
                [
                    {"id": i, "statement": s.own_words, "quote": s.quote, "context": s.context, "source": s.source, "kind": s.kind}
                    for i, s in ids.items()
                ],
                [{"text": c.text} for c, _ in carried],
                user_id=user_id,
            )
        except Exception as exc:  # noqa: BLE001 -- each new sentence is its own condition; the build is not stored and retries
            logger.warning("KB condition merge failed: %s", redact_identity(" ".join(str(exc).split()))[:200])
            answer, ok = None, False
        if answer is None:
            fresh = [(_condition(s.own_words, [s]), [s]) for s in new]
        else:
            answer = answer if isinstance(answer, dict) else {}
            texts = [e.get("text") if isinstance(e, dict) else None for e in answer.get("conditions") or []]
            carried_at = {_key(c.text): k for k, (c, _) in enumerate(carried)}
            grouped: dict[int, list[Statement]] = {}
            placed: set[str] = set()
            for a in answer.get("assignments") or []:
                if not isinstance(a, dict) or a.get("id") not in new_ids or a["id"] in placed:
                    continue
                index, s = a.get("condition"), ids[a["id"]]
                if type(index) is int and 0 <= index < len(texts) and isinstance(texts[index], str) and texts[index].strip():
                    placed.add(a["id"])
                    if _key(texts[index]) in carried_at:  # joins a condition the previous build settled
                        carried[carried_at[_key(texts[index])]][1].append(s)
                    else:
                        grouped.setdefault(index, []).append(s)
                elif a.get("rejected_because") in _REJECTED_BECAUSE:
                    placed.add(a["id"])
                    unplaced.append(_unplaced(category.name, s, _REJECTED_BECAUSE[a["rejected_because"]]))
            fresh = [(_condition(_standing(texts[k], ms), ms), ms) for k, ms in grouped.items()]
            for i in sorted(new_ids - placed):
                s = ids[i]
                if s.kind == "definition":  # the category's own definition is always one of its conditions
                    fresh.append((_condition(s.own_words, [s]), [s]))
                else:
                    unplaced.append(_unplaced(category.name, s, "the model placed it under none of this category's conditions"))
    carried = [(_condition(c.text, ms), ms) for c, ms in carried]
    checked, done, dropped = _verify(payload, [*carried, *_merged(fresh)], client, user_id, fixed=len(carried))
    unplaced += [_unplaced(category.name, s, _REJECTED_BECAUSE["project_record"]) for s in dropped]
    return [c for c, _ in checked], unplaced, ok and done


def learn_conditions(
    categories: list[Category],
    statements: list[Statement],
    client: object,
    user_id: str | None = None,
    previous: KbProfile | None = None,
) -> tuple[list[Category], list[Conflict], bool]:
    """Every category with its conditions (see the module doc). A category the `previous` profile held with the same basis keeps its
    conditions (and what was not placed) without a call; otherwise the model converges its statements with the conditions the
    `previous` profile holds for it. Returns (categories, contradiction conflicts, ok); ok is False when a call failed."""
    from app.kb.profile import Conflict, Variant

    held = previous.categories if previous else []
    earlier = {c.condition_basis: c for c in held if c.condition_basis and (c.conditions or c.unplaced)}
    current_of = {_key(c.name): c.conditions for c in held}
    method = condition_method()
    same_method = {
        _key(c.name): c for c in held if c.condition_method == method and (c.conditions or c.unplaced)
    }
    out: list[Category] = []
    conflicts: list[Conflict] = []
    ok = True
    for category in categories:
        members = [s for s in statements if s.category == category.name]
        if not members:
            out.append(
                category.model_copy(update={"conditions": [], "condition_basis": None, "condition_method": None, "unplaced": []})
            )
            continue
        basis = condition_basis(category.name, members, category.pass_condition or "")
        if basis in earlier:
            conditions = [c.model_copy(deep=True) for c in earlier[basis].conditions]
            unplaced = [u.model_copy(deep=True) for u in earlier[basis].unplaced]
            pairs = []
            conflicts.extend(
                c.model_copy(deep=True)
                for c in (previous.conflicts if previous else [])
                if c.kind == "contradiction" and c.key == category.name
            )
        elif _key(category.name) in same_method:
            conditions, unplaced, done = _carry_over(category, members, same_method[_key(category.name)], client, user_id)
            pairs = []
            conflicts.extend(
                c.model_copy(deep=True)
                for c in (previous.conflicts if previous else [])
                if c.kind == "contradiction" and c.key == category.name
            )
            ok = ok and done
        else:
            conditions, pairs, unplaced, done = _synthesise(
                category, members, client, user_id, current_of.get(_key(category.name), [])
            )
            ok = ok and done
        out.append(
            category.model_copy(
                update={
                    "conditions": conditions,
                    "condition_basis": basis if conditions or unplaced else None,
                    "condition_method": method if conditions or unplaced else None,
                    "unplaced": unplaced,
                }
            )
        )
        for a, b in pairs:
            conflicts.append(
                Conflict(
                    kind="contradiction",
                    key=category.name,
                    variants=[
                        Variant(text=c.text, sources=sorted({q.source for q in c.quotes})) for c in (a, b)
                    ],
                )
            )
    return out, conflicts, ok


def ungraded(statements: list[Statement]) -> list[UngradedStatement]:
    return [
        UngradedStatement(quote=s.quote, source=s.source, reason=s.reason)
        for s in statements
        if s.category is None
    ]
