import pytest

from app.job_cancel import JobCancelled
from app.leveling.scoring import _SCORING_CHUNK_NODE_COUNT, _categories_of, _score_all_requirements

from .test_scoring import _FakeScoringClient, _requirement_node


def test_a_cancelled_scoring_pass_asks_and_reports_nothing_more() -> None:
    class Cancelled(_FakeScoringClient):
        def score_requirements_for_document(self, *args, **kwargs):  # noqa: ANN002, ANN003, ANN201
            self.calls.append(args)
            raise JobCancelled("gone")

    client, events, warnings = Cancelled({}), [], []
    nodes = [_requirement_node(f"r{i}", f"text {i}") for i in range(_SCORING_CHUNK_NODE_COUNT * 3)]

    with pytest.raises(JobCancelled):
        _score_all_requirements(nodes, client, warnings, None, None, [], events.append, None, 0, 0)

    assert len(client.calls) == 1 and warnings == [] and [e.phase for e in events] == ["score_requirements"]


def test_a_category_that_does_not_apply_is_not_a_renamed_one() -> None:
    a, b = _requirement_node("a", "x"), _requirement_node("b", "y")
    a.quality_category_scores, b.quality_category_scores = {"clarity": 50, "traceability": 0}, {"clarity": 100}
    b.quality_category_status = {"traceability": "not_applicable"}
    assert _categories_of(a) == _categories_of(b)
