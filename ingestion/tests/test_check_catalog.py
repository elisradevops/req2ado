"""The deterministic layer of quality grading: fact checks decided in code, wording checks that only collect candidate words."""

import pytest

from app.leveling.checks.catalog import CATALOG, ItemFacts, run_fact, wording_candidates


@pytest.mark.parametrize(
    ("facts", "verdict"),
    [
        (ItemFacts("REQ-017 shall report faults. Derived from SYS REQ 152."), "pass"),  # the owner's pptx example (2026-12-15)
        (ItemFacts("The remote shall have a volume button.\n\nSatisfies:\nSYS_1"), "pass"),
        (ItemFacts("The unit shall accept 18 V to 32 V.", trace_refs=["SRS-4"]), "pass"),
        (ItemFacts("The unit shall accept 18 V to 32 V.", trace_link_targets=["SYS_9"]), "pass"),
        (ItemFacts("הדרישה נגזרת מ SYS-12 ותדווח על תקלות."), "pass"),
        (ItemFacts("The unit shall accept an input voltage from 18 V to 32 V DC."), "fail"),  # no reference for why it exists
    ],
)
def test_source_reference_is_a_fact_of_the_item(facts: ItemFacts, verdict: str) -> None:
    assert run_fact("has_source_reference", facts).verdict == verdict


def test_the_same_item_always_gets_the_same_fact_verdicts() -> None:
    facts = ItemFacts("The unit shall withstand 50 V transients lasting up to 50 ms.", customer_id="PWR-011")
    first = {cid: run_fact(cid, facts) for cid, c in CATALOG.items() if c.kind == "fact"}
    assert all(run_fact(cid, facts) == result for cid, result in first.items())
    assert first["has_identifier"].evidence == "PWR-011"
    assert first["has_measured_value"].verdict == "pass"
    assert first["no_placeholder"].verdict == "pass"
    assert first["has_source_reference"].verdict == "fail"


@pytest.mark.parametrize("text", ["The range is TBD.", "Accuracy: T.B.R.", "Value XXX ms", "Limit [insert value]"])
def test_a_placeholder_fails_and_names_itself(text: str) -> None:
    result = run_fact("no_placeholder", ItemFacts(text))
    assert result.verdict == "fail" and result.evidence


def test_a_measured_value_needs_a_unit() -> None:
    assert run_fact("has_measured_value", ItemFacts("The unit shall respond within 200 ms.")).verdict == "pass"
    assert run_fact("has_measured_value", ItemFacts("Accuracy shall be ±5%.")).verdict == "pass"
    assert run_fact("has_measured_value", ItemFacts("The unit shall support 3 modes quickly.")).verdict == "fail"


def test_obligation_word_comes_from_the_standard_only() -> None:
    assert run_fact("uses_obligation_word", ItemFacts("The unit shall respond.")).verdict == "not_applicable"
    assert run_fact("uses_obligation_word", ItemFacts("The unit shall respond.", obligation_forms=["shall"])).verdict == "pass"
    assert run_fact("uses_obligation_word", ItemFacts("The unit must respond.", obligation_forms=["shall"])).verdict == "fail"


@pytest.mark.parametrize(
    ("check_id", "text", "expected"),
    [
        ("no_vague_terms", "The display shall be user-friendly and fast.", ["user-friendly", "fast"]),
        ("no_vague_terms", "The unit shall respond within 200 ms.", []),
        ("no_escape_clauses", "The unit shall log faults where possible.", ["where possible"]),
        ("no_escape_clauses", "המערכת תתעד תקלות ככל האפשר.", ["ככל האפשר"]),
        ("no_combined_needs", "The unit shall log and/or report faults.", ["and/or"]),
        ("no_unclear_negation", "The unit shall not exceed 5 W.", []),  # a prohibition is the standard form
        ("no_unclear_negation", "The unit shall respond when the bus is not idle.", ["not"]),
        ("no_unclear_pronouns", "When the bus resets, it shall report its state.", ["it", "its"]),
        ("active_voice", "Faults shall be reported to the operator.", ["shall be reported"]),
        ("no_open_ended_lists", "The unit shall log faults, warnings, etc.", ["etc."]),
    ],
)
def test_wording_checks_return_the_exact_candidate_words(check_id: str, text: str, expected: list[str]) -> None:
    assert wording_candidates(check_id, text) == expected
