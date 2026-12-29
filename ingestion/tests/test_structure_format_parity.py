"""SSE format parity: what the legacy pipeline did per format that an SSE job must still do (tracker exports read by code,
tables written, figures and tables kept with the right item, references, titles, heading evidence), on synthetic documents
(tests/fixtures/build_format_parity_fixtures.py). Expected results are written from the sources, never taken from an engine's output.

The semantic reads here use a scripted answer (the reading a correct model would give for the fixture): what is tested is everything
after the model -- assembly, the contract, the adapter, asset ownership, the written descriptions and the projection. Real-model reading
of these fixtures is not tested here."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from app.canonical.model import (
    Block,
    BlockKind,
    CanonicalDoc,
    Document,
    DocumentFormat,
    Figure,
    SourceRef,
)
from app.config import settings
from app.dispatch import dispatch_by_extension
from app.leveling.llm_leveling import build_survey_tree
from app.leveling.tree_builder import build_baseline_tree
from app.structure import engine as E
from app.structure import integration as I
from app.structure.explicit import explicit_preset
from app.structure.reading_session import ReadingSessionError, ReadingSessionStore
from app.workitem.model import WarningKind, WorkItemMode, WorkItemType

sys.path.insert(0, str(Path(__file__).parent / "fixtures"))
import build_format_parity_fixtures as F  # noqa: E402


@pytest.fixture
def engine_on(monkeypatch):  # noqa: ANN001, ANN201
    monkeypatch.setattr(settings, "structure_engine", "sse")
    monkeypatch.setattr(settings, "structure_reading_storage_authorized", True)


def _no_model(*_args, **_kwargs):  # noqa: ANN002, ANN003, ANN202
    raise AssertionError("a model was asked to read a structure the file states")


def _load(path: Path) -> CanonicalDoc:
    return dispatch_by_extension(path.name, str(path))


def _read(doc: CanonicalDoc, ask=_no_model) -> dict:  # noqa: ANN001
    units = E.units_of(doc)
    return E.read_structure(units, ask, preset=explicit_preset(doc, units)).contract()


def _with(doc: CanonicalDoc, contract: dict) -> CanonicalDoc:
    return doc.model_copy(update={"structure_reading": {"contract": contract}}, deep=True)


def _scripted(units: list[E.Unit], sections: list[tuple], requirements: list[tuple], left_out: tuple[str, ...] = ()):  # noqa: ANN202
    """The answer a correct model gives for one window: sections (key, title text, parent key) and requirements (key, first words,
    last words, code, parent key), located by their exact text."""

    def unit_with(text: str) -> int:
        return next(u.id for u in units if text in u.text)

    def section(key: str, title: str, parent: str | None) -> dict:
        whole = next((u.id for u in units if u.text == title), None)
        if whole is not None:
            return {"key": key, "title_unit": whole, "title": None, "parent": parent}
        return {"key": key, "title_unit": unit_with(title), "title": title, "parent": parent}  # part of a unit: a category cell

    answer = {
        "sections": [section(k, t, p) for k, t, p in sections],
        "requirements": [
            {"key": k, "unit": unit_with(a), "start": a, "end_unit": unit_with(b), "end": b, "code": c, "parent": p}
            for k, a, b, c, p in requirements
        ],
        "attachments": [],
        "left_out": [{"from_unit": unit_with(t), "to_unit": unit_with(t)} for t in left_out],
    }
    calls = []

    def ask(system: str, user: str, schema: dict):  # noqa: ARG001, ANN202
        calls.append(user)
        return answer, {"promptTokens": 1, "completionTokens": 1}

    ask.calls = calls  # type: ignore[attr-defined]
    return ask


def _nodes(tree) -> dict:  # noqa: ANN001
    return {n.title: n for n in tree.nodes if not n.mapping_artifact}


def _parent_title(tree, node) -> str | None:  # noqa: ANN001
    by_id = {n.local_id: n for n in tree.nodes}
    parent = by_id.get(node.canonical_parent_local_id or node.parent_local_id)
    return parent.title if parent else None


# -- F1: a tracker export is read by code, exactly as the file states it ------------------------------------------------------------

TRACKER_EXPECTED = {
    # title: (type, parent title, Customer ID, written description, tags)
    "Electrical System": ("Epic", None, None, "All **electrical** needs.", ["Power"]),
    "Ground Power": ("Epic", "Electrical System", None, "", []),
    "Power Supply": ("Feature", "Ground Power", None, "", []),
    "Converters": ("Feature", "Power Supply", None, "", []),
    "Voltage": ("Requirement", "Converters", "EL-001", "The PSU shall deliver 28 V DC.", ["Power", "Safety"]),
    "Ripple": ("Requirement", "Voltage", "EL-002", "Ripple shall stay below **50 mV**.", []),
    "Protection": ("Requirement", "Converters", "EL-003", "", []),
    "Battery": ("Feature", "Ground Power", None, "", []),
    "Capacity": ("Requirement", "Battery", "EL-004", "The battery shall hold 40 Ah.", []),
    "Communication": ("Epic", None, None, "", []),
    "Link budget": ("Requirement", "Communication", "CM-001", "The link shall close at 50 km.", []),
    "Antennas": ("Feature", "Communication", None, "", []),
}


@pytest.mark.parametrize("build", [F.tracker_csv, F.tracker_xlsx], ids=["csv", "xlsx"])
def test_a_tracker_export_is_built_exactly_as_the_file_states_it_with_no_model_call(build, tmp_path, engine_on) -> None:  # noqa: ANN001
    doc = _load(build(tmp_path))
    contract = _read(doc)  # _no_model raises if the model is asked
    tree = build_baseline_tree(_with(doc, contract))
    nodes = _nodes(tree)
    assert set(nodes) == set(TRACKER_EXPECTED)  # every imported row, and nothing else (no Test Case, no synthetic parent)
    for title, (kind, parent, customer_id, description, tags) in TRACKER_EXPECTED.items():
        node = nodes[title]
        assert (node.type.value, _parent_title(tree, node), node.customer_id) == (kind, parent, customer_id), title
        assert (node.description, node.file_tags) == (description, tags), title
    # The source ID column is never a Customer ID, a title or a description.
    assert not any(n.customer_id and n.customer_id.isdigit() for n in tree.nodes)
    # What the file states but the ladder does not allow is kept as stated and named; the row not imported is named.
    kinds = {w.kind for w in tree.warnings}
    assert {WarningKind.SOURCE_TYPE_SKIPPED, WarningKind.SOURCE_STRUCTURE_VIOLATION} <= kinds
    [violation] = [w for w in tree.warnings if w.kind == WarningKind.SOURCE_STRUCTURE_VIOLATION]
    assert violation.node_ids == [nodes["Link budget"].local_id]
    # A code-read tracker table is the items' source, never an "unattached" asset.
    assert WarningKind.ASSETS_UNATTACHED not in kinds



@pytest.mark.parametrize("build", [F.tracker_csv, F.tracker_xlsx], ids=["csv", "xlsx"])
def test_azure_devops_receives_the_tracker_export_as_the_file_states_it(build, tmp_path, engine_on) -> None:  # noqa: ANN001
    """What is projected for Azure DevOps, not only the canonical reading: no item is added or moved around a stated row (a Requirement
    the file puts directly under an Epic stays there, reported), the stated-structure check finds nothing to fix, and the Standard title
    pass never rewrites a title the file states (browser run, 2026-12-02: a bridge Feature was added, every row was reported missing,
    'Voltage' was retitled)."""
    from app.leveling.requirement_titles import write_requirement_titles
    from app.leveling.rule_builder import verify_tree_against_rules

    doc = _load(build(tmp_path))
    tree = build_baseline_tree(_with(doc, _read(doc)))
    by_id = {n.local_id: n for n in tree.nodes}
    assert not [n.title for n in tree.nodes if n.mapping_artifact]
    for node in tree.nodes:
        _kind, parent, *_ = TRACKER_EXPECTED[node.title]
        assert (by_id[node.parent_local_id].title if node.parent_local_id else None) == parent, node.title
    assert WarningKind.BRIDGE_FEATURE_SYNTHESIZED not in {w.kind for w in tree.warnings}
    assert verify_tree_against_rules(doc, tree) == []

    class Retitler:
        def requirement_titles(self, payload, user_id=None):  # noqa: ANN001, ANN201, ARG002
            return {node_id: {"title": "A model title"} for node_id in payload}

    assert write_requirement_titles(tree.nodes, Retitler(), tree.warnings) == 0
    assert {n.title for n in tree.nodes} == set(TRACKER_EXPECTED)

def test_the_csv_and_the_xlsx_of_the_same_export_give_the_same_items_and_both_modes_the_same_hierarchy(tmp_path, engine_on) -> None:  # noqa: ANN001
    def shape(tree) -> list:  # noqa: ANN001
        return sorted((n.type.value, n.title, _parent_title(tree, n), n.customer_id, n.description) for n in tree.nodes if not n.mapping_artifact)

    csv_doc, xlsx_doc = _load(F.tracker_csv(tmp_path)), _load(F.tracker_xlsx(tmp_path))
    csv_tree = build_baseline_tree(_with(csv_doc, _read(csv_doc)))
    assert shape(csv_tree) == shape(build_baseline_tree(_with(xlsx_doc, _read(xlsx_doc))))
    survey = build_survey_tree(_with(csv_doc, _read(csv_doc)), object(), _NoScores())
    assert shape(survey) == shape(csv_tree)


def test_reading_the_same_export_twice_gives_the_same_reading_and_the_same_identities(tmp_path) -> None:  # noqa: ANN001
    doc = _load(F.tracker_csv(tmp_path))
    first, second = _read(doc), _read(doc)
    assert first == second
    hashes = lambda c: sorted(n.identity_hash for n in build_baseline_tree(_with(doc, c)).nodes)  # noqa: E731
    assert hashes(first) == hashes(second)


def test_an_ordinary_sheet_with_a_type_column_is_not_taken_for_a_tracker_export(tmp_path) -> None:  # noqa: ANN001
    doc = _load(F.plain_requirements_csv(tmp_path))
    assert explicit_preset(doc, E.units_of(doc)) is None  # read by the model like any other document


def test_tracker_markup_reaches_the_reader_as_text_not_tags(tmp_path) -> None:  # noqa: ANN001
    units = E.units_of(_load(F.tracker_csv(tmp_path)))
    assert not any("<div>" in u.text or "<b>" in u.text for u in units)
    assert any("Ripple shall stay below 50 mV." in u.text for u in units)


def test_a_tracker_table_inside_a_document_is_read_by_code_and_the_rest_by_the_model(tmp_path) -> None:  # noqa: ANN001
    tracker = _load(F.tracker_csv(tmp_path))
    intro = Block(id="b0", kind=BlockKind.PARAGRAPH, text="SYS-1 The system shall be maintainable.",
                  source_ref=SourceRef(document_path="mixed.docx", start_offset=0, end_offset=10))  # fmt: skip
    table = tracker.tables[0].model_copy(update={"source_ref": SourceRef(document_path="mixed.docx", start_offset=20, end_offset=21)})
    doc = CanonicalDoc(document=Document(path="mixed.docx", format=DocumentFormat.DOCX, sha256="0"), blocks=[intro], tables=[table])
    units = E.units_of(doc)
    ask = _scripted(units, [], [("m1", "SYS-1 The system", "be maintainable.", "SYS-1", None)])
    contract = E.read_structure(units, ask, preset=explicit_preset(doc, units)).contract()
    assert len(ask.calls) == 1 and "Electrical System" not in ask.calls[0]  # the model never saw the tracker rows
    assert {r["customer_id"] for r in contract["requirements"]} == {"SYS-1", "EL-001", "EL-002", "EL-003", "EL-004", "CM-001"}


# -- F2, F3, F4: figures and tables stay with the item they belong to, by evidence ---------------------------------------------------

ASSET_SECTIONS = [("s1", "Power", None), ("s2", "Battery", "s1"), ("s3", "Layout", None)]
ASSET_REQUIREMENTS = [
    ("r1", "PSU-1 The PSU", "(see Figure 2).", "PSU-1", "s1"),
    ("r2", "PSU-2 The PSU", "in Table 9.", "PSU-2", "s1"),
    ("r3", "BAT-1 The battery", "hold 40 Ah.", "BAT-1", "s2"),
    ("r4", "The battery shall charge", "in 2 h.", "BAT-2", "s2"),
    ("r5", "The battery connector", "this drawing.", "BAT-3", "s2"),
]


def _asset_tree(tmp_path: Path, mode: str = "baseline"):  # noqa: ANN202
    doc = _load(F.assets_docx(tmp_path))
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, ASSET_SECTIONS, ASSET_REQUIREMENTS)).contract()
    read = _with(doc, contract)
    tree = build_baseline_tree(read) if mode == "baseline" else build_survey_tree(read, object(), _NoScores())
    by_code = {n.customer_id: n for n in tree.nodes if n.customer_id}
    by_title = {n.title: n for n in tree.nodes if n.type != WorkItemType.REQUIREMENT and not n.mapping_artifact}
    return doc, tree, by_code, by_title


# Owner finding (2026-12-13): a requirement read from a table row showed the document's opening paragraphs as its source: its position
# counted from the start of its row, and the excerpt read it as a position in the whole document.
def test_a_requirement_read_from_a_table_row_shows_that_row_as_its_source(tmp_path, engine_on) -> None:  # noqa: ANN001
    from app.source_excerpt import excerpt_for_span

    doc, _tree, req, _sec = _asset_tree(tmp_path)
    table = doc.tables[1]
    for code in ("BAT-2", "BAT-3"):  # the rows of the requirements table (BAT-1 is a paragraph before it)
        ref = req[code].source_ref
        assert (ref.start_offset, ref.end_offset, ref.page) == (table.source_ref.start_offset, table.source_ref.end_offset, table.source_ref.page)
        # What the review page asks for: the item's position, with its Customer ID as the row to show.
        excerpt = excerpt_for_span(doc, ref.start_offset, ref.end_offset, ref.page, row_hint=code, block_id=ref.block_id, last_block_id=ref.last_block_id)
        assert excerpt.kind == "table"
        rows = excerpt.text.splitlines()
        assert any(code in row for row in rows) and not any(other in excerpt.text for other in {"BAT-2", "BAT-3"} - {code})
    # A requirement written in a paragraph keeps its own block and position.
    assert req["BAT-1"].source_ref.block_id is not None and req["PSU-1"].source_ref.block_id is not None


# Owner finding (2026-12-13): requirements read from the rows of a requirements table each had that table attached, though the table is
# where they came from; and a row's other columns (a verification method, say) are part of the requirement, so they are written in.
def test_a_requirement_read_from_a_table_row_is_written_from_its_cells_without_its_own_table(tmp_path, engine_on) -> None:  # noqa: ANN001
    from docx import Document

    document = Document()
    document.add_heading("Battery", level=1)
    document.add_paragraph("The battery requirements.")
    table = document.add_table(rows=3, cols=3)
    for r, cells in enumerate(
        [("ID", "Requirement", "Verification"), ("BAT-2", "The battery shall charge in 2 h.", "Test"), ("BAT-3", "The battery shall hold 40 Ah.", "")]
    ):
        for c, text in enumerate(cells):
            table.cell(r, c).text = text
    path = tmp_path / "rows.docx"
    document.save(str(path))
    doc = _load(path)
    units = E.units_of(doc)
    # As read live: the statement spans the whole row, its ID cell and its other columns included.
    contract = E.read_structure(
        units, _scripted(units, [("s1", "Battery", None)], [("r1", "BAT-2", "Test", "BAT-2", "s1"), ("r2", "BAT-3", "40 Ah.", "BAT-3", "s1")])
    ).contract()
    tree = I.canonical_tree(_with(doc, contract), WorkItemMode.BASELINE)
    req = {n.customer_id: n for n in tree.nodes if n.customer_id}
    assert req["BAT-2"].description == "The battery shall charge in 2 h.\n\nVerification: Test"
    # The same through the whole build in both modes (seen live: the final step put the reading's bare statement back over it).
    for built in (build_baseline_tree(_with(doc, contract)), build_survey_tree(_with(doc, contract), object(), _NoScores())):
        final = {n.customer_id: n for n in built.nodes if n.customer_id}
        assert final["BAT-2"].description == "The battery shall charge in 2 h.\n\nVerification: Test"
        assert final["BAT-2"].table_ids == []
    assert req["BAT-3"].description == "The battery shall hold 40 Ah."  # an empty column writes nothing
    assert req["BAT-2"].statement.startswith("BAT-2")  # the statement as read stays as it is
    assert req["BAT-2"].table_ids == [] and req["BAT-3"].table_ids == []
    # Its rows are all requirements: the table is accounted for by them, not left over for a reviewer to place.
    assert not [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED and doc.tables[0].id in w.detail.get("table_ids", [])]


# Seen live (2026-12-13, a re-read of job 0d149c9f's file, qwen3.6:35b): the model took each table's header row ("Requirement ID |
# Requirement | Status/owner") as the title of the section above it, so every real heading after it became the previous section's text.
# A header row is never a section's title when a heading of the document stands just before its table: the heading is.
def test_a_tables_header_row_is_not_a_section_title_when_a_heading_stands_before_the_table(tmp_path) -> None:  # noqa: ANN001
    from docx import Document

    document = Document()
    document.add_heading("4 Mechanical", level=1)
    document.add_heading("4.1 Mass", level=2)
    first = document.add_table(rows=2, cols=2)
    for cell, text in zip(first.rows[0].cells + first.rows[1].cells, ["Requirement ID", "Requirement", "MEC-01", "The unit shall not exceed 14 kg."]):
        cell.text = text
    document.add_heading("4.2 Mounting", level=2)
    document.add_paragraph("Mounting is to the baseplate.")  # an opening paragraph between the heading and the table
    second = document.add_table(rows=2, cols=2)
    for cell, text in zip(second.rows[0].cells + second.rows[1].cells, ["ID", "Text", "MEC-02", "The pins shall align within 0.1 mm."]):
        cell.text = text
    path = tmp_path / "header-row.docx"
    document.save(str(path))
    doc = _load(path)
    units = E.units_of(doc)
    ask = _scripted(
        units,
        [("s4", "4 Mechanical", None), ("s41", "4.1 Mass", "s4"), ("s42", "ID | Text", "s4")],  # 4.2 read as the second table's header
        [("r1", "MEC-01", "14 kg.", "MEC-01", "s41"), ("r2", "MEC-02", "0.1 mm.", "MEC-02", "s42")],
    )
    contract = E.read_structure(units, ask).contract()
    title_of = {sec["key"]: sec["title"] for sec in contract["sections"]}
    assert title_of["w0.s42"] == "4.2 Mounting"
    own_text = " ".join(entry["text"] for entry in contract["context"] if entry["section"] == "w0.s41")
    assert "4.2 Mounting" not in own_text


def test_a_header_row_title_stays_when_no_heading_stands_before_its_table(tmp_path) -> None:  # noqa: ANN001
    from docx import Document

    document = Document()
    document.add_heading("4 Mechanical", level=1)
    table = document.add_table(rows=2, cols=2)
    for cell, text in zip(table.rows[0].cells + table.rows[1].cells, ["Mounting", "Requirement", "MEC-02", "The pins shall align within 0.1 mm."]):
        cell.text = text
    path = tmp_path / "row-title.docx"
    document.save(str(path))
    doc = _load(path)
    units = E.units_of(doc)
    ask = _scripted(units, [("s4", "4 Mechanical", None), ("s42", "Mounting | Requirement", "s4")], [("r2", "MEC-02", "0.1 mm.", "MEC-02", "s42")])
    contract = E.read_structure(units, ask).contract()
    assert {sec["key"]: sec["title"] for sec in contract["sections"]}["w0.s42"] == "Mounting | Requirement"


# Seen live (2026-12-13, job 0d149c9f, qwen3.6:35b): the model marked a section's opening paragraph as left out (as it does boilerplate).
# The section is written as an Epic, so its text reached neither the Epic nor the left-out report, and the reviewer was told to fix it by
# hand. A written section keeps the paragraphs between its heading and its first requirement or subsection, whatever the reading says.
def _intro_doc(tmp_path):  # noqa: ANN001, ANN202
    from docx import Document

    document = Document()
    document.add_heading("1 Scope", level=1)
    document.add_paragraph("This specification covers the enclosure envelopes.")
    document.add_paragraph("SCP-01 The documentation shall trace to baselines.")
    document.add_heading("2 Configurations", level=1)
    document.add_paragraph("Configuration A and Configuration B.")
    document.add_heading("3 Mechanical", level=1)
    document.add_paragraph("Chapter 3 specifies the mechanical requirements.")
    document.add_heading("3.1 Mass", level=2)
    document.add_paragraph("MEC-01 The unit shall not exceed 14 kg.")
    path = tmp_path / "intro.docx"
    document.save(str(path))
    doc = _load(path)
    units = E.units_of(doc)
    ask = _scripted(
        units,
        [("s1", "1 Scope", None), ("s2", "2 Configurations", None), ("s3", "3 Mechanical", None), ("s31", "3.1 Mass", "s3")],
        [("r1", "SCP-01 The", "to baselines.", "SCP-01", "s1"), ("r2", "MEC-01 The", "14 kg.", "MEC-01", "s31")],
        left_out=("This specification covers", "Configuration A and", "Chapter 3 specifies"),
    )
    return doc, E.read_structure(units, ask).contract()


def test_a_written_sections_opening_paragraphs_are_its_own_text_even_when_read_as_left_out(tmp_path) -> None:  # noqa: ANN001
    doc, contract = _intro_doc(tmp_path)
    left = [entry["text"] for entry in contract["left_out"]]
    own = {entry["section"]: entry["text"] for entry in contract["context"] if entry.get("text", "").strip()}
    assert own.get("w0.s1") == "This specification covers the enclosure envelopes."  # before its first requirement
    assert own.get("w0.s3") == "Chapter 3 specifies the mechanical requirements."  # before its first subsection
    # A section with no requirement under it is not written: its text stays left out, and is reported as such.
    assert left == ["Configuration A and Configuration B."]
    for built in (build_baseline_tree(_with(doc, contract)), build_survey_tree(_with(doc, contract), object(), _NoScores())):
        by_title = {n.title: n for n in built.nodes if not n.mapping_artifact}
        assert by_title["Scope"].description == "This specification covers the enclosure envelopes."
        assert by_title["Mechanical"].description == "Chapter 3 specifies the mechanical requirements."
        assert not [w for w in built.warnings if w.kind == WarningKind.TEXT_UNACCOUNTED and "paragraph" in w.raw]


# Owner finding (2026-12-13): the Feature the Azure DevOps projection adds over requirements placed directly under an Epic repeated its
# title as its description. It is structure only, so it has no text of its own: its description is empty, like any such section.
def test_the_bridge_feature_has_no_description_of_its_own(tmp_path, engine_on) -> None:  # noqa: ANN001
    from docx import Document

    document = Document()
    document.add_heading("1 Scope", level=1)
    document.add_paragraph("SCP-01 The documentation shall trace to baselines.")
    path = tmp_path / "bridge.docx"
    document.save(str(path))
    doc = _load(path)
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, [("s1", "1 Scope", None)], [("r1", "SCP-01 The", "to baselines.", "SCP-01", "s1")])).contract()
    for built in (build_baseline_tree(_with(doc, contract)), build_survey_tree(_with(doc, contract), object(), _NoScores())):
        bridges = [n for n in built.nodes if n.mapping_artifact and n.type == WorkItemType.FEATURE]
        assert bridges and all(n.title == "Scope" and n.description == "" for n in bridges)


# Owner finding (2026-12-13): the new-job page lost its "What it will build" tree when the structure reading became the default: the tree was
# drawn from the older file reading, which is no longer made. The reading's outline is the tree the job builds from it, exactly: the same
# Epics and Features (the bridge Feature included), each with the requirements under it, and a section with no requirement not an item.
def test_the_readings_outline_is_the_tree_the_job_builds(tmp_path, engine_on) -> None:  # noqa: ANN001
    from docx import Document

    document = Document()
    document.add_heading("1 Scope", level=1)
    document.add_paragraph("SCP-01 The documentation shall trace to baselines.")
    document.add_heading("2 Glossary", level=1)
    document.add_paragraph("LRU: line replaceable unit.")
    document.add_heading("3 Mechanical", level=1)
    document.add_heading("3.1 Mass", level=2)
    document.add_paragraph("MEC-01 The unit shall not exceed 14 kg.")
    document.add_paragraph("MEC-02 The unit shall not exceed 300 mm.")
    path = tmp_path / "outline.docx"
    document.save(str(path))
    doc = _load(path)
    units = E.units_of(doc)
    contract = E.read_structure(
        units,
        _scripted(
            units,
            [("s1", "1 Scope", None), ("s2", "2 Glossary", None), ("s3", "3 Mechanical", None), ("s31", "3.1 Mass", "s3")],
            [("r1", "SCP-01 The", "to baselines.", "SCP-01", "s1"), ("r2", "MEC-01 The", "14 kg.", "MEC-01", "s31"),
             ("r3", "MEC-02 The", "300 mm.", "MEC-02", "s31")],
        ),
    ).contract()
    outline = I.reading_outline(doc, contract)
    built = build_baseline_tree(_with(doc, contract))
    groups = [n for n in built.nodes if n.type != WorkItemType.REQUIREMENT]
    assert sorted((row["type"], row["title"]) for row in outline["rows"]) == sorted((n.type.value, n.title) for n in groups)
    assert [(row["type"], row["title"], row["depth"], row["requirements"]) for row in outline["rows"]] == [
        ("Epic", "Scope", 0, 1), ("Feature", "Scope", 1, 1), ("Epic", "Mechanical", 0, 2), ("Feature", "Mass", 1, 2),
    ]
    assert outline["rows"][1]["bridge"] is True and outline["rows"][3]["bridge"] is False
    assert (outline["epics"], outline["features"], outline["requirements"], outline["more"]) == (2, 2, 3, 0)


def test_figures_and_tables_belong_where_the_evidence_puts_them(tmp_path, engine_on) -> None:  # noqa: ANN001
    doc, tree, req, sec = _asset_tree(tmp_path)
    figure = {f.label or f"in {f.table_id}": f.id for f in doc.figures}
    descriptive, requirement_rows = doc.tables[0].id, doc.tables[1].id
    # A figure printed after a requirement, in the same section, with nothing tying it to that requirement: the section's.
    assert figure["Figure 1"] in sec["Power"].figure_ids and figure["Figure 1"] not in req["PSU-1"].figure_ids
    # A figure the requirement refers to ("see Figure 2"), printed in another section: shared by both, the bytes once.
    # Layout holds no requirement: it is not an Azure DevOps item (the projection), but the canonical reading keeps it with its figure.
    assert figure["Figure 2"] in req["PSU-1"].figure_ids and "Layout" not in sec
    canonical = {n.title: n for n in I.canonical_tree(_with(doc, _read_assets(doc)), WorkItemMode.BASELINE).nodes}
    assert figure["Figure 2"] in canonical["Layout"].figure_ids
    # An image in a table cell belongs to the requirement whose statement is that row.
    in_cell = figure[f"in {requirement_rows}"]
    assert in_cell in req["BAT-3"].uncaptioned_figure_ids and not any(in_cell in n.uncaptioned_figure_ids for n in tree.nodes if n is not req["BAT-3"])
    # The descriptive table is the section's; the table of requirements is where its requirements came from, so it is attached to none
    # of them (owner finding 2026-12-13) and still counted as placed (below).
    assert descriptive in sec["Power"].table_ids
    assert not any(requirement_rows in n.table_ids for n in tree.nodes)
    assert WarningKind.ASSETS_UNATTACHED not in {w.kind for w in tree.warnings}  # everything here has an owner


def test_a_supplementary_table_is_written_into_its_items_description_and_a_table_of_requirements_is_not_copied(tmp_path, engine_on) -> None:  # noqa: ANN001
    _doc, _tree, req, sec = _asset_tree(tmp_path)
    power = sec["Power"].description
    assert "<table" in power and "18 V to 32 V" in power and "-40 °C to 70 °C" in power  # the original table, as a table
    assert not any("<table" in n.description for n in (req["BAT-2"], req["BAT-3"], sec["Battery"]))
    assert req["BAT-2"].description.startswith("The battery shall charge in 2 h.")
    assert req["PSU-1"].statement == "PSU-1 The PSU shall deliver 28 V DC (see Figure 2)."  # the statement itself never changes


def test_a_reference_with_no_matching_caption_is_reported_never_guessed(tmp_path, engine_on) -> None:  # noqa: ANN001
    _doc, tree, req, _sec = _asset_tree(tmp_path)
    [warning] = [w for w in tree.warnings if w.kind == WarningKind.ASSET_REFERENCE_UNRESOLVED]
    assert warning.node_ids == [req["PSU-2"].local_id]
    assert warning.detail["references"] == [
        {"node": req["PSU-2"].local_id, "label": "table 9", "candidates": [], "reason": "no_caption"}
    ]
    assert not req["PSU-2"].table_ids and not req["PSU-2"].figure_ids


def test_standard_and_ai_review_carry_the_same_assets_and_descriptions(tmp_path, engine_on) -> None:  # noqa: ANN001
    def shape(tree) -> list:  # noqa: ANN001
        return sorted((n.local_id, tuple(n.figure_ids), tuple(n.uncaptioned_figure_ids), tuple(n.table_ids), n.description if n.type ==
                       WorkItemType.REQUIREMENT else "") for n in tree.nodes)  # fmt: skip

    _, baseline, _, _ = _asset_tree(tmp_path)
    _, survey, _, _ = _asset_tree(tmp_path, "survey")
    assert shape(baseline) == shape(survey)



def test_a_sections_own_text_is_written_in_its_description_and_kept_over_a_summary(tmp_path, engine_on) -> None:  # noqa: ANN001
    """A section's own paragraphs (its introduction) reach Azure DevOps in its description, as on the legacy path, so no paragraph is left
    in no item (browser run, 2026-12-02: text_unaccounted, "their text would not be written"). A summary enrichment writes for it is
    proposed, never written over the document's text."""
    from app.leveling.tree_proof import proof_warnings

    doc, tree, _, sec = _asset_tree(tmp_path)
    assert sec["Power"].description.startswith("Operating limits are listed below.\n\n<table")
    canonical = {n.title: n for n in I.canonical_tree(_with(doc, _read_assets(doc)), WorkItemMode.BASELINE).nodes}
    assert canonical["Layout"].description == "The board layout is shown below."  # kept in the reading; Layout is not an item
    assert sec["Battery"].description == ""  # no text of its own: none, not its title again (owner finding 2026-12-13)
    read = _with(doc, _read_assets(doc))
    assert WarningKind.TEXT_UNACCOUNTED not in {w.kind for w in proof_warnings(read, tree)}

    summarised = I.canonical_tree(read, WorkItemMode.SURVEY)
    for node in summarised.nodes:
        if node.title == "Power":
            node.description = "A summary of the power section."
    power = next(n for n in I.finalize_canonical(summarised, read).nodes if n.title == "Power" and not n.mapping_artifact)
    assert power.description.startswith("Operating limits are listed below.") and power.description_suggestion == "A summary of the power section."


