"""Proof checks (app.leveling.tree_proof): a tree that contradicts the document it was built from is flagged, never shipped silently.

Each check compares the tree with the document by source position (which blocks of the document each item holds), never by description
text: SURVEY rewrites and distillation change the text, not where it came from. So every item first records where its text ends
(SourceRef.last_block_id), whatever builder made it.

- requirement_holds_others: a Requirement holds a paragraph that opens with another of the document's codes.
- item_crosses_heading: an item holds a heading of the document that is not its own.
- text_unaccounted: a body paragraph is in no item and was not reported as left out.
- oversized_requirement: a Requirement is far longer than the document's median requirement and states several obligations.

Negative cases rebuild the layouts that once gave a catch-all tree (the TV twin printed without bookmarks before its headings were
promoted; codes of several widths before the study's shape was confirmed). Positive cases: every gold set gives no proof warning."""

from __future__ import annotations

import re
import shutil
import sys
from pathlib import Path

import pytest

from app.canonical.model import BlockKind
from app.dispatch import dispatch_by_extension
from app.leveling.document_grammar import document_code_shape
from app.leveling.llm_leveling import build_survey_tree
from app.leveling.tree_builder import _hash_identity, build_baseline_tree
from app.leveling.tree_proof import PROOF_KINDS, item_spans, proof_warnings
from app.workitem.model import WarningKind, WorkItemType

FIXTURES = Path(__file__).parent / "fixtures"
sys.path.insert(0, str(FIXTURES / "tv_twin"))
sys.path.insert(0, str(FIXTURES))
import build_tv_twin_pdf as twin  # noqa: E402
from build_spec_pdf_fixture import VARIANTS, build_spec_pdf  # noqa: E402

from tests import test_pdf_unmarked_headings_and_code_widths as layouts  # noqa: E402
from tests import test_tv_twin_formats as tv  # noqa: E402
from tests import test_tv_twin_wave3 as wave3  # noqa: E402
from tests import test_twin_spec_pdf as greenhouse  # noqa: E402
from tests.test_structure_contract import (  # noqa: E402
    SimulatedGrouper,
    StructureRefusingClient,
    TitleHashEmbedder,
)

MODES = ("BASELINE", "SURVEY")
HAS_SOFFICE = shutil.which("soffice") is not None
HAS_OCR = shutil.which("tesseract") is not None


@pytest.fixture(scope="module")
def out(tmp_path_factory) -> str:
    return str(tmp_path_factory.mktemp("tree_proof"))


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("<br/>", " ").replace("|", " ")).strip().casefold()


def _build(doc, mode: str, rulebook=None):  # noqa: ANN001, ANN202
    if mode == "BASELINE":
        return build_baseline_tree(doc, rulebook)
    return build_survey_tree(
        doc,
        StructureRefusingClient(),
        grouping_client=SimulatedGrouper(1),
        embed_client=TitleHashEmbedder(),
        rulebook=rulebook,
    )


def _kinds(warnings) -> dict[str, object]:  # noqa: ANN001
    return {w.kind.value: w for w in warnings}


# --- step 0: every item records where its text ends ------------------------------------------------------------------------------------


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("fmt", ["pdf", "docx"])
def test_a_requirement_holds_every_block_of_its_own_text(fmt: str, mode: str, out: str) -> None:
    """A requirement with a list under it holds the list: the block of its last list item is inside the requirement's span."""
    doc, tree = tv._doc(fmt, out), tv._tree(fmt, mode, out)
    spans = item_spans(doc, tree.nodes)
    by_code = {n.customer_id: n for n in tree.nodes if n.customer_id}
    checked = 0
    for section in twin.SECTIONS:
        for req in section.reqs:
            last = req.items[-1] if req.items else req.note
            if not req.code or not last:
                continue
            key = _norm(last)[:30]
            index = next(i for i, b in enumerate(doc.blocks) if key in _norm(b.text))
            assert index in spans[by_code[req.code].local_id], (
                f"{fmt}/{mode}: {req.code} does not hold its last list item"
            )
            checked += 1
    assert checked >= 3


def test_where_an_item_ends_is_never_part_of_its_identity() -> None:
    from app.canonical.model import SourceRef

    ref = SourceRef(document_path="d.pdf", start_offset=10, end_offset=40, page=2)
    assert _hash_identity("text", ref) == _hash_identity(
        "text", ref.model_copy(update={"block_id": "b7", "last_block_id": "b99"})
    )


# --- negative: a tree that contradicts its document is flagged ---------------------------------------------------------------------------


