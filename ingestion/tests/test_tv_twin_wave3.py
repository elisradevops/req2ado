"""Wave 3 gold sets: the TV twin as MD, TXT, RTF, PPTX, a scanned PDF and a multi-page TIFF must build the same tree as its PDF and DOCX
(tv_gold_tree.json). **The file's own work-item tree is the output hierarchy, exactly** (owner, 2026-11-29). Fixtures:
fixtures/tv_twin/build_tv_twin_wave3.py. The study, the gold titles and the projections are the document gold test's own
(test_tv_twin_formats.py), so every format is held to the same target the same way.

MD, TXT, RTF and PPTX state their text exactly, so they must build the gold tree exactly. A scan is read by OCR (app.loaders.ocr): its
hierarchy (every Epic and Feature, its nesting and order) must be exact, and every requirement must be built: a code OCR misread so it
misses the document's shape ("bIt_3", "biIt_5") or doubted below the filter is read back as the document's code (app.loaders.ocr), so no
requirement is lost. Their text is held to a floor, because the OCR engine misreads some characters on this rendering: the font draws "l"
and "i" alike, so some "blt_1" read "bit_1" (a code of the right shape, which nothing on the page marks as wrong), a superscript "²" reads
"?", one code is not seen at all at 300 dpi, and Tesseract splits a few trace codes at the underscore and scores the piece too low to keep.
The floor (90%) holds on every engine build measured: a change that reads less fails.
"""

from __future__ import annotations

import shutil
import sys
from difflib import SequenceMatcher
from functools import cache
from pathlib import Path

import pytest

from app.dispatch import dispatch_by_extension
from app.leveling.llm_leveling import build_survey_tree
from app.leveling.requirement_titles import write_requirement_titles
from app.leveling.tree_builder import build_baseline_tree
from tests.test_structure_contract import (
    SimulatedGrouper,
    StructureRefusingClient,
    TitleHashEmbedder,
    ladder_violations,
)
from tests.test_tv_twin_formats import _gold_projection, _GoldTitles, _study, _tree_projection

sys.path.insert(0, str(Path(__file__).parent / "fixtures" / "tv_twin"))
from build_tv_twin_wave3 import BUILDERS  # noqa: E402

TEXT_FORMATS = ("md", "txt", "rtf", "pptx")
SCANNED_FORMATS = ("scanned.pdf", "tiff")
MODES = ("BASELINE", "SURVEY")
HAS_OCR = shutil.which("tesseract") is not None
# Requirements (of the gold's 121) a scan builds in their gold place, with their gold Customer ID and their text read to at least
# TEXT_READ. Character accuracy differs between engine builds of the same Tesseract version (2026-11-29: 117 on macOS arm64, 112 on CI's
# Ubuntu amd64 for the scanned PDF), so the floor is 90% for both scans; the hierarchy and the count of requirements stay exact.
SCAN_REQUIREMENT_FLOOR = {"scanned.pdf": 109, "tiff": 109}
TEXT_READ = 0.97


@pytest.fixture(scope="module")
def renderings(tmp_path_factory) -> Path:
    return tmp_path_factory.mktemp("tv_wave3")


@cache
def _path(label: str, out: str) -> Path:
    return BUILDERS[label](Path(out))


@cache
def _doc(label: str, out: str):
    path = _path(label, out)
    return dispatch_by_extension(path.name, str(path), languages="eng")


@cache
def _tree(label: str, mode: str, out: str):
    doc = _doc(label, out)
    rulebook = _study(doc)
    if mode == "BASELINE":
        tree = build_baseline_tree(doc, rulebook)
    else:
        tree = build_survey_tree(
            doc, StructureRefusingClient(), grouping_client=SimulatedGrouper(1), embed_client=TitleHashEmbedder(), rulebook=rulebook
        )
    write_requirement_titles(tree.nodes, _GoldTitles(), tree.warnings)  # what /level does after either build
    return tree


def _assert_gold(tree, label: str, requirement_titles: bool) -> None:
    assert ladder_violations(tree) == [], label
    got, want = _tree_projection(tree, requirement_titles), _gold_projection(requirement_titles)
    missing, extra = sorted(want - got), sorted(got - want)
    assert not missing and not extra, f"{label}: {len(missing)} missing, {len(extra)} extra; first missing {missing[:2]}; first extra {extra[:2]}"


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("label", TEXT_FORMATS)
def test_every_text_format_builds_the_gold_structure(renderings, label: str, mode: str) -> None:
    """Everything but the requirements' own titles (the title pass writes them): the hierarchy, every Customer ID, description and mark."""
    _assert_gold(_tree(label, mode, str(renderings)), f"{label}/{mode}", requirement_titles=False)


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("label", TEXT_FORMATS)
def test_every_text_format_builds_the_gold_tree(renderings, label: str, mode: str) -> None:
    _assert_gold(_tree(label, mode, str(renderings)), f"{label}/{mode}", requirement_titles=True)


needs_ocr = pytest.mark.skipif(not HAS_OCR, reason="OCR (tesseract) is not installed")


@needs_ocr
@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("label", SCANNED_FORMATS)
def test_a_scan_builds_the_gold_hierarchy(renderings, label: str, mode: str) -> None:
    """Every Epic and Feature of the gold, in its place, with its description, and nothing else: OCR misreads never cost the hierarchy."""
    tree = _tree(label, mode, str(renderings))
    assert ladder_violations(tree) == [], label
    got = {x for x in _tree_projection(tree, False) if x[1] != "Requirement"}
    want = {x for x in _gold_projection(False) if x[1] != "Requirement"}
    missing, extra = sorted(want - got), sorted(got - want)
    assert not missing and not extra, f"{label}/{mode}: {len(missing)} missing, {len(extra)} extra; first missing {missing[:2]}; first extra {extra[:2]}"


@needs_ocr
@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("label", SCANNED_FORMATS)
def test_a_scan_reads_its_requirements_into_their_places(renderings, label: str, mode: str) -> None:
    tree = _tree(label, mode, str(renderings))
    got = {x[0]: x for x in _tree_projection(tree, False) if x[1] == "Requirement"}
    want = {x[0]: x for x in _gold_projection(False) if x[1] == "Requirement"}
    assert len(got) == len(want), f"{label}/{mode}: {len(got)} requirements built of {len(want)}"
    read = [p for p in want if p in got and SequenceMatcher(None, got[p][3], want[p][3]).ratio() >= TEXT_READ]
    assert len(read) >= SCAN_REQUIREMENT_FLOOR[label], f"{label}/{mode}: {len(read)} of {len(want)}; not read: {sorted(set(want) - set(read))[:6]}"
