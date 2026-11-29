"""Wave 2 gold sets: the TV twin as spreadsheets must build the same tree as its documents (tv_gold_tree.json), the plan's verification
("every format of the TV twin must match its target tree"). Fixtures: fixtures/tv_twin/build_tv_twin_sheets.py.

- The Azure DevOps export states every item: its titles, types and places are kept (owner decision 16), its tags are kept for writing
  (decision 7), its Requirement Type wins (decision 8). Only cleanup applies.
- The plain sheet states no type: the study reads its columns (sheet_study.py); here a hand plan stands in for the model, as the document
  gold test's hand study does. Its section columns state the whole tree, and **the file's own tree is the output hierarchy, exactly**
  (owner, 2026-11-29). Descriptions come only from the file's own text: the sheet has no introduction, so its root's description is empty.
"""

from __future__ import annotations

import json
import re
import sys
from functools import cache
from pathlib import Path

import pytest

from app.dispatch import dispatch_by_extension
from app.leveling.llm_leveling import build_survey_tree
from app.leveling.tree_builder import build_baseline_tree
from tests.test_structure_contract import (
    SimulatedGrouper,
    StructureRefusingClient,
    TitleHashEmbedder,
    ladder_violations,
)

TV_TWIN = Path(__file__).parent / "fixtures" / "tv_twin"
sys.path.insert(0, str(TV_TWIN))
from build_tv_twin_sheets import build_tv_twin_sheets, stated_tags, stated_type  # noqa: E402

GOLD = json.loads((TV_TWIN / "tv_gold_tree.json").read_text(encoding="utf-8"))["nodes"]
GOLD_BY_ID = {n["id"]: n for n in GOLD}
XLS = TV_TWIN / "tv_twin_export.xls"


def _norm(text: str | None) -> str:
    return " ".join((text or "").split()).casefold()


@pytest.fixture(scope="module")
def sheets(tmp_path_factory) -> dict[str, Path]:
    built = build_tv_twin_sheets(tmp_path_factory.mktemp("tv_sheets"))
    if XLS.exists():
        built["export.xls"] = XLS
    return built


def _load(path: Path):
    return dispatch_by_extension(path.name, str(path))


# --- the target: one tree for every rendering -----------------------------------------------------------------------------------------


def _gold_projection(requirement_titles: bool = True) -> set[tuple]:
    def title(n: dict) -> str:
        return n["title"] if requirement_titles or n["type"] != "Requirement" else n["customer_id"] or "-"

    def path(n: dict) -> tuple[str, ...]:
        chain = []
        while n:
            chain.append(title(n))
            n = GOLD_BY_ID.get(n["parent"]) if n["parent"] else None
        return tuple(reversed(chain))

    return {(path(n), n["type"], n["customer_id"], _norm(n["description"]), tuple(n["derived_marks"])) for n in GOLD}


def _tree_projection(tree, requirement_titles: bool = True) -> set[tuple]:
    by_id = {n.local_id: n for n in tree.nodes}

    def title(n) -> str:  # noqa: ANN001
        return n.title if requirement_titles or n.type.value != "Requirement" else n.customer_id or "-"

    def path(n) -> tuple[str, ...]:  # noqa: ANN001
        chain = []
        while n:
            chain.append(title(n))
            n = by_id.get(n.parent_local_id or "")
        return tuple(reversed(chain))

    return {
        (path(n), n.type.value, n.customer_id, _norm(n.description), tuple(getattr(n, "derived_marks", None) or ()))
        for n in tree.nodes
    }


def _assert_gold(tree, label: str, requirement_titles: bool = True, root_description: bool = True) -> None:
    got, want = _tree_projection(tree, requirement_titles), _gold_projection(requirement_titles)
    if not root_description:  # a sheet with no introduction: its root's description is empty, never invented
        root = next(n for n in GOLD if not n["parent"])
        want = {(p, t, c, "" if p == (root["title"],) else d, m) for p, t, c, d, m in want}
    missing, extra = sorted(want - got), sorted(got - want)
    assert not missing and not extra, f"{label}: {len(missing)} missing, {len(extra)} extra; first missing {missing[:2]}; first extra {extra[:2]}"


# --- the Azure DevOps export -----------------------------------------------------------------------------------------------------------

EXPORTS = ("export.csv", "export.xlsx", "export.xls")


def _export(sheets: dict[str, Path], label: str):
    if label not in sheets:
        pytest.skip(f"{label} is built once with xlwt (see build_tv_twin_sheets.py) and is not committed yet")
    return _load(sheets[label])