def _read_assets(doc: CanonicalDoc) -> dict:
    units = E.units_of(doc)
    return E.read_structure(units, _scripted(units, ASSET_SECTIONS, ASSET_REQUIREMENTS)).contract()


def test_each_written_table_is_recorded_with_its_exact_html_so_it_can_be_moved(tmp_path, engine_on) -> None:  # noqa: ANN001
    """A reviewer moves a table the reading attached to the wrong item (orchestrator moveTable): the node names each table it writes and
    the exact HTML written, in both modes, so the move takes exactly that table out of one description and into another."""
    for mode in ("baseline", "survey"):
        _, tree, _, sec = _asset_tree(tmp_path, mode)
        power = sec["Power"]
        assert list(power.table_html) == ["t0"] and power.table_html["t0"] in power.description
        assert all(set(n.table_html) <= set(n.table_ids) for n in tree.nodes)

def test_a_figure_the_loader_could_not_place_is_never_attached_by_its_position() -> None:
    def ref(offset: int) -> SourceRef:
        return SourceRef(document_path="x.docx", start_offset=offset, end_offset=offset)

    doc = CanonicalDoc(
        document=Document(path="x.docx", format=DocumentFormat.DOCX, sha256="0"),
        blocks=[
            Block(id="b0", kind=BlockKind.HEADING, text="Power", heading_level=1, source_ref=ref(1)),
            Block(id="b1", kind=BlockKind.PARAGRAPH, text="The PSU shall deliver 28 V DC.", source_ref=ref(2)),
            Block(id="b2", kind=BlockKind.FIGURE, text="[FIGURE: none]", source_ref=ref(0)),  # the end-of-document fallback
        ],
        figures=[Figure(id="f0", source_ref=ref(0))],
    )
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, [("s1", "Power", None)], [("r1", "The PSU", "28 V DC.", None, "s1")])).contract()
    tree = I.canonical_tree(_with(doc, contract), WorkItemMode.BASELINE)
    assert not any(n.uncaptioned_figure_ids or n.figure_ids for n in tree.nodes)
    [warning] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert warning.detail["where"] == {"f0": "position_unknown"}


