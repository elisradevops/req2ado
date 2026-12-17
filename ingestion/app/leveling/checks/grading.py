"""Grading one item by its rubric's fixed checks (grading redesign P3, owner request 2026-12-15).

Grading is purely the AI model's job (owner rule, 2026-12-16): every check is a yes/no question the model answers about the item, read with
its parents and children, against the knowledge base's conditions. No reviewer, no waiting on Azure DevOps, no grading by code rules.

  plan_item   the yes/no questions of every check (one question shared by two categories is asked once);
  grade_item  the model's answers ({qid: {"answer", "quote"}}) -> one result per check (with the words it rests on), each category's
              result (passed / applicable checks), and the categories that do not apply or could not be told.

A category's grade is conditions met / conditions judged (each check tests one condition the knowledge base states for it): 100 x passed /
(passed + failed). A check answered "not applicable" or "uncertain" is outside it: shown, never guessed. A "yes" must quote the words of
the item, or of its parents or children, it rests on, else it is "uncertain". Any failed check names its category in `failed_categories`.
There are no weights: the item's overall grade is the plain average of its graded categories (owner, 2026-12-16;
score_levels.overall_of_graded_categories)."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field

from app.kb.condition_model import Condition
from app.leveling.checks.model import CheckSpec

PASS = "pass"
FAIL = "fail"
NOT_APPLICABLE = "not_applicable"
UNCERTAIN = "uncertain"
UNANSWERED = "unanswered"
ANSWERS = ("yes", "no", "not_applicable", "uncertain")
_VERDICT_OF_ANSWER = {"yes": PASS, "no": FAIL, "not_applicable": NOT_APPLICABLE, "uncertain": UNCERTAIN}
MAX_EVIDENCE_CHARS = 300


@dataclass(frozen=True)
class CategoryCheckSet:
    name: str
    checks: tuple[CheckSpec, ...]
    # The KB conditions its checks test (CheckSpec.condition_id names one); empty for a category judged without conditions.
    conditions: tuple[Condition, ...] = ()


@dataclass
class ItemPlan:
    # Check key ("<category index>.<check index>") -> question id.
    asked: dict[str, str] = field(default_factory=dict)
    # Question id -> the question as the model reads it. One question shared by two categories is asked once.
    questions: dict[str, str] = field(default_factory=dict)


def plan_item(sets: Sequence[CategoryCheckSet]) -> ItemPlan:
    plan = ItemPlan()
    by_question: dict[str, str] = {}
    for ci, check_set in enumerate(sets):
        for ki, check in enumerate(check_set.checks):
            qid = by_question.get(check.question)
            if qid is None:
                qid = f"q{len(by_question) + 1}"
                by_question[check.question] = qid
                plan.questions[qid] = check.question
            plan.asked[f"{ci}.{ki}"] = qid
    return plan


def relatives_text(relatives: Mapping[str, object] | None) -> str:
    """The words of an item's parents and children ({"parents": [{type, title, text}], "children": [...]}) a quote may come from."""
    parts: list[str] = []
    for side in ("parents", "children"):
        for relative in (relatives or {}).get(side) or []:
            if isinstance(relative, Mapping):
                parts += [str(relative.get("title") or ""), str(relative.get("text") or "")]
    return " ".join(parts)


@dataclass(frozen=True)
class CheckResult:
    category: str
    kind: str
    question: str
    verdict: str
    evidence: str = ""
    # The KB condition it tests: its id, its text and the documents that state it ("a.pptx, b.docx"); None/"" without one.
    condition_id: str | None = None
    condition: str = ""
    source: str = ""

    def as_dict(self) -> dict:
        return {
            "category": self.category,
            "kind": self.kind,
            "question": self.question,
            "conditionId": self.condition_id,
            "condition": self.condition,
            "source": self.source,
            "verdict": self.verdict,
            "evidence": self.evidence,
        }


@dataclass
class ItemGrade:
    category_scores: dict[str, int]
    category_status: dict[str, str]
    checks: list[CheckResult]
    # The closed issues grading states by itself: none (the model's findings state them on the levels path).
    issues: set[str]
    # The categories with at least one unmet condition, in the rubric's order.
    failed_categories: list[str] = field(default_factory=list)


def grade_item(
    sets: Sequence[CategoryCheckSet],
    plan: ItemPlan,
    answers: Mapping[str, object] | None,
    text: str = "",
    relatives: Mapping[str, object] | None = None,
) -> ItemGrade:
    """`answers`: the model's answers by question id (None or a missing id: unanswered). A quote that neither the text nor its parents and
    children (`relatives`) contain is dropped; a "yes" left without one is "uncertain" (a "no" keeps its verdict). A category none of whose
    checks could be decided is left out of both maps: it was not assessed, and the caller says so."""
    flat = " ".join(f"{text} {relatives_text(relatives)}".split()).casefold()
    scores: dict[str, int] = {}
    status: dict[str, str] = {}
    results: list[CheckResult] = []
    failed: list[str] = []
    for ci, check_set in enumerate(sets):
        conditions = {c.id: c for c in check_set.conditions}
        verdicts: list[str] = []
        for ki, check in enumerate(check_set.checks):
            answer = (answers or {}).get(plan.asked.get(f"{ci}.{ki}", ""))
            raw = answer.get("answer") if isinstance(answer, dict) else None
            verdict = _VERDICT_OF_ANSWER.get(raw, UNANSWERED) if isinstance(raw, str) else UNANSWERED
            quote = " ".join(str(answer.get("quote") or "").split()) if isinstance(answer, dict) else ""
            evidence = quote[:MAX_EVIDENCE_CHARS] if quote and quote.casefold() in flat else ""
            parts = answer.get("parts") if isinstance(answer, dict) else None
            if verdict == PASS and isinstance(parts, list) and parts:
                # A question asking for several things passes only when every one is shown (owner finding 2026-12-17): a part the
                # model found no words for is a "no"; a part quoting words the item and its relatives lack rests on nothing.
                shown = [" ".join(str(p.get("quote") or "").split()) for p in parts if isinstance(p, dict)]
                if any(not q for q in shown):
                    verdict = FAIL
                elif any(q.casefold() not in flat for q in shown):
                    verdict, evidence = UNCERTAIN, ""
                else:
                    evidence = " · ".join(dict.fromkeys(shown))[:MAX_EVIDENCE_CHARS]
            if verdict == PASS and not evidence:
                verdict = UNCERTAIN  # a "yes" that shows no words rests on nothing
            verdicts.append(verdict)
            condition = conditions.get(check.condition_id or "")
            results.append(
                CheckResult(
                    check_set.name,
                    check.kind,
                    check.question,
                    verdict,
                    evidence,
                    condition.id if condition else None,
                    condition.text if condition else "",
                    ", ".join(dict.fromkeys(q.source for q in condition.quotes)) if condition else "",
                )
            )
        applicable = [v for v in verdicts if v in (PASS, FAIL)]
        if FAIL in applicable:
            failed.append(check_set.name)
        if applicable:
            scores[check_set.name] = round(100 * applicable.count(PASS) / len(applicable))
        elif verdicts and all(v == NOT_APPLICABLE for v in verdicts):
            status[check_set.name] = "not_applicable"
        elif any(v == UNCERTAIN for v in verdicts):
            status[check_set.name] = "insufficient_evidence"
        # else: unanswered -> not assessed
    return ItemGrade(scores, status, results, set(), failed)
