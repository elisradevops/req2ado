"""C10: a node of the canonical reading is scored on its original statement; a rewrite enrichment proposed is scored beside it, in the
same call, and never replaces the original's score."""

from __future__ import annotations

from app.leveling.score_levels import entry_from_votes
from app.leveling.scoring import _apply_quality_scores, proposal_id
from tests.test_scoring import _requirement_node

ORIGINAL = "The PSU shall deliver 28 V DC to the payload."
REWRITE = "The power supply unit shall provide 28 V DC to the payload bus, measured at the connector."


class _ByText:
    """Answers like the real client (levels computed into an entry), a better level for the rewrite, and records what it was asked."""

    def __init__(self) -> None:
        self.asked: dict[str, str] = {}

    def score_requirements_for_document(self, descriptions, criteria_context=None, kb_context=None, category_checklist=None, user_id=None, together=False):  # noqa: ANN001, ANN201, ARG002
        self.asked = dict(descriptions)
        out = {}
        for node_id, text in descriptions.items():
            level = 4 if text == REWRITE else 2
            out[node_id] = entry_from_votes([{"categories": [{"name": "clarity", "level": level}, {"name": "testability", "level": level}, {"name": "atomicity", "level": 4}, {"name": "completeness_as_requirement", "level": 4}], "findings": []}], text)
        return out


def _canonical(local_id: str, description: str):  # noqa: ANN202
    node = _requirement_node(local_id, description)
    node.statement = ORIGINAL
    return node


def test_the_original_statement_is_scored_and_the_rewrite_is_scored_beside_it_in_the_same_call() -> None:
    node = _canonical("r1", REWRITE)
    client = _ByText()
    _apply_quality_scores([node], client, [], "")
    assert client.asked["r1"] == ORIGINAL and client.asked[proposal_id("r1")] == REWRITE  # one call, both texts
    assert node.quality_score == 67  # the original's own score (clarity 50, testability 50, atomicity 100)
    assert node.proposed_quality_score == 100  # the rewrite's, kept apart
    assert node.quality_score != node.proposed_quality_score


def test_there_is_no_proposal_when_enrichment_left_the_statement_as_it_was() -> None:
    node = _canonical("r1", f"<p>{ORIGINAL}</p>")  # markup only: the same wording
    client = _ByText()
    _apply_quality_scores([node], client, [], "")
    assert proposal_id("r1") not in client.asked
    assert node.proposed_quality_score is None and node.quality_score == 67


def test_the_legacy_path_is_unchanged_its_description_is_scored_and_nothing_is_proposed() -> None:
    node = _requirement_node("r1", REWRITE)
    client = _ByText()
    _apply_quality_scores([node], client, [], "")
    assert client.asked["r1"] == REWRITE and proposal_id("r1") not in client.asked
    assert node.quality_score == 100 and node.proposed_quality_score is None
