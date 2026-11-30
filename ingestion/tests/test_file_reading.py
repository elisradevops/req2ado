"""What the new-job page reads off a studied file (app.study.reading): the verdict, the decisions by name, the automatic fixes, what was left
out, and the Epics and Features the job will build -- on the TV twin with its study answer, and in the study response the wizard receives."""

from __future__ import annotations

from app.study.reading import file_reading, heading_id_of
from app.study.rulebook import DocumentRules, FileRulebook
from tests.test_tv_twin_formats import _doc, _study


def test_the_reading_gives_the_verdict_the_decisions_the_fixes_and_the_outline(tmp_path) -> None:
    doc = _doc("pdf", str(tmp_path))
    reading = file_reading(doc, _study(doc))
    assert reading is not None
    assert (
        reading["kind"],
        reading["requirements"],
        reading["withIds"],
        reading["epics"],
        reading["features"],
    ) == ("requirements_export", 121, 120, 10, 25)
    assert reading["coverTitle"] == "[220.3] Vireo Television Set (VTS)"
    assert [
        (d["action"], d["title"], d["newTitle"], d["decision"]) for d in reading["decisions"]
    ] == [
        ("rename", "Requirements", "Vireo Television Set (VTS)", None),
        ("drop_wrapper", "General", None, None),
        ("rename", "Design and construction", "Environment and safety", None),
    ]
    assert [(f["from"], f["to"]) for f in reading["fixes"]] == [("Enclousure", "Enclosure")]
    assert [e["customerId"] for e in reading["examples"]] == ["gen_1", "gen_2", "men_3.a"]
    # A sub-requirement sits under its requirement, named by its code: before the job's short titles, its title is still a whole sentence.
    assert reading["examples"][2]["under"] == "men_3"
    assert any("REQUIREMENT IDENTITIES" in part["text"] for part in reading["leftOut"])
    roots = [o for o in reading["outline"] if o["parent"] is None]
    assert [(r["type"], r["title"], r["requirements"]) for r in roots] == [
        ("Epic", "Requirements", 121)
    ]
    general = next(o for o in reading["outline"] if o["title"] == "General")
    assert (
        general["headingId"] == reading["decisions"][1]["headingId"]
    )  # the page applies a decision to its own outline item


def test_the_outline_is_the_files_original_whatever_was_decided(tmp_path) -> None:
    doc = _doc("pdf", str(tmp_path))
    study = _study(doc)
    general = next(p.block_id for p in study.document.proposals if p.action == "drop_wrapper")
    decided = FileRulebook(
        document=DocumentRules(
            **{**study.document.__dict__, "proposal_decisions": ((general, "accept"),)}
        )
    )
    reading = file_reading(doc, decided)
    assert any(
        o["title"] == "General" for o in reading["outline"]
    )  # the page shows the effect; the outline stays the original
    assert reading["decisions"][1]["decision"] == "accept"


def test_only_grammar_items_name_their_heading() -> None:
    assert (
        heading_id_of("g_b42") == "b42"
        and heading_id_of("g_epic") is None
        and heading_id_of("bl_7") is None
    )


def test_the_study_response_carries_the_reading(tmp_path) -> None:
    from app.main import _prestudy_response

    doc = _doc("pdf", str(tmp_path))
    response = _prestudy_response(doc, _study(doc), "model", [])
    assert response.details is not None and response.details["reading"]["requirements"] == 121


# --- one reading for every file type (UX review 2026-11-30, U1-U3): a spreadsheet, and a document the study learned nothing from, get the
# same reading as a studied document, read off the same build the job runs ------------------------------------------------------------


def _sheets(tmp_path):
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).parent / "fixtures" / "tv_twin"))
    from build_tv_twin_sheets import build_tv_twin_sheets

    from tests.test_tv_twin_sheets import XLS

    built = build_tv_twin_sheets(tmp_path)
    built["export.xls"] = XLS
    return built