def _catch_all(tree, doc):  # noqa: ANN001, ANN202
    """The catch-all tree the grammar's silent fallback once built (2026-11-29, PR #64): every paragraph folded into the item open before
    it, so each section's first requirement held the section's other requirements, and the last one held everything after it, the back
    matter's table included. Rebuilt from the gold tree, so the expected counts come from the twin itself."""
    from app.leveling.tree_builder import _table_to_html

    tree = tree.model_copy(deep=True)
    shape = document_code_shape(doc, tv._study(doc))
    requirements = [
        n
        for n in tree.nodes
        if n.type == WorkItemType.REQUIREMENT
        and n.customer_id
        and shape.leading(f"{n.customer_id} x")
    ]
    by_parent: dict[str | None, list] = {}
    for node in requirements:
        by_parent.setdefault(node.parent_local_id, []).append(node)
    holders, swallowed = [], set()

    def fold(holder, rest) -> None:  # noqa: ANN001
        end = rest[-1].source_ref
        holder.source_ref = holder.source_ref.model_copy(
            update={"last_block_id": end.last_block_id or end.block_id}
        )
        holder.description = "\n".join([holder.description, *(n.description for n in rest)])
        swallowed.update(n.local_id for n in rest)

    for siblings in by_parent.values():
        if len(siblings) >= 2:
            fold(siblings[0], siblings[1:])
            holders.append(siblings[0].local_id)
    last = next(n for n in requirements if n.local_id == holders[-1])
    later = [
        n
        for n in requirements
        if requirements.index(n) > requirements.index(last) and n.local_id not in swallowed
    ]
    if later:
        fold(last, later)
    last.source_ref = last.source_ref.model_copy(update={"last_block_id": doc.blocks[-1].id})
    last.description = "\n".join([last.description, *(_table_to_html(t) for t in doc.tables[-1:])])
    tree.nodes = [n for n in tree.nodes if n.local_id not in swallowed]
    tree.warnings = [w for w in tree.warnings if w.kind != WarningKind.FRONT_MATTER_LEFT_OUT]
    return tree, holders, last.local_id


@pytest.mark.parametrize("mode", MODES)
def test_a_tree_of_catch_all_requirements_is_flagged(mode: str, out: str) -> None:
    doc = tv._doc("pdf", out)
    tree, holders, last = _catch_all(tv._tree("pdf", mode, out), doc)
    kinds = _kinds(proof_warnings(doc, tree, tv._study(doc)))
    assert set(holders) <= set(kinds["requirement_holds_others"].node_ids)
    assert len(holders) >= 20
    assert last in kinds["oversized_requirement"].node_ids
    assert "item_crosses_heading" in kinds  # the last one runs on into the back matter's headings


def _folded_into_previous(tree, fold):  # noqa: ANN001, ANN202
    """`tree` as a builder that missed the requirements `fold` picks would build it: each one's text joins the requirement before it."""
    tree = tree.model_copy(deep=True)
    kept, gone, holders = None, set(), {}
    for node in tree.nodes:
        if node.type != WorkItemType.REQUIREMENT:
            continue
        if kept is not None and fold(node):
            kept.source_ref = kept.source_ref.model_copy(
                update={"last_block_id": node.source_ref.last_block_id or node.source_ref.block_id}
            )
            gone.add(node.local_id)
            holders.setdefault(kept.local_id, []).append(node.customer_id)
        else:
            kept = node
    tree.nodes = [n for n in tree.nodes if n.local_id not in gone]
    return tree, holders


@pytest.mark.parametrize("mode", MODES)
def test_codes_of_another_width_held_by_the_requirement_before_them_are_flagged(
    mode: str, out: str
) -> None:
    """Before PR #64 a code of another width than the study's examples ("pw_3" beside "aud_1") opened no requirement: its text joined the
    requirement before it. The proof reads the document's codes of every width, so each one held is named."""
    path = layouts._path("code_widths", out)
    doc = dispatch_by_extension(path.name, str(path), languages="eng")
    rulebook = tv._study(doc)
    tree, holders = _folded_into_previous(
        layouts._tree("code_widths", mode, out),
        lambda n: (n.customer_id or "").startswith(("disp_", "pw_", "ir_")),
    )
    assert holders
    warning = _kinds(proof_warnings(doc, tree, rulebook))["requirement_holds_others"]
    assert set(warning.node_ids) == set(holders)
    assert sorted(warning.detail["codes"]) == sorted(c for cs in holders.values() for c in cs)


def _md(tmp_path: Path, text: str):
    from app.loaders.text_loader import load_markdown

    path = tmp_path / "spec.md"
    path.write_text(text, encoding="utf-8")
    return load_markdown(str(path))