def test_a_figure_the_loader_could_not_place_has_no_block_in_the_record_so_nothing_suggests_an_item_by_its_position() -> None:
    """The record's figure_blocks feeds the review's suggested item (the nearest item before the figure's block). A figure the loader
    could not place was numbered after the whole body: its block says nothing about where it belongs, so the record gives it none."""

    def ref(offset: int) -> SourceRef:
        return SourceRef(document_path="x.docx", start_offset=offset, end_offset=offset)

    doc = CanonicalDoc(
        document=Document(path="x.docx", format=DocumentFormat.DOCX, sha256="0"),
        blocks=[
            Block(id="b0", kind=BlockKind.HEADING, text="Power", heading_level=1, source_ref=ref(1)),
            Block(id="b1", kind=BlockKind.PARAGRAPH, text="The PSU shall deliver 28 V DC.", source_ref=ref(2)),
            Block(id="b2", kind=BlockKind.FIGURE, text="[FIGURE: none]", source_ref=ref(0)),  # the end-of-document fallback
        ],
        figures=[Figure(id="f0", source_ref=ref(0))],
    )
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, [("s1", "Power", None)], [("r1", "The PSU", "28 V DC.", None, "s1")])).contract()
    tree = I.canonical_tree(_with(doc, contract), WorkItemMode.BASELINE)
    [warning] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert warning.detail["figure_blocks"] == {"f0": None}