@cache
def _survey(path: str):
    return build_survey_tree(
        dispatch_by_extension(Path(path).name, path),
        StructureRefusingClient(),
        grouping_client=SimulatedGrouper(1),
        embed_client=TitleHashEmbedder(),
    )


@pytest.mark.parametrize("label", EXPORTS)
def test_the_export_builds_the_gold_tree_in_standard(sheets, label: str) -> None:
    tree = build_baseline_tree(_export(sheets, label))
    assert ladder_violations(tree) == []
    _assert_gold(tree, f"{label}/BASELINE")


@pytest.mark.parametrize("label", EXPORTS)
def test_the_export_builds_the_gold_tree_with_ai_review(sheets, label: str) -> None:
    _export(sheets, label)
    _assert_gold(_survey(str(sheets[label])), f"{label}/SURVEY")


@pytest.mark.parametrize("label", EXPORTS)
@pytest.mark.parametrize("mode", ["BASELINE", "SURVEY"])
def test_the_export_keeps_its_stated_tags_and_requirement_types(sheets, label: str, mode: str) -> None:
    doc = _export(sheets, label)
    tree = build_baseline_tree(doc) if mode == "BASELINE" else _survey(str(sheets[label]))
    by_cid = {n.customer_id: n for n in tree.nodes if n.customer_id}
    wrong = []
    for gold in (n for n in GOLD if n["type"] == "Requirement" and n["customer_id"]):
        node = by_cid.get(gold["customer_id"])
        if node is None:
            wrong.append(f"{gold['customer_id']}: missing")
            continue
        if list(node.file_tags) != stated_tags(gold):
            wrong.append(f"{gold['customer_id']}: tags {node.file_tags} != {stated_tags(gold)}")
        if node.requirement_type != stated_type(gold):
            wrong.append(f"{gold['customer_id']}: type {node.requirement_type!r} != {stated_type(gold)!r}")
    assert not wrong, wrong[:6]


# --- the plain sheet --------------------------------------------------------------------------------------------------------------------

PLAINS = ("plain.csv", "plain.xlsx")

# The plan a model gives for the plain sheet: one header row, the sections in columns 0-3 (outermost first, the product included), the
# code in column 4, the text in column 5 and its trace in column 6.
PLAIN_PLAN = {
    "kind": "requirements_list",
    "summary": "The requirements of a television set and its remote, by section, each with its code and trace.",
    "header_rows": 1,
    "id_column": 4,
    "title_column": None,
    "text_columns": [5, 6],
    "group_columns": [0, 1, 2, 3],
}


class _PlainStudy(StructureRefusingClient):
    def study_spreadsheet(self, sample, user_id=None):  # noqa: ANN001, ANN201
        return dict(PLAIN_PLAN)


@pytest.mark.parametrize("label", PLAINS)
def test_the_plain_sheet_builds_the_gold_structure_with_ai_review(sheets, label: str) -> None:
    """Everything but the requirements' own titles (the sheet states none: the title pass writes them)."""
    tree = build_survey_tree(_load(sheets[label]), _PlainStudy(), grouping_client=SimulatedGrouper(1), embed_client=TitleHashEmbedder())
    assert ladder_violations(tree) == []
    _assert_gold(tree, f"{label}/SURVEY", requirement_titles=False, root_description=False)


@pytest.mark.parametrize("label", PLAINS)
def test_the_plain_sheet_builds_the_gold_structure_in_standard(sheets, label: str) -> None:
    """Both modes use AI to read the file (owner decision 11): Standard studies a plain sheet the same way, and builds the same tree."""
    tree = build_baseline_tree(_load(sheets[label]), sheet_study_client=_PlainStudy())
    assert ladder_violations(tree) == []
    assert all(n.mode.value == "BASELINE" for n in tree.nodes)
    _assert_gold(tree, f"{label}/BASELINE", requirement_titles=False, root_description=False)


def test_every_rendering_carries_every_code_and_requirement_text(sheets) -> None:
    """A fixture check: no rendering lost a row or a code before the builder ever sees it."""
    gold_reqs = [n for n in GOLD if n["type"] == "Requirement"]
    for label, path in sheets.items():
        text = _norm(" ".join(" ".join(cell.text for row in t.cells for cell in row) for t in _load(path).tables))
        missing = [n["customer_id"] or "uncoded" for n in gold_reqs if (n["customer_id"] and not re.search(rf"\b{re.escape(n['customer_id'])}\b", text, re.I))]
        lost = [n["customer_id"] or "uncoded" for n in gold_reqs if _norm(n["description"].split("\n\n")[0])[:60] not in text]
        assert not missing and not lost, (label, missing[:5], lost[:5])
