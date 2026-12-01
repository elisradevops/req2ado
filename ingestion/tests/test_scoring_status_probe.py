"""The scoring-status probe (scripts/scoring_status_probe.py), offline: a fake client answers like the real one."""

import importlib.util
from pathlib import Path

from app.leveling.score_levels import entry_from_votes

_SPEC = importlib.util.spec_from_file_location("scoring_status_probe", Path(__file__).resolve().parents[1] / "scripts" / "scoring_status_probe.py")
probe = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(probe)
NAMES = [*probe.CHECKLIST, "completeness_as_requirement"]


class _Client:
    def __init__(self, hazard_level_for_na: int) -> None:
        self.calls = 0
        self.hazard_level_for_na = hazard_level_for_na

    def score_requirements_for_document(self, items, category_checklist=None, user_id=None):
        self.calls += 1
        assert category_checklist == probe.CHECKLIST and user_id == "u1"
        out = {}
        for item, text in items.items():
            hazard = 3 if item == "hazard" else -2 if item == "interlock_ref" else self.hazard_level_for_na
            out[item] = entry_from_votes([{"levels": [3, 3, hazard, 4]}], text, builtin=False, names=NAMES)
        return out


def test_the_probe_passes_when_the_inapplicable_category_is_reported_as_such() -> None:
    client = _Client(hazard_level_for_na=-1)
    report = probe.run_probe(client, "u1", 3)
    assert client.calls == 3
    assert report["passed"], report["checks"]


def test_the_probe_fails_when_the_model_gives_an_inapplicable_category_a_level() -> None:
    report = probe.run_probe(_Client(hazard_level_for_na=0), "u1", 3)
    assert not report["passed"]
    assert report["checks"]["na_colour: Safety hazard coverage not applicable in most runs"] is False


def test_the_probe_needs_a_user_and_a_model() -> None:
    import pytest

    with pytest.raises(SystemExit):
        probe.main(["--model", "m"])


def test_insufficient_evidence_is_checked_apart_from_not_applicable() -> None:
    report = probe.run_probe(_Client(hazard_level_for_na=-1), "u1", 3)
    assert report["checks"]["interlock_ref: Safety hazard coverage insufficient evidence in most runs"] is True
    interlock = report["runs"][0]["interlock_ref"]
    assert interlock["categoryStatus"] == {"Safety hazard coverage": "insufficient_evidence"}
    assert "Safety hazard coverage" not in interlock["categoryScores"]
    assert interlock["score"] == probe.overall_from_scores(interlock["categoryScores"])


def test_a_model_that_calls_the_insufficient_case_not_applicable_fails_that_check() -> None:
    class _Mixed(_Client):
        def score_requirements_for_document(self, items, category_checklist=None, user_id=None):
            out = super().score_requirements_for_document(items, category_checklist, user_id)
            out["interlock_ref"] = _entry(items["interlock_ref"], -1)
            return out

    report = probe.run_probe(_Mixed(hazard_level_for_na=-1), "u1", 3)
    assert report["checks"]["interlock_ref: Safety hazard coverage insufficient evidence in most runs"] is False


def _entry(text: str, hazard: int) -> dict:
    return entry_from_votes([{"levels": [3, 3, hazard, 4]}], text, builtin=False, names=NAMES)