def _gold_counts() -> tuple[int, int, int, int]:
    from tests.test_tv_twin_formats import GOLD

    reqs = [n for n in GOLD if n["type"] == "Requirement"]
    return (
        len(reqs),
        sum(1 for n in reqs if n["customer_id"]),
        sum(1 for n in GOLD if n["type"] == "Epic"),
        sum(1 for n in GOLD if n["type"] == "Feature"),
    )


import pytest  # noqa: E402


@pytest.mark.parametrize(
    ("label", "kind"),
    [
        ("export.csv", "requirements_export"),
        ("export.xlsx", "requirements_export"),
        ("export.xls", "requirements_export"),
        ("plain.csv", "requirements_table"),
        ("plain.xlsx", "requirements_table"),
    ],
)
def test_every_sheet_rendering_gets_the_reading_of_the_tree_its_job_builds(
    tmp_path, label: str, kind: str
) -> None:
    from app.dispatch import dispatch_by_extension
    from app.leveling.tree_builder import build_baseline_tree
    from app.workitem.model import WorkItemType
    from tests.test_tv_twin_sheets import _PlainStudy

    path = _sheets(tmp_path)[label]
    doc = dispatch_by_extension(path.name, str(path))
    reading = file_reading(doc, FileRulebook(), _PlainStudy())
    assert reading is not None, label
    tree = build_baseline_tree(
        doc, FileRulebook(), sheet_study_client=_PlainStudy()
    )  # what the job builds
    built = (
        sum(1 for n in tree.nodes if n.type == WorkItemType.REQUIREMENT),
        sum(1 for n in tree.nodes if n.type == WorkItemType.REQUIREMENT and n.customer_id),
        sum(1 for n in tree.nodes if n.type == WorkItemType.EPIC),
        sum(1 for n in tree.nodes if n.type == WorkItemType.FEATURE),
    )
    assert (
        (reading["requirements"], reading["withIds"], reading["epics"], reading["features"])
        == built
        == _gold_counts()
    )
    assert reading["kind"] == kind
    assert [o["title"] for o in reading["outline"] if o["parent"] is None] == [
        "Vireo Television Set (VTS)"
    ]
    assert reading["decisions"] == [] and reading["fixes"] == []
    assert [e["customerId"] for e in reading["examples"]][:2] == ["gen_1", "gen_2"]


def test_a_document_the_study_learned_nothing_from_still_gets_a_reading(tmp_path) -> None:
    doc = _doc("pdf", str(tmp_path))
    reading = file_reading(doc, FileRulebook())
    assert reading is not None
    assert reading["kind"] is None and reading["requirements"] > 0 and reading["outline"]


def test_the_study_response_carries_the_reading_for_a_sheet(tmp_path) -> None:
    from app.dispatch import dispatch_by_extension
    from app.main import _prestudy_response
    from tests.test_tv_twin_sheets import _PlainStudy

    path = _sheets(tmp_path)["plain.csv"]
    doc = dispatch_by_extension(path.name, str(path))
    response = _prestudy_response(doc, FileRulebook(), "none", [], _PlainStudy())
    assert (
        response.details is not None
        and response.details["reading"]["requirements"] == _gold_counts()[0]
    )


def test_a_sheet_the_study_could_not_read_is_not_called_an_export(tmp_path) -> None:
    """Seen live (2026-11-30): the model's sheet study was refused, the sheet was built as one requirement, and the page said "Read as a
    requirements-tool export". A sheet that states no types and could not be read row by row is read as a spreadsheet, nothing more."""
    from app.dispatch import dispatch_by_extension
    from tests.test_structure_contract import StructureRefusingClient

    class _Refusing(StructureRefusingClient):
        def study_spreadsheet(self, sample, user_id=None):  # noqa: ANN001, ANN201
            return {}

    path = _sheets(tmp_path)["plain.csv"]
    doc = dispatch_by_extension(path.name, str(path))
    assert file_reading(doc, FileRulebook(), _Refusing())["kind"] == "spreadsheet"
