"""Customer requirement IDs with internal dots and slashes survive a DOCX ingestion whole and apart.

Real gap: the fixed code pattern stopped at the first '.' or '/', so "SYS-04.2/A-01" read as "SYS-04", and a paragraph opening with
"SYS-04.2/A-01:" was not seen as opening a requirement at all (two requirements were merged into one item without an ID). Customer IDs
are exact string keys (owner rule): spelling, case, punctuation and leading zeros are kept as written.

Both job paths are covered: the baseline builder (the legacy engine's jobs, and the new-job page's reading), where the code pattern
assigns the ID, and SSE, where the reading supplies the code and nothing after it may rewrite it."""

from __future__ import annotations

from pathlib import Path

import pytest
from docx import Document as DocxDocument

from app.dispatch import dispatch_by_extension
from app.leveling.tree_builder import build_baseline_tree
from app.structure import engine as E
from app.workitem.model import WorkItemType
from tests.test_structure_format_parity import _parent_title, _scripted, _with, engine_on  # noqa: F401 -- engine_on is a fixture

FIRST = "SYS-04.2/A-01"
SECOND = "SYS-04.2/A-02"
FIRST_TEXT = "The bracket shall carry 12.5 g along the Z axis."
SECOND_TEXT = "The bracket shall carry 8 g along the X axis."


def _docx(tmp_path: Path) -> Path:
    path = tmp_path / "Shared_Prefix_Ids.docx"
    doc = DocxDocument()
    doc.add_heading("4 Mechanical Requirements", level=1)
    doc.add_heading("4.1 Structural Loads", level=2)
    doc.add_heading("4.1.2 Bracket Strength", level=3)
    doc.add_paragraph(f"{FIRST}: {FIRST_TEXT}")
    doc.add_paragraph(f"{SECOND}: {SECOND_TEXT}")
    doc.save(path)
    return path


def _requirements(tree) -> list:  # noqa: ANN001
    return [n for n in tree.nodes if n.type == WorkItemType.REQUIREMENT and not n.mapping_artifact]


def _assert_two_exact_ids(tree, heading: str) -> None:  # noqa: ANN001
    reqs = {n.customer_id: n for n in _requirements(tree)}
    assert set(reqs) == {FIRST, SECOND}, sorted(map(str, reqs))
    assert FIRST_TEXT in reqs[FIRST].description and SECOND_TEXT not in reqs[FIRST].description
    assert SECOND_TEXT in reqs[SECOND].description and FIRST_TEXT not in reqs[SECOND].description
    assert _parent_title(tree, reqs[FIRST]) == _parent_title(tree, reqs[SECOND]) == heading
    # The dotted heading is a section, never a customer ID.
    assert all(n.customer_id != "4.1.2" for n in tree.nodes)


def test_baseline_ingestion_keeps_both_shared_prefix_ids_whole_and_apart(tmp_path: Path) -> None:
    path = _docx(tmp_path)
    tree = build_baseline_tree(dispatch_by_extension(path.name, str(path)))
    _assert_two_exact_ids(tree, "4.1.2 Bracket Strength")  # the legacy engine (rollback only) names a section as printed


def test_sse_keeps_the_codes_the_reading_gives_exactly(tmp_path: Path, engine_on) -> None:  # noqa: ANN001, F811
    path = _docx(tmp_path)
    doc = dispatch_by_extension(path.name, str(path))
    units = E.units_of(doc)
    sections = [
        ("s1", "4 Mechanical Requirements", None),
        ("s2", "4.1 Structural Loads", "s1"),
        ("s3", "4.1.2 Bracket Strength", "s2"),
    ]
    requirements = [
        ("r1", "The bracket shall carry 12.5 g", "the Z axis.", FIRST, "s3"),
        ("r2", "The bracket shall carry 8 g", "the X axis.", SECOND, "s3"),
    ]
    contract = E.read_structure(units, _scripted(units, sections, requirements)).contract()
    assert [r["customer_id"] for r in contract["requirements"]] == [FIRST, SECOND]
    tree = build_baseline_tree(_with(doc, contract))
    _assert_two_exact_ids(tree, "Bracket Strength")  # the heading number is left out of a title


@pytest.mark.parametrize("code", ["SYS-04.2/A-01", "SRS-12.3.4", "PWR-01/B", "REQ-007.010/X-0001"])
def test_a_coded_paragraph_opens_its_own_requirement_with_the_exact_id(tmp_path: Path, code: str) -> None:
    path = tmp_path / "One.docx"
    doc = DocxDocument()
    doc.add_heading("1 Scope", level=1)
    doc.add_paragraph("REQ-900: The unit shall power up within 2 s.")
    doc.add_paragraph(f"{code}: The unit shall report its state.")
    doc.save(path)
    tree = build_baseline_tree(dispatch_by_extension(path.name, str(path)))
    assert sorted(n.customer_id for n in _requirements(tree)) == sorted(["REQ-900", code])