SPEC = (
    "# 1 Power\n\n## 1.1 Supply\n\nREQ-001: The unit shall accept 28 V.\n\nREQ-002: The unit shall draw less than 3 A.\n\n"
    "## 1.2 Protection\n\nREQ-003: The unit shall survive a reversed supply.\n\nREQ-004: The unit shall limit inrush current.\n\n"
    "# 2 Data\n\n## 2.1 Logging\n\nREQ-005: The unit shall log every event.\n\nREQ-006: The unit shall keep the log for a year.\n"
)


def test_a_clean_tree_of_a_small_document_has_no_proof_warning(tmp_path: Path) -> None:
    doc = _md(tmp_path, SPEC)
    for mode in MODES:
        tree = _build(doc, mode)
        assert proof_warnings(doc, tree) == [], mode


def test_an_item_that_runs_over_a_heading_is_flagged(tmp_path: Path) -> None:
    """A builder that let REQ-002 run on through section 1.2 (its heading and both requirements) instead of ending at the heading."""
    doc = _md(tmp_path, SPEC)
    tree = build_baseline_tree(doc)
    req2 = next(n for n in tree.nodes if n.customer_id == "REQ-002")
    swallowed = {
        n.local_id
        for n in tree.nodes
        if n.title.endswith("Protection") or n.customer_id in ("REQ-003", "REQ-004")
    }
    tree.nodes = [n for n in tree.nodes if n.local_id not in swallowed]
    last = next(b for b in doc.blocks if b.text.startswith("REQ-004"))
    req2.source_ref = req2.source_ref.model_copy(update={"last_block_id": last.id})
    kinds = _kinds(proof_warnings(doc, tree))
    assert kinds["item_crosses_heading"].node_ids == [req2.local_id]
    assert kinds["item_crosses_heading"].detail["headings"] == 1
    assert kinds["requirement_holds_others"].node_ids == [req2.local_id]
    assert kinds["requirement_holds_others"].detail["codes"] == ["REQ-003", "REQ-004"]


def test_text_in_no_item_is_flagged(tmp_path: Path) -> None:
    doc = _md(tmp_path, SPEC)
    tree = build_baseline_tree(doc)
    tree.nodes = [n for n in tree.nodes if n.customer_id != "REQ-005"]
    kinds = _kinds(proof_warnings(doc, tree))
    assert kinds["text_unaccounted"].detail["count"] == 1
    assert "requirement_holds_others" not in kinds


def test_lines_an_item_holds_are_not_counted_as_missing() -> None:
    from types import SimpleNamespace as N

    from app.leveling.tree_proof import _unaccounted

    def block(i: str, text: str):  # noqa: ANN202
        return N(id=i, text=text, kind=BlockKind.PARAGRAPH, source_ref=N(page=None))

    blocks = [block("b0", "COMPANY CONFIDENTIAL"), block("b1", "The unit shall not be copied."), block("b2", "1 Scope"),
              block("b3", "A real line in no item."), block("b4", "SYS_1")]  # fmt: skip
    contract = {
        "sections": [{"key": "s", "title_ref": {"source": "block:b2"}}],
        "requirements": [{"statement_refs": [], "notes": [], "trace": [{"source": "block:b4"}]}],
        "context": [{"section": None, "source": "block:b0"}, {"section": None, "source": "block:b1"}],
        "left_out": [{"source": "block:b3"}],
    }
    doc = N(blocks=blocks, structure_reading={"contract": contract})

    found = _unaccounted(doc, N(warnings=[]), {})

    by_kind = {w.kind.value: w.detail["blockIds"] for w in found}
    # b4 is the requirement's trace line, written in its description although it is printed outside the item's own blocks.
    # b0 is cover text before the first heading (b2): not counted. b1 is there too but states an obligation.
    assert by_kind == {"obligation_unaccounted": ["b1"], "text_unaccounted": ["b2", "b3"]}


def test_text_reported_as_left_out_is_accounted_for(tmp_path: Path) -> None:
    """Back matter the grammar leaves out (an unnumbered appendix, a revision history) is reported, so it is not unaccounted text."""
    text = (
        "# Revision history\n\nRev A: first issue.\n\n"
        + SPEC
        + "\n# 3 Traceability\n\nREQ-001 SYS_1\n\nREQ-002 SYS_2\n"
    )
    doc = _md(tmp_path, text)
    for mode in MODES:
        tree = _build(doc, mode)
        assert "text_unaccounted" not in _kinds(proof_warnings(doc, tree)), mode