def test_a_requirement_refers_to_a_figure_on_the_next_pdf_page(tmp_path, engine_on) -> None:  # noqa: ANN001
    doc = _load(F.cross_page_pdf(tmp_path))
    units = E.units_of(doc)
    ask = _scripted(units, [("s1", "Cooling", None), ("s2", "Drawings", None)], [("r1", "CL-1 The fan", "(see Figure 4).", "CL-1", "s1")])
    tree = build_baseline_tree(_with(doc, E.read_structure(units, ask).contract()))
    [requirement] = [n for n in tree.nodes if n.customer_id == "CL-1"]
    assert requirement.figure_ids == [doc.figures[0].id]


def test_a_slide_keeps_its_picture_and_its_table_with_the_slide(tmp_path, engine_on) -> None:  # noqa: ANN001
    doc = _load(F.slides_pptx(tmp_path))
    units = E.units_of(doc)
    ask = _scripted(
        units,
        [("s1", "Display", None), ("s2", "Brightness", None)],
        [("r1", "DSP-1 The display", "in degrees.", "DSP-1", "s1"), ("r2", "DSP-2 The display", "table above.", "DSP-2", "s2")],
    )
    tree = build_baseline_tree(_with(doc, E.read_structure(units, ask).contract()))
    sections = {n.title: n for n in tree.nodes if n.type != WorkItemType.REQUIREMENT and not n.mapping_artifact}
    assert sections["Display"].uncaptioned_figure_ids == [doc.figures[0].id]
    assert sections["Brightness"].table_ids == [doc.tables[0].id] and "5 cd/m2" in sections["Brightness"].description
    assert WarningKind.ASSET_REFERENCE_UNRESOLVED not in {w.kind for w in tree.warnings}  # "the table above" is not a numbered reference


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("The PSU shall deliver 28 V (see Figure 7).", [("figure", "7")]),
        ("Limits are as defined in Table 3 and shown in Fig. 3-2.", [("table", "3"), ("figure", "3-2")]),
        ("Refer to the Figure 12 for the wiring.", [("figure", "12")]),
        ("ראה איור 4", [("figure", "4")]),
        ("Table 3 lists the operating modes.", []),  # a mention, not a reference
        ("The figure shows the layout.", []),
    ],
)
def test_explicit_references_are_told_apart_from_mentions(text: str, expected: list) -> None:
    assert I.references_in(text) == expected


# -- written descriptions: nothing the document attached to a requirement is left out ---------------------------------------------


def test_an_accepted_rewrite_keeps_the_notes_trace_and_tables_that_follow_the_statement(tmp_path, engine_on) -> None:  # noqa: ANN001
    doc = _load(F.assets_docx(tmp_path))
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, ASSET_SECTIONS, ASSET_REQUIREMENTS)).contract()
    read = _with(doc, contract)
    tree = I.canonical_tree(read, WorkItemMode.SURVEY)
    power = next(n for n in tree.nodes if n.title == "Power")
    table_html = power.description[power.description.index("<table") :]
    power.description = "A short summary of the power section."  # an enrichment pass that summarised the section
    final = I.finalize_canonical(tree, read)
    assert table_html in next(n for n in final.nodes if n.title == "Power").description  # the table is put back


def test_the_written_description_keeps_notes_and_trace_and_the_proposal_keeps_them_too() -> None:
    from app.structure.adapter import written_description

    requirement = {"statement": "The PSU shall deliver 28 V DC.", "notes": [{"text": "Note: at full load."}],
                   "trace": [{"text": "Satisfies: SYS-4"}, {"text": "Derived from: SYS-1"}]}  # fmt: skip
    assert written_description(requirement) == "The PSU shall deliver 28 V DC.\n\nNote: at full load.\n\nSatisfies: SYS-4\nDerived from: SYS-1"


# -- F6: a Standard title is never the bare Customer ID ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("requirement", "title"),
    [
        ({"customer_id": "PSU-1", "statement": "PSU-1 The PSU shall deliver 28 V DC. It is filtered."}, "The PSU shall deliver 28 V DC."),
        ({"customer_id": "PSU-1", "statement": "PSU-1: The PSU shall deliver 28 V DC."}, "The PSU shall deliver 28 V DC."),
        ({"customer_id": "nav.001", "statement": "The receiver shall report its position."}, "The receiver shall report its position."),
        ({"customer_id": "EL-1", "statement": "The 28 V bus shall meet MIL-STD-704F.", "title": "Bus quality"}, "Bus quality"),
        ({"customer_id": None, "statement": "The unit shall boot within 5 s."}, "The unit shall boot within 5 s."),
    ],
)
def test_a_standard_title_comes_from_the_file_or_the_statement_never_the_bare_code(requirement: dict, title: str) -> None:
    from app.structure.adapter import _requirement_title

    assert _requirement_title(requirement) == title


