"""Two PDF layouts the TV twin did not cover, each of which made one requirement hold the next ones and the last item a catch-all:

- **Headings the PDF does not mark.** A PDF printed without its bookmarks, its headings set at body size: the loader found no heading, the
  document grammar was not applied (it nests sections by their numbered headings) and the fallback folded every paragraph into the item
  open before it, so each section became one requirement and the back matter one giant last item. A reader sees "2.3.1 Terrestrial
  tuner" on a line of its own as a heading; so does the loader now (app.loaders.plain_headings, as for text files and scans).
- **Codes of more than one width.** The study names a few of the document's codes; their pattern was induced from those few alone, so a
  code with a shorter or longer prefix ("pw_3" beside "aud_1") opened no requirement and its text joined the requirement before it. The
  study confirms the shape; the document's own codes of that shape give its widths (app.leveling.code_shape.confirmed_shape).

**The file's own work-item tree is the output hierarchy, exactly:** both must build the TV twin's gold tree (tv_gold_tree.json)."""

from __future__ import annotations

import dataclasses
import re
import sys
from functools import cache
from pathlib import Path

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import NameObject

from app.dispatch import dispatch_by_extension
from app.leveling.llm_leveling import build_survey_tree
from app.leveling.requirement_titles import write_requirement_titles
from app.leveling.tree_builder import build_baseline_tree

TV_TWIN = Path(__file__).parent / "fixtures" / "tv_twin"
sys.path.insert(0, str(TV_TWIN))
import build_tv_twin_pdf as twin  # noqa: E402

from tests.test_structure_contract import (  # noqa: E402
    SimulatedGrouper,
    StructureRefusingClient,
    TitleHashEmbedder,
    ladder_violations,
)
from tests.test_tv_twin_formats import (  # noqa: E402
    _gold_projection,
    _GoldTitles,
    _study,
    _tree_projection,
)

MODES = ("BASELINE", "SURVEY")
# Prefixes of other widths than the three letters of the codes the study names (aud_1, btn_2, men_3, tun_1).
WIDTHS = {"dsp": "disp", "pwr": "pw", "irc": "ir"}


def _renamed(text: str) -> str:
    for old, new in WIDTHS.items():
        text = re.sub(rf"\b{old}_(\d)", rf"{new}_\1", text)
    return text


def _with_widths() -> tuple:
    return tuple(
        dataclasses.replace(
            s,
            reqs=tuple(
                dataclasses.replace(r, code=_renamed(r.code) if r.code else None, text=_renamed(r.text), items=tuple(map(_renamed, r.items)))
                for r in s.reqs
            ),
        )
        for s in twin.SECTIONS
    )


@pytest.fixture(scope="module")
def out(tmp_path_factory) -> str:
    return str(tmp_path_factory.mktemp("pdf_layouts"))


@cache
def _path(label: str, out: str) -> Path:
    folder = Path(out) / label
    folder.mkdir()
    if label == "unmarked_headings":
        built = twin.build_twin_spec_pdf(folder)[0]
        writer = PdfWriter(clone_from=PdfReader(str(built)))
        del writer._root_object[NameObject("/Outlines")]  # printed without its bookmarks: nothing marks the body-size headings
        path = folder / "tv_twin_unmarked.pdf"
        writer.write(str(path))
        return path
    original = twin.SECTIONS
    twin.SECTIONS = _with_widths()
    try:
        return twin.build_twin_spec_pdf(folder)[0]
    finally:
        twin.SECTIONS = original


@cache
def _tree(label: str, mode: str, out: str):
    path = _path(label, out)
    doc = dispatch_by_extension(path.name, str(path), languages="eng")
    rulebook = _study(doc)
    if mode == "BASELINE":
        tree = build_baseline_tree(doc, rulebook)
    else:
        tree = build_survey_tree(
            doc, StructureRefusingClient(), grouping_client=SimulatedGrouper(1), embed_client=TitleHashEmbedder(), rulebook=rulebook
        )
    write_requirement_titles(tree.nodes, _GoldTitles(), tree.warnings)  # what /level does after either build
    return tree


def _want(label: str, requirement_titles: bool) -> set[tuple]:
    want = _gold_projection(requirement_titles)
    if label != "code_widths":
        return want
    return {
        (tuple(_renamed(t) for t in path), type_, _renamed(cid) if cid else cid, _renamed(desc), marks)
        for path, type_, cid, desc, marks in want
    }


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("label", ["unmarked_headings", "code_widths"])
@pytest.mark.parametrize("requirement_titles", [False, True], ids=["structure", "tree"])
def test_the_pdf_builds_the_gold_tree(out: str, label: str, mode: str, requirement_titles: bool) -> None:
    tree = _tree(label, mode, out)
    assert ladder_violations(tree) == [], label
    got, want = _tree_projection(tree, requirement_titles), _want(label, requirement_titles)
    missing, extra = sorted(want - got), sorted(got - want)
    assert not missing and not extra, f"{label}/{mode}: {len(missing)} missing, {len(extra)} extra; first missing {missing[:2]}; first extra {extra[:2]}"


def test_a_contents_line_is_never_a_heading() -> None:
    """A contents entry ("2.1 Input Power ......... 4") names a heading; it is not one. Only the heading itself is promoted."""
    from app.loaders.plain_headings import heading_level

    assert heading_level("2.1 Input Power ..................................") is None
    assert heading_level("2.1 Input Power . . . . . . . . . 4") is None
    assert heading_level("2.1 Input Power") == 2