def test_the_proof_runs_at_the_level_exit_in_both_modes(tmp_path: Path) -> None:
    from app.main import _check_requirement_coverage

    doc = _md(tmp_path, SPEC)
    tree = build_baseline_tree(doc)
    tree.nodes = [n for n in tree.nodes if n.customer_id != "REQ-005"]
    checked = _check_requirement_coverage(tree, doc)
    assert WarningKind.TEXT_UNACCOUNTED in {w.kind for w in checked.warnings}


def test_every_proof_kind_is_one_of_the_warning_kinds() -> None:
    assert {k.value for k in PROOF_KINDS} == {
        "requirement_holds_others",
        "item_crosses_heading",
        "text_unaccounted",
        "oversized_requirement",
    }


# --- positive: every gold set gives no proof warning -----------------------------------------------------------------------------------


def _clean(doc, tree, rulebook, label: str) -> None:  # noqa: ANN001
    found = proof_warnings(doc, tree, rulebook)
    assert found == [], f"{label}: " + "; ".join(f"{w.kind.value}: {w.raw}" for w in found)


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize(
    "fmt",
    [
        "pdf",
        "docx",
        pytest.param(
            "doc", marks=pytest.mark.skipif(not HAS_SOFFICE, reason="soffice is not installed")
        ),
    ],
)
def test_the_tv_twin_has_no_proof_warning(fmt: str, mode: str, out: str) -> None:
    doc = tv._doc(fmt, out)
    _clean(doc, tv._tree(fmt, mode, out), tv._study(doc), f"{fmt}/{mode}")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize(
    "label",
    [
        *wave3.TEXT_FORMATS,
        *(
            pytest.param(
                f, marks=pytest.mark.skipif(not HAS_OCR, reason="tesseract is not installed")
            )
            for f in wave3.SCANNED_FORMATS
        ),
    ],
)
def test_the_wave3_formats_have_no_proof_warning(label: str, mode: str, out: str) -> None:
    doc = wave3._doc(label, out)
    _clean(doc, wave3._tree(label, mode, out), tv._study(doc), f"{label}/{mode}")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("label", ["unmarked_headings", "code_widths"])
def test_the_pdf_layout_variants_have_no_proof_warning(label: str, mode: str, out: str) -> None:
    path = layouts._path(label, out)
    doc = dispatch_by_extension(path.name, str(path), languages="eng")
    _clean(doc, layouts._tree(label, mode, out), tv._study(doc), f"{label}/{mode}")


@pytest.mark.parametrize("mode", MODES)
def test_the_greenhouse_twin_has_no_proof_warning(mode: str, out: str) -> None:
    from app.loaders.pdf_loader import load_pdf

    _truth, trees, path = greenhouse._built(out)
    _clean(load_pdf(str(path)), trees[mode], None, f"greenhouse/{mode}")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("variant", VARIANTS)
def test_the_spec_pdf_variants_have_no_proof_warning(variant: str, mode: str, out: str) -> None:
    from app.loaders.pdf_loader import load_pdf

    folder = Path(out) / f"spec_{variant}"
    folder.mkdir(exist_ok=True)
    doc = load_pdf(str(build_spec_pdf(folder, variant)[0]))
    _clean(doc, _build(doc, mode), None, f"{variant}/{mode}")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize(
    "name",
    sorted(
        f.name
        for f in FIXTURES.iterdir()
        if f.suffix
        in (".pdf", ".docx", ".md", ".txt", ".rtf", ".pptx", ".csv", ".xlsx", ".xls", ".png")
    ),
)
def test_every_other_fixture_has_no_proof_warning(name: str, mode: str) -> None:
    """Text before the first heading folded into one "Front Matter" item (mock_prd_flat.docx) is held by that item, all of it."""
    doc = dispatch_by_extension(name, str(FIXTURES / name), languages="eng")
    _clean(doc, _build(doc, mode), None, f"{name}/{mode}")


def test_two_items_sharing_one_id_stop_the_run_instead_of_being_mixed_up():
    # Owner run 2026-12-28: "tst_2" and "bit_1" came out under one ID, and restore_canonical copied one's statement and Customer ID
    # onto the other.
    from app.structure.adapter import nodes_from_contract
    from app.workitem.model import WorkItemMode

    def requirement(code: str) -> dict:
        return {"key": "r", "statement": f"{code} statement", "statement_refs": [{"source": "block:b1", "start": 0, "end": 5}], "customer_id": code}

    with pytest.raises(ValueError, match="two items share one internal ID"):
        nodes_from_contract({"requirements": [requirement("tst_2"), requirement("bit_1")]}, document_path="d.doc", doc_title="d", mode=WorkItemMode.BASELINE)