def test_no_requirement_of_a_reading_is_titled_with_its_customer_id(tmp_path, engine_on) -> None:  # noqa: ANN001
    _doc, tree, _req, _sec = _asset_tree(tmp_path)
    assert all(n.title != n.customer_id for n in tree.nodes if n.customer_id)


# -- F7: heading evidence a Word file gives without a heading style ------------------------------------------------------------------


def test_a_bold_line_without_a_heading_style_reaches_the_reader_as_evidence_not_as_a_decision(tmp_path) -> None:  # noqa: ANN001
    doc = _load(F.assets_docx(tmp_path))
    battery = next(b for b in doc.blocks if b.text == "Battery")
    assert battery.kind == BlockKind.PARAGRAPH and battery.hints == ["bold"]  # not made a heading by the loader
    assert all("bold" not in b.hints for b in doc.blocks if b.text.startswith("PSU-1"))
    units = E.units_of(doc)
    text = E.window_text(units, [], [])
    assert "paragraph bold: Battery" in text and "paragraph: PSU-1 The PSU" in text


# -- lifecycle: schema versions -----------------------------------------------------------------------------------------------------


class _FakeRedis:
    def __init__(self) -> None:
        self.data: dict[str, str] = {}

    def get(self, key: str):  # noqa: ANN201
        return self.data.get(key)

    def set(self, key: str, value: str, ex: int | None = None, nx: bool = False):  # noqa: ANN201, ARG002
        if nx and key in self.data:
            return None
        self.data[key] = value
        return True

    def delete(self, *keys: str) -> int:
        return sum(1 for key in keys if self.data.pop(key, None) is not None)


def test_a_reading_made_under_the_previous_contract_version_is_refused_at_submit(monkeypatch) -> None:  # noqa: ANN001
    import json

    store = ReadingSessionStore(_FakeRedis(), 3600)
    session_id, _ = store.create("u1", "sha", "model-a", {"sections": [], "requirements": []})
    key = next(iter(store._redis.data))
    payload = json.loads(store._redis.data[key])
    payload["schema_version"] = "structure-contract-1"
    store._redis.data[key] = json.dumps(payload)
    with pytest.raises(ReadingSessionError) as refused:
        store.claim(session_id, "u1", "sha", "model-a", "job-1")
    assert (refused.value.code, refused.value.field) == ("mismatch", "schema_version")


def test_a_job_that_claimed_a_previous_version_reading_still_builds_from_it(tmp_path, engine_on) -> None:  # noqa: ANN001
    doc = _load(F.assets_docx(tmp_path))
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, ASSET_SECTIONS, ASSET_REQUIREMENTS)).contract()
    for name in ("notices", "explicit_tables"):
        contract.pop(name)  # a version-1 contract has neither
    tree = build_baseline_tree(_with(doc, contract))
    assert {n.customer_id for n in tree.nodes if n.customer_id} == {"PSU-1", "PSU-2", "BAT-1", "BAT-2", "BAT-3"}


class _NoScores:
    def score_requirements_for_document(self, descriptions, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003, ANN201
        return {}


# -- the written result, shared with the orchestrator: what Azure DevOps receives is checked there (orchestrator/test/
# sse-written-descriptions.spec.ts) from exactly what ingestion writes here. REGENERATE_VECTORS=1 rewrites the file.

VECTOR = Path(__file__).parents[2] / "shared" / "test-vectors" / "sse-written-descriptions.json"


def test_the_written_descriptions_match_the_shared_vector(tmp_path, engine_on) -> None:  # noqa: ANN001
    import json
    import os

    _doc, tree, _req, _sec = _asset_tree(tmp_path)
    items = [
        {"title": n.title, "type": n.type.value, "customer_id": n.customer_id, "statement": n.statement, "description": n.description,
         "figure_ids": n.figure_ids, "uncaptioned_figure_ids": n.uncaptioned_figure_ids, "table_ids": n.table_ids}
        for n in tree.nodes if not n.mapping_artifact
    ]  # fmt: skip
    vector = {"source": "tests/fixtures/build_format_parity_fixtures.py assets_docx (synthetic)", "items": items}
    if os.environ.get("REGENERATE_VECTORS") == "1":
        VECTOR.write_text(json.dumps(vector, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    assert json.loads(VECTOR.read_text(encoding="utf-8")) == vector


# -- the wizard's preview and the Write gate's inputs ----------------------------------------------------------------------------------


def test_the_preview_says_what_the_job_will_attach_with_no_model_call(tmp_path) -> None:  # noqa: ANN001
    doc = _load(F.assets_docx(tmp_path))
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, ASSET_SECTIONS, ASSET_REQUIREMENTS)).contract()
    assert I.asset_summary(doc, contract) == {
        "figures": 3, "tables": 2, "unattached": 0, "to_decide": 0, "references_unresolved": 1, "tables_read_by_code": 0,
        "sections_not_items": 1,  # Layout: no requirement in it (its figure stays with PSU-1, which refers to it)
    }  # fmt: skip
    tracker = _load(F.tracker_csv(tmp_path))
    assert I.asset_summary(tracker, _read(tracker))["tables_read_by_code"] == 1
    assert I.asset_summary(tracker, _read(tracker))["tables"] == 0  # the tracker table is the items' source, not an asset


def test_only_a_figure_judged_decorative_is_kept_out_of_the_write_gate_and_an_unattached_table_carries_its_content() -> None:
    def ref(offset: int) -> SourceRef:
        return SourceRef(document_path="x.docx", start_offset=offset, end_offset=offset + 1)

    from app.canonical.model import Table, TableCell

    logo = Figure(id="f0", caption_status="insignificant", source_ref=ref(0))
    photo = Figure(id="f1", source_ref=ref(5))
    doc = CanonicalDoc(
        document=Document(path="x.docx", format=DocumentFormat.DOCX, sha256="0"),
        blocks=[
            Block(id="b0", kind=BlockKind.FIGURE, text="[FIGURE: none]", source_ref=ref(0)),
            Block(id="b1", kind=BlockKind.HEADING, text="Power", heading_level=1, source_ref=ref(2)),
            Block(id="b2", kind=BlockKind.PARAGRAPH, text="The PSU shall deliver 28 V DC.", source_ref=ref(3)),
            Block(id="b3", kind=BlockKind.FIGURE, text="[FIGURE: none]", source_ref=ref(5)),
        ],
        figures=[logo, photo],
        tables=[Table(id="t0", cells=[[TableCell(text="Mode"), TableCell(text="Limit")]], source_ref=ref(1))],
    )
    units = E.units_of(doc)
    answer = _scripted(units, [("s1", "Power", None)], [("r1", "The PSU", "28 V DC.", None, "s1")])
    contract = E.read_structure(units, answer).contract()
    # The logo and the table come before the first section (document context); the photo after the requirement is the section's.
    tree = I.canonical_tree(_with(doc, contract), WorkItemMode.BASELINE)
    [warning] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert warning.detail["relevance"] == {"f0": "decorative", "t0": "uncertain"}
    assert "<table" in warning.detail["table_html"]["t0"] and "Limit" in warning.detail["table_html"]["t0"]
    assert warning.detail["figure_captioned"] == {"f0": False}



def test_a_figure_the_document_captions_is_attached_even_when_vision_judged_it_decorative(tmp_path, engine_on) -> None:  # noqa: ANN001
    """AI Review on the local vision model (browser run, 2026-12-02) judged "Figure 1: PSU wiring" and "Figure 2: Board layout" decorative,
    so none of the document's figures would have been uploaded. The document's own caption outranks that judgement; an image with no
    caption the model judged decorative stays out (a logo)."""

    doc = _load(F.assets_docx(tmp_path))
    judged = doc.model_copy(deep=True)
    for figure in judged.figures:
        figure.caption_status = "insignificant"  # what the vision model said about every image
    for block in judged.blocks:
        if block.kind == BlockKind.FIGURE:
            block.text = "[FIGURE: none]"  # its caption line is not the vision model's caption
    tree = I.canonical_tree(_with(judged, _read_assets(doc)), WorkItemMode.SURVEY)
    labelled = {f.id for f in doc.figures if f.label}
    assert labelled == {"f0", "f2"}
    attachable = {
        figure for n in tree.nodes for figure in [*n.figure_ids, *n.uncaptioned_figure_ids] if figure not in n.insignificant_figure_ids
    }
    assert attachable == labelled  # the captioned figures are written; the uncaptioned image judged decorative is not


def test_ai_review_never_reports_a_structure_change_the_reading_put_back(tmp_path, engine_on) -> None:  # noqa: ANN001
    """AI Review's structure passes regrouped the roots and left "Layout" out; the canonical reading put both back, but the job still said
    so (browser run, 2026-12-02), and the bridge Feature was reported twice. Only what the projection did is reported."""
    from app.workitem.model import IntegrityWarning

    doc = _load(F.assets_docx(tmp_path))
    read = _with(doc, _read_assets(doc))
    tree = I.canonical_tree(read, WorkItemMode.SURVEY)
    tree.warnings += [
        IntegrityWarning.make(WarningKind.ROOTS_REGROUPED, "Grouped 3 root sections under a new Epic."),
        IntegrityWarning.make(WarningKind.FRONT_MATTER_LEFT_OUT, 'Left out: "Layout".'),
        IntegrityWarning.make(WarningKind.BRIDGE_FEATURE_SYNTHESIZED, "'Power' had Requirements directly under it."),
    ]
    final = I.finalize_canonical(tree, read)
    kinds = [w.kind for w in final.warnings]
    assert WarningKind.ROOTS_REGROUPED not in kinds
    # The only left-out notice is the projection's own (Layout holds no requirement), never the reverted pass's.
    assert [w.detail.get("source") for w in final.warnings if w.kind == WarningKind.FRONT_MATTER_LEFT_OUT] == ["projection"]
    epics_with_bridges = {n.parent_local_id for n in final.nodes if n.mapping_artifact}
    assert kinds.count(WarningKind.BRIDGE_FEATURE_SYNTHESIZED) == len(epics_with_bridges)
    assert not any(n.title == "Layout" for n in final.nodes)


def test_an_answer_that_places_text_twice_is_asked_again_and_then_fails_explicitly_never_a_crash(tmp_path) -> None:  # noqa: ANN001
    """qwen3.6 on the synthetic workbook (browser run, 2026-12-02) attached a 'note' to PW-5 that repeats PW-5's own statement: every place
    was found, so it passed validation, and assembly crashed (HTTP 500). Two claims on one text are now an invalid answer, asked once more,
    then a failed reading (the wizard's "could not read"), never a crash or a partial structure."""
    doc = _load(F.general_workbook(tmp_path))
    units = E.units_of(doc)
    unit = next(u for u in units if "replaceable in 5 min" in u.text)
    statement = "The battery shall be replaceable in 5 min."
    answer = {
        "sections": [],
        "requirements": [{"key": "r5", "unit": unit.id, "start": statement, "end": statement, "code": "PW-5", "end_unit": unit.id, "parent": None}],
        "attachments": [{"unit": unit.id, "start": statement, "end": statement, "kind": "note", "owner": "r5"}],
        "left_out": [],
    }
    assert E.validate(answer, units, set(), set()) == ["overlapping_spans"]
    calls = []

    def ask(system, user, schema):  # noqa: ANN001, ANN202, ARG001
        calls.append(user)
        return answer, {"promptTokens": 1, "completionTokens": 1}

    with pytest.raises(E.StructureReadFailed) as failed:
        E.read_structure(units, ask)
    assert failed.value.problems == ["overlapping_spans"] and len(calls) == 2
    # The one re-ask says what was wrong and, since 2026-12-14, which places conflict (an attachment repeating its own requirement's text is
    # not a duplicate the code may drop: it stays the model's to fix); the first ask carries no problems.
    assert E.RETRY_MARKER not in calls[0] and E.RETRY_MARKER + "overlapping_spans (" in calls[1]
    assert f"unit {unit.id}: requirement 0" in calls[1] and "attachment 0" in calls[1] and calls[1].endswith("Do not list an item twice.)")


def test_a_re_ask_tells_the_model_what_was_wrong_outside_the_documents_text() -> None:
    """The problems of a rejected answer reach the model as the application's own words (the retry prompt file), after the document's
    block, never inside it: the document's text stays data."""
    sent = []

    class Client:
        _model = "qwen3.6:35b"

        def _params(self, **kwargs):  # noqa: ANN003, ANN202
            return kwargs

        def _post_chat(self, call, params, user_id):  # noqa: ANN001, ANN202, ARG002
            sent.append(call)

            class Response:
                def raise_for_status(self) -> None: ...

                def json(self) -> dict:
                    return {"content": '{"sections": [], "requirements": [], "attachments": [], "left_out": []}', "usage": {}}

            return Response()

    ask = E.client_ask(Client(), "u")
    ask(E.SYSTEM, "[0] paragraph: The PSU shall deliver 28 V DC.", E.SCHEMA)
    ask(E.SYSTEM, "[0] paragraph: The PSU shall deliver 28 V DC." + E.RETRY_MARKER + "start_not_found", E.SCHEMA)
    first, second = sent
    assert "#problems" not in first.user and "could not be used" not in first.user
    source, after = second.user.split("</source>")
    assert "start_not_found" not in source and "#problems" not in source
    assert "Problems found by code: start_not_found." in after


def test_a_title_inside_a_range_left_out_is_an_invalid_answer() -> None:
    """qwen3.6 on the TV twin (2026-12-02) made the cover line a section title and also left the cover out, units 0-10: both passed
    validation and the reading crashed in assembly after three windows."""
    def ref(offset: int) -> SourceRef:
        return SourceRef(document_path="x.docx", start_offset=offset, end_offset=offset + 1)

    doc = CanonicalDoc(
        document=Document(path="x.docx", format=DocumentFormat.DOCX, sha256="0"),
        blocks=[
            Block(id="b0", kind=BlockKind.TITLE, text="SYSTEM SPECIFICATION", source_ref=ref(0)),
            Block(id="b1", kind=BlockKind.PARAGRAPH, text="Revision A", source_ref=ref(1)),
            Block(id="b2", kind=BlockKind.HEADING, text="Power", heading_level=1, source_ref=ref(2)),
            Block(id="b3", kind=BlockKind.PARAGRAPH, text="The PSU shall deliver 28 V DC.", source_ref=ref(3)),
        ],
    )
    units = E.units_of(doc)
    answer = {
        "sections": [{"key": "cover", "title_unit": 0, "title": None, "parent": None}, {"key": "p", "title_unit": 2, "title": None, "parent": None}],
        "requirements": [{"key": "r", "unit": 3, "start": "The PSU", "end": "28 V DC.", "code": None, "end_unit": 3, "parent": "p"}],
        "attachments": [],
        "left_out": [{"from_unit": 0, "to_unit": 1}],
    }
    assert E.validate(answer, units, set(), set()) == ["overlapping_spans"]
    answer["sections"] = answer["sections"][1:]
    assert E.validate(answer, units, set(), set()) == []


def test_front_matter_is_kept_as_context_but_an_obligation_in_it_is_never_waved_through() -> None:
    """Document text outside every section (front matter) is the document's context: no item is invented for it. A paragraph of it that
    states an obligation is its own record, decided on its own; the rest of the front matter is not counted."""
    from app.leveling.tree_proof import proof_warnings

    def ref(offset: int) -> SourceRef:
        return SourceRef(document_path="x.docx", start_offset=offset, end_offset=offset + 1, page=1)

    doc = CanonicalDoc(
        document=Document(path="x.docx", format=DocumentFormat.DOCX, sha256="0"),
        blocks=[
            Block(id="b0", kind=BlockKind.PARAGRAPH, text="This document describes the controller.", source_ref=ref(0)),
            Block(id="b1", kind=BlockKind.PARAGRAPH, text="All units shall withstand 40 g shock.", source_ref=ref(1)),
            Block(id="b2", kind=BlockKind.HEADING, text="Power", heading_level=1, source_ref=ref(2)),
            Block(id="b3", kind=BlockKind.PARAGRAPH, text="The PSU shall deliver 28 V DC.", source_ref=ref(3)),
        ],
    )
    units = E.units_of(doc)
    read = _with(doc, E.read_structure(units, _scripted(units, [("p", "Power", None)], [("r", "The PSU", "28 V DC.", None, "p")])).contract())
    tree = I.canonical_tree(read, WorkItemMode.BASELINE)
    assert len(tree.nodes) == 2  # Power and its requirement: nothing invented for the front matter
    found = proof_warnings(read, tree)
    [obligation] = [w for w in found if w.kind == WarningKind.OBLIGATION_UNACCOUNTED]
    assert obligation.detail["blockIds"] == ["b1"] and "40 g shock" in obligation.raw
    # The rest of the front matter (cover and contents pages) is not counted as missing text (owner, 2026-12-28).
    assert not [w for w in found if w.kind == WarningKind.TEXT_UNACCOUNTED]

# -- general spreadsheets: what a customer workbook says about its structure reaches the reader, and a correct reading is built exactly --


# Real Excel 97-2003 files, written from the .xlsx fixtures above by xlwt (not a dependency of this repository): synthetic content only.
XLS_FIXTURES = Path(__file__).parent / "fixtures"


def test_a_category_row_is_its_sections_title_never_a_table_written_into_it(tmp_path, engine_on) -> None:  # noqa: ANN001
    """gemma4:26b read the workbook's bold "Battery" row as the Battery section (title: the category cell); the empty rest of the row made
    the section "hold" a table of the header and its own title row, written into its description (2026-12-02)."""
    doc = _load(F.general_workbook(tmp_path))
    units = E.units_of(doc)
    sections = [("power", "Power subsystem", None), ("supply", "Supply", "power"), ("battery", "Battery", "power"), ("comms", "Comms subsystem", None)]
    reqs = [("pw1", "The PSU shall deliver", "28 V DC.", "PW-1", "supply"), ("pw2", "The PSU shall survive", "report the dropout.", "PW-2", "supply"),
            ("pw3", "The PSU shall limit", "to 10 A.", "PW-3", "supply"), ("pw4", "הסוללה תספק", "אמפר-שעה.", "PW-4", "battery"),
            ("pw5", "The battery shall be replaceable", "in 5 min.", "PW-5", "battery"), ("cm1", "The radio shall close", "at 50 km.", "CM-1", "comms")]
    tree = build_baseline_tree(_with(doc, E.read_structure(units, _scripted(units, sections, reqs)).contract()))
    battery = next(n for n in tree.nodes if n.title == "Battery" and not n.mapping_artifact)
    # The parameter rows that follow are the section's context and are written as a table; its own title row is not. They start with a
    # heading row of their own (bold, no empty row before it): they are written under it, never under "Category | Req ID | Requirement".
    assert "<td>Input voltage</td><td>18</td><td>32</td>" in battery.description
    assert "<b>Battery</b>" not in battery.description
    assert "<b>Parameter</b>" in battery.description and "Req ID" not in battery.description

def test_pictures_placed_on_a_sheet_are_kept_with_the_item_their_row_belongs_to(tmp_path, engine_on) -> None:  # noqa: ANN001
    """A picture in a workbook was not read at all: lost without a word (2026-12-02). Each one is now a figure of its sheet's table, on the
    row its anchor cell is in, and goes where that row goes; one on the heading row is in no item and is listed for a decision."""
    doc = _load(F.image_workbook(tmp_path))
    assert [(f.name, f.table_row) for f in doc.figures] == [("Power D2", 1), ("Power D3", 2), ("Power D1", 0)]
    units = E.units_of(doc)
    answer = _scripted(units, [("supply", "Supply", None), ("battery", "Battery", None)],
                       [("pw1", "The PSU shall match", "connector drawing.", "PW-1", "supply"),
                        ("pw2", "The battery shall hold", "40 Ah.", "PW-2", "battery")])  # fmt: skip
    tree = I.canonical_tree(_with(doc, E.read_structure(units, answer).contract()), WorkItemMode.BASELINE)
    owner = {f: n.customer_id or n.title for n in tree.nodes for f in [*n.figure_ids, *n.uncaptioned_figure_ids]}
    assert owner == {"f0": "PW-1", "f1": "Supply"}
    [unattached] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
    assert unattached.detail["figure_ids"] == ["f2"]

def test_independent_tables_on_one_sheet_keep_their_own_columns(tmp_path) -> None:  # noqa: ANN001
    """A parameter table under a requirements table on the same sheet was one table, so "18" and "32" were read and written under
    "Requirement" and "Priority" (2026-12-02). A table that starts after an empty row with a heading row of its own is a table of its own;
    an empty row that only separates groups of the same table does not split it."""
    from app.canonical.model import plain_text_rows

    doc = _load(F.two_table_sheet(tmp_path))
    assert [(t.id, t.caption) for t in doc.tables] == [("t0", "Power"), ("t0_1", None), ("t1", "Comms")]
    params = plain_text_rows(doc.tables[1])
    assert params[0] == ["Parameter", "Min", "Max", "Unit"] and params[1] == ["Input voltage", "18", "32", "V"]
    assert len({t.source_ref.start_offset for t in doc.tables}) == 3  # each table keeps its own identity
    units = E.units_of(doc)
    assert [u.text for u in units if u.kind == "heading"] == ["Power", "Comms"]  # the sheet is named once

def test_an_old_xls_workbook_gives_the_reader_the_same_evidence_as_its_xlsx(tmp_path) -> None:  # noqa: ANN001
    """.xls has its own reader (xlrd, converted to .xlsx): it carried values and merged cells but dropped bold rows, hidden rows and hidden
    sheets, so a hidden row was read as ordinary content (2026-12-02)."""
    xlsx = [(u.kind, u.text, u.hints) for u in E.units_of(_load(F.general_workbook(tmp_path)))]
    xls = [(u.kind, u.text, u.hints) for u in E.units_of(_load(XLS_FIXTURES / "format_parity_general_workbook.xls"))]
    assert xls == xlsx


def test_an_old_xls_tracker_export_is_read_by_code_exactly_like_the_csv(tmp_path, engine_on) -> None:  # noqa: ANN001
    def shape(path: Path) -> list:
        doc = _load(path)
        tree = build_baseline_tree(_with(doc, _read(doc)))  # _no_model raises if the model is asked
        return sorted((n.type.value, n.title, _parent_title(tree, n), n.customer_id) for n in tree.nodes if not n.mapping_artifact)

    assert shape(XLS_FIXTURES / "format_parity_tracker_export.xls") == shape(F.tracker_csv(tmp_path))


def test_a_workbook_gives_the_reader_its_sheets_merged_categories_heading_rows_and_hidden_content(tmp_path) -> None:  # noqa: ANN001
    doc = _load(F.general_workbook(tmp_path))
    units = E.units_of(doc)
    by_text = {u.text: u for u in units}
    assert explicit_preset(doc, units) is None  # not a tracker export: read with structure evidence, by the model
    # Each sheet's name is a heading of its own; the hidden sheet is read and marked, never dropped.
    assert [u.text for u in units if u.kind == "heading"] == ["Power subsystem", "Comms subsystem", "Traceability", "Notes"]
    assert by_text["Notes"].hints == ("sheet", "hidden_sheet")
    # A merged category says which rows it covers; a bold row is marked; a hidden row is read and marked.
    assert by_text["Supply | PW-1 | The PSU shall deliver 28 V DC. | High"].hints == ("spans:col1x3",)
    assert "bold" in next(u for u in units if u.text.startswith("Battery")).hints
    assert next(u for u in units if "replaceable" in u.text).hints == ("hidden",)
    # A formula with no stored result is read as empty, never computed or invented.
    assert next(u for u in units if u.text.startswith("Total load")).text.replace("|", "").split() == ["Total", "load"]


GENERAL_SECTIONS = [("power", "Power subsystem", None), ("supply", "Supply", "power"), ("battery", "Battery", "power"),
                    ("comms", "Comms subsystem", None)]  # fmt: skip
GENERAL_REQUIREMENTS = [
    ("pw1", "The PSU shall deliver", "28 V DC.", "PW-1", "supply"),
    ("pw2a", "The PSU shall survive", "50 ms dropout.", "PW-2", "supply"),
    ("pw2b", "The PSU shall report", "report the dropout.", None, "supply"),
    ("pw3", "The PSU shall limit", "to 10 A.", "PW-3", "supply"),
    ("pw4", "הסוללה תספק", "אמפר-שעה.", "PW-4", "battery"),
    ("pw5", "The battery shall be replaceable", "in 5 min.", "PW-5", "battery"),
    ("cm1", "The radio shall close", "at 50 km.", "CM-1", "comms"),
]


def _general_tree(tmp_path: Path):  # noqa: ANN202
    doc = _load(F.general_workbook(tmp_path))
    units = E.units_of(doc)
    answer = _scripted(units, GENERAL_SECTIONS, GENERAL_REQUIREMENTS)
    left = [u.id for u in units if u.source.startswith(("table:t2:", "table:t3:"))]  # the traceability matrix and the hidden notes
    answer_dict = answer("", "", {})[0]
    answer_dict["left_out"] = [{"from_unit": i, "to_unit": i} for i in left]
    contract = E.read_structure(units, answer).contract()
    return doc, contract, build_baseline_tree(_with(doc, contract))


def test_a_correct_reading_of_a_workbook_builds_its_sheets_categories_and_requirements_exactly(tmp_path, engine_on) -> None:  # noqa: ANN001
    doc, contract, tree = _general_tree(tmp_path)
    parent = {n.customer_id or n.title: _parent_title(tree, n) for n in tree.nodes if not n.mapping_artifact}
    # A sheet is a section, a merged category is a section, a bold heading row is a section; two requirements in one cell are two.
    assert {k: parent[k] for k in ("Supply", "Battery", "PW-1", "PW-2", "PW-3", "PW-4", "PW-5", "CM-1")} == {
        "Supply": "Power subsystem", "Battery": "Power subsystem", "PW-1": "Supply", "PW-2": "Supply", "PW-3": "Supply",
        "PW-4": "Battery", "PW-5": "Battery", "CM-1": "Comms subsystem",
    }  # fmt: skip
    statements = sorted(r["statement"] for r in contract["requirements"])
    assert "The PSU shall report the dropout." in statements and "The PSU shall survive a 50 ms dropout." in statements
    assert "הסוללה תספק 40 אמפר-שעה." in statements  # Hebrew, verbatim
    # The traceability matrix repeats codes but creates nothing: its rows were left out, so no requirement is duplicated.
    codes = [r["customer_id"] for r in contract["requirements"] if r["customer_id"]]
    assert len(codes) == len(set(codes)) == 6
    # The parameter rows are no requirement: they are written, as the table they are, into the section that holds them.
    battery = next(n for n in tree.nodes if n.title == "Battery")
    assert "<table" in battery.description and "18" in battery.description and "Input voltage" in battery.description
    assert not any("Input voltage" in (n.statement or "") for n in tree.nodes)


def test_a_traceability_matrix_the_reading_keeps_as_text_blocks_the_write_until_a_person_confirms_it(tmp_path) -> None:  # noqa: ANN001
    doc = _load(F.general_workbook(tmp_path))
    units = E.units_of(doc)
    structure = E.read_structure(units, _scripted(units, GENERAL_SECTIONS, GENERAL_REQUIREMENTS))
    # Rows that open with a requirement code but are not requirements (the matrix) are never silently ignored: each one is a finding.
    flagged = {structure.units[f.unit].text for f in structure.findings if f.code == "coded_unit_not_a_requirement" and f.blocks_write}
    assert {"PW-1 | TC-11", "CM-1 | TC-21"} <= flagged


def test_the_old_excel_format_is_read_through_the_same_path(tmp_path) -> None:  # noqa: ANN001
    doc = _load(Path(__file__).parent / "fixtures" / "sample.xls")
    units = E.units_of(doc)
    assert units and all(u.kind in ("table_row", "heading") for u in units)
    E.read_structure(units, _scripted(units, [], []))  # assembles: every character accounted for


def test_what_the_reader_could_not_extract_is_still_reported_on_an_sse_job() -> None:
    from app.canonical.model import Table, TableCell

    def ref(offset: int) -> SourceRef:
        return SourceRef(document_path="x.docx", start_offset=offset, end_offset=offset + 1)

    nested = TableCell(text="See inner table", nested_table_dropped=True)
    doc = CanonicalDoc(
        document=Document(path="x.docx", format=DocumentFormat.DOCX, sha256="0"),
        blocks=[
            Block(id="b0", kind=BlockKind.HEADING, text="Power", heading_level=1, source_ref=ref(0)),
            Block(id="b1", kind=BlockKind.PARAGRAPH, text="The PSU shall deliver 28 V DC.", source_ref=ref(1)),
            Block(id="b2", kind=BlockKind.NOTE, text="[UNSUPPORTED: 2 footnote(s) not extracted]", source_ref=ref(9)),
        ],
        tables=[Table(id="t0", cells=[[TableCell(text="Mode"), nested]], source_ref=ref(2))],
    )
    units = E.units_of(doc)
    assert not any("UNSUPPORTED" in u.text for u in units)  # the note is not content for the reader
    contract = E.read_structure(units, _scripted(units, [("s1", "Power", None)], [("r1", "The PSU", "28 V DC.", None, "s1")])).contract()
    kinds = [w.kind for w in I.canonical_tree(_with(doc, contract), WorkItemMode.BASELINE).warnings]
    assert WarningKind.UNSUPPORTED_CONTENT_NOTE in kinds and WarningKind.NESTED_TABLE_DROPPED in kinds


def test_a_tracked_change_is_read_as_the_file_shows_it_and_reported_never_chosen_silently(tmp_path, engine_on) -> None:  # noqa: ANN001
    doc = _load(F.tracked_changes_docx(tmp_path))
    texts = {b.text: b for b in doc.blocks}
    # The inserted value is read (it was silently missing before), the deleted one is not, and the paragraph is marked.
    assert "PSU-1 The PSU shall deliver 28 V DC." in texts and not any("24 V" in t for t in texts)
    assert "tracked_changes" in texts["PSU-1 The PSU shall deliver 28 V DC."].hints
    # Hidden text is read and marked, never dropped silently.
    assert "hidden_text" in texts["PSU-2 The PSU shall log every dropout."].hints
    # The unaccepted changes are reported on the job, in both engines' notice channel.
    units = E.units_of(doc)
    contract = E.read_structure(units, _scripted(units, [], [("r1", "PSU-1 The PSU", "28 V DC.", "PSU-1", None)])).contract()
    notes = [w for w in I.canonical_tree(_with(doc, contract), WorkItemMode.BASELINE).warnings if w.kind == WarningKind.UNSUPPORTED_CONTENT_NOTE]
    assert any("2 tracked change(s) not accepted" in w.detail["text"] for w in notes)


# -- F-SSE3: what Azure DevOps receives is the requirements' hierarchy, never the document's empty or informational sections -------------

D11_SECTIONS = [
    ("s1", "1 Introduction", None), ("s11", "1.1 Identification", "s1"), ("s12", "1.2 Reference documents", "s1"),
    ("s13", "1.3 Abbreviations", "s1"), ("s2", "2 Requirements", None), ("s21", "2.1 Power", "s2"), ("s22", "2.2 Interfaces", "s2"),
    ("s221", "2.2.1 Serial", "s22"), ("s23", "2.3 Environmental", "s2"), ("s24", "2.4 Maintenance", "s2"), ("s3", "3 Scope", None),
    ("s4", "4 Technical data", None), ("s5", "5 Traceability matrix", None),
]  # fmt: skip
D11_REQUIREMENTS = [
    ("r1", "PWR-001 The controller", "less than 5 W.", "PWR-001", "s21"), ("r2", "PWR-002 The controller", "within 3 s.", "PWR-002", "s21"),
    ("r3", "IFC-001 The controller", "one RS-422 port.", "IFC-001", "s221"), ("r4", "The controller shall survive", "onto concrete.", None, "s3"),
]  # fmt: skip
# The sections' titles as items carry them: without their heading numbers (owner finding 2026-12-13).
D11_ITEMS = {"Requirements", "Power", "Interfaces", "Serial", "Scope"}
D11_LEFT_OUT = {"Introduction", "Identification", "Reference documents", "Abbreviations", "Environmental", "Maintenance",
                "Technical data", "Traceability matrix"}  # fmt: skip


def _d11(tmp_path: Path, requirements: list[tuple] = D11_REQUIREMENTS):  # noqa: ANN202
    doc = _load(F.d11_front_matter_docx(tmp_path))
    units = E.units_of(doc)
    answer = _scripted(units, D11_SECTIONS, requirements)(None, "", None)[0]
    trace = next(u for u in units if u.text == "Satisfies: SYS-12")
    # The trace line a correct reading attaches to IFC-001.
    answer["attachments"] = [{"unit": trace.id, "start": "Satisfies:", "end": "SYS-12", "kind": "trace", "owner": "r3"}]
    return doc, _with(doc, E.read_structure(units, lambda *_: (answer, {})).contract())


def test_d11_the_reading_keeps_every_section_and_azure_devops_gets_only_the_requirements_hierarchy(tmp_path, engine_on) -> None:  # noqa: ANN001
    """Production (F-SSE3): all 121 requirements were read, but front matter, a traceability matrix and empty sections became Epics and
    Features. The reading keeps the document whole; the projection makes items only of sections with a requirement below them. The other
    sections are named in one notice, their text stays the document's, and their tables and figure wait for the reviewer's decision."""
    from app.leveling.tree_proof import proof_warnings

    doc, read = _d11(tmp_path)
    canonical = I.canonical_tree(read, WorkItemMode.BASELINE)
    assert {n.title for n in canonical.nodes if n.type != WorkItemType.REQUIREMENT} == D11_ITEMS | D11_LEFT_OUT
    for mode in ("baseline", "survey"):
        tree = build_baseline_tree(read) if mode == "baseline" else build_survey_tree(read, object(), _NoScores())
        items = [n for n in tree.nodes if not n.mapping_artifact]
        assert {n.title for n in items if n.type != WorkItemType.REQUIREMENT} == D11_ITEMS, mode
        requirements = {n.customer_id or n.statement: n for n in items if n.type == WorkItemType.REQUIREMENT}
        assert set(requirements) == {"PWR-001", "PWR-002", "IFC-001", "The controller shall survive a 1 m drop onto concrete."}, mode
        assert requirements["IFC-001"].trace_refs == ["Satisfies: SYS-12"] and "Satisfies: SYS-12" in requirements["IFC-001"].description
        by_id = {n.local_id: n for n in tree.nodes}
        scope = requirements["The controller shall survive a 1 m drop onto concrete."]
        assert by_id[scope.canonical_parent_local_id or scope.parent_local_id].title == "Scope"  # a requirement under "Scope" stays
        [left] = [w for w in tree.warnings if w.kind == WarningKind.FRONT_MATTER_LEFT_OUT]
        assert {part["text"] for part in left.detail["parts"]} == D11_LEFT_OUT
        [assets] = [w for w in tree.warnings if w.kind == WarningKind.ASSETS_UNATTACHED]
        assert len(assets.detail["table_ids"]) == 4 and len(assets.detail["figure_ids"]) == 1
        assert set(assets.detail["where"].values()) == {"container_left_out"}
        assert set(assets.detail["relevance"].values()) == {"uncertain"}  # each one blocks Write until the reviewer decides it
        assert all(html.startswith("<table") for html in assets.detail["table_html"].values())
        # Where each one is, for the figures step (owner, 2026-12-24): a place for every listed asset, its page from the file.
        assert set(assets.detail["asset_places"]) == {*assets.detail["table_ids"], *assets.detail["figure_ids"]}
        # A docx has no pages; each one is under the left-out section that holds it.
        assert {place["section"] for place in assets.detail["asset_places"].values()} <= D11_LEFT_OUT, assets.detail["asset_places"]
        kinds = {w.kind for w in proof_warnings(read, tree)}
        assert WarningKind.TEXT_UNACCOUNTED not in kinds and WarningKind.OBLIGATION_UNACCOUNTED not in kinds
        # Left-out text is never excluded without a decision: the sections that still hold text of their own block Write until handled
        # (a limit stated without "shall" is a requirement too); "None." and "Not applicable." hold nothing to decide.
        [own] = [w for w in tree.warnings if w.kind == WarningKind.TEXT_UNACCOUNTED and w.detail.get("source") == "projection"]
        assert own.detail["sections"] == ["Identification", "Technical data"]


def test_a_section_with_no_requirement_but_an_obligation_in_its_text_stays_an_item(tmp_path, engine_on) -> None:  # noqa: ANN001
    """When it is not certain a section holds nothing to plan, it stays an item: here the reading missed the requirement under "3 Scope",
    so its text (which states an obligation) is the section's own, and "3 Scope" is still written."""
    _, read = _d11(tmp_path, D11_REQUIREMENTS[:3])
    tree = build_baseline_tree(read)
    scope = next(n for n in tree.nodes if n.title == "Scope")
    assert "shall survive a 1 m drop" in scope.description



# -- F-SSE5: the section tree follows the document's own numbering when a reading contradicts it --------------------------------------

def test_a_numbered_chapter_is_never_read_inside_another_numbered_chapter() -> None:
    """On the local model the PDF's "2 Power" was read inside "1 General" (2026-12-02); requirement parents were all right, so only the
    section tree was wrong. Numbers decide only between numbered titles: "2.1 Input" stays in "2 Power", the unnumbered "Thermal" keeps the
    parent the reading gave it, and "3.1 Serial" (its chapter 3 has no heading) moves to the top level rather than into "2.3 Output"."""
    from experiments.structure_eval.run import load

    units = E.units_of(load(Path(__file__).parent.parent / "experiments" / "structure_eval" / "data" / "d2_hierarchy.pdf"))
    answer = _scripted(units, [
        ("g", "1 General", None), ("p", "2 Power", "g"), ("i", "2.1 Input", "p"), ("t", "2.1.1 Transients", "i"), ("o", "2.3 Output", "p"),
        ("h", "Thermal", "p"), ("s", "3.1 Serial", "o"), ("d", "3.2 Discrete", None),
    ], [])(None, "", None)[0]  # fmt: skip
    contract = E.read_structure(units, lambda *_: (answer, {})).contract()
    title = {sec["key"]: sec["title"] for sec in contract["sections"]}
    parent = {sec["title"]: title.get(sec["parent"]) for sec in contract["sections"]}
    assert parent == {"1 General": None, "2 Power": None, "2.1 Input": "2 Power", "2.1.1 Transients": "2.1 Input", "2.3 Output": "2 Power",
                      "Thermal": "2 Power", "3.1 Serial": None, "3.2 Discrete": None}  # fmt: skip

def test_a_hebrew_obligation_in_a_section_with_no_requirement_keeps_it_an_item_and_the_preview_counts_the_rest(tmp_path, engine_on) -> None:  # noqa: ANN001
    """Obligations are not only English: "יש לבצע ..." in a section the reading gave no requirement keeps that section for the reviewer.
    The preview says how many sections are context only, the same count the job leaves out."""
    _, read = _d11(tmp_path)
    contract = read.structure_reading["contract"]
    assert I.asset_summary(read, contract)["sections_not_items"] == len(D11_LEFT_OUT)
    tree = I.canonical_tree(read, WorkItemMode.BASELINE)
    for node in tree.nodes:
        if node.title == "Technical data":
            node.description = "יש לבצע את הבדיקה לפי הטבלה."
    projected = I.project_for_ado(tree, "d11", read)
    assert "Technical data" in {n.title for n in projected.nodes}
