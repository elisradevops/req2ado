"""Overlapping places in a structure answer (owner finding 2026-12-14).

Seen live on qwen3.6:35b with the 225-paragraph synthetic spec, recorded by the engine's overlap log (units, ranges, kinds; no text):
  - part 1, first try: "unit 45: title 0 and title 2; unit 46: title 1 and title 3" -- the same two sections listed twice;
  - part 2, both tries: "unit 80: title 0 and requirement 0 (characters 0-79)" -- the first paragraph of the part, a requirement
    ("SYS-24-01 ... shall ..."), also given as a section title, under the section the previous part opened.
The second stopped the whole reading. Both have one certain owner and are resolved in code; an overlap whose owner is in doubt goes back to
the model once, with the conflict named, and stops the reading only if it is still there.
"""

from __future__ import annotations

import pytest

from app.structure import engine as E

HEADING_2 = "2 Subsystem Branch 2 Specifications"
HEADING_21 = "2.1 Module Group 2.1"
REQ_1 = "SYS-21-01 The subsystem module 2.1.1 shall sustain nominal throughput at 11 Hz."
REQ_2 = "SYS-21-02 The subsystem module 2.1.2 shall sustain nominal throughput at 12 Hz."


def _units() -> list[E.Unit]:
    return [
        E.Unit(0, "heading", HEADING_2, 1, 1),
        E.Unit(1, "heading", HEADING_21, 2, 1),
        E.Unit(2, "paragraph", REQ_1, None, 1),
        E.Unit(3, "paragraph", REQ_2, None, 1),
    ]


def _req(key: str, unit: int, text: str, parent: str | None) -> dict:
    return {"key": key, "unit": unit, "end_unit": unit, "start": text[:9], "end": text[-8:], "code": text.split()[0], "parent": parent}


def _section(key: str, unit: int, parent: str | None) -> dict:
    return {"key": key, "title_unit": unit, "title": None, "parent": parent}


def _answer(sections: list[dict], requirements: list[dict]) -> dict:
    return {"sections": sections, "requirements": requirements, "attachments": [], "left_out": []}


def _asks(*answers: dict):
    prompts: list[str] = []

    def ask(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        prompts.append(user)
        return answers[min(len(prompts), len(answers)) - 1], {"finishReason": "stop"}

    return ask, prompts


# The duplicate sections of part 1: the same two headings listed twice, a requirement under the second copy.
DUPLICATED = _answer(
    [_section("a", 0, None), _section("b", 1, "a"), _section("a2", 0, None), _section("b2", 1, "a")],
    [_req("r1", 2, REQ_1, "b2"), _req("r2", 3, REQ_2, "b")],
)

# Part 2's failure: a requirement's paragraph also given as a section (here under the section the heading opens).
REQUIREMENT_AS_SECTION = _answer(
    [_section("a", 0, None), _section("b", 1, "a"), _section("s", 2, "b")],
    [_req("r1", 2, REQ_1, "s"), _req("r2", 3, REQ_2, "s")],
)


def test_the_recorded_overlaps_are_found_and_described_without_text() -> None:
    ids = {u.id: u for u in _units()}
    assert E.validate(DUPLICATED, _units(), set(), set()) == ["overlapping_spans"]
    described = [o.describe() for o in E.overlaps(REQUIREMENT_AS_SECTION, ids)]
    assert described == [f"unit 2: title 2 (characters 0-{len(REQ_1)}) and requirement 0 (characters 0-{len(REQ_1)})"]
    assert "shall" not in " ".join(described)


def test_a_section_listed_twice_is_kept_once_and_nothing_under_it_is_lost() -> None:
    fixed, resolved = E.resolve_overlaps(DUPLICATED, {u.id: u for u in _units()})
    assert resolved == ["duplicate section on unit 0", "duplicate section on unit 1"]
    assert E.validate(fixed, _units(), set(), set()) == []
    assert [s["key"] for s in fixed["sections"]] == ["a", "b"]
    assert [(r["code"], r["parent"]) for r in fixed["requirements"]] == [("SYS-21-01", "b"), ("SYS-21-02", "b")]


def test_a_requirement_also_given_as_a_section_keeps_the_requirement_and_its_place() -> None:
    fixed, resolved = E.resolve_overlaps(REQUIREMENT_AS_SECTION, {u.id: u for u in _units()})
    assert resolved == ["section titled with requirement text on unit 2"]
    assert E.validate(fixed, _units(), set(), set()) == []
    assert [s["key"] for s in fixed["sections"]] == ["a", "b"]
    # Both requirements kept, codes and text unchanged; what the false section held moves to its parent, the heading 2.1.
    assert [(r["code"], r["unit"], r["parent"]) for r in fixed["requirements"]] == [("SYS-21-01", 2, "b"), ("SYS-21-02", 3, "b")]


def test_a_reading_with_the_recorded_overlaps_completes_in_one_call_per_part_with_every_requirement() -> None:
    for answer in (DUPLICATED, REQUIREMENT_AS_SECTION):
        ask, prompts = _asks(answer)
        structure = E.read_structure(_units(), ask)
        assert len(prompts) == 1
        assert [r.code for r in structure.requirements] == ["SYS-21-01", "SYS-21-02"]
        assert [structure.units[s.title_unit].text for s in structure.sections] == [HEADING_2, HEADING_21]


# Not certain: a heading given as both a section and a requirement (a heading can state an obligation; code cannot tell).
HEADING_AS_REQUIREMENT = _answer(
    [_section("a", 0, None), _section("b", 1, "a")],
    [{"key": "h", "unit": 1, "end_unit": 1, "start": "2.1 Modul", "end": "Group 2.1", "code": "2.1", "parent": "a"}, _req("r1", 2, REQ_1, "b"), _req("r2", 3, REQ_2, "b")],
)
CORRECTED = _answer([_section("a", 0, None), _section("b", 1, "a")], [_req("r1", 2, REQ_1, "b"), _req("r2", 3, REQ_2, "b")])


def test_an_overlap_whose_owner_is_in_doubt_is_asked_again_naming_the_conflict() -> None:
    assert E.resolve_overlaps(HEADING_AS_REQUIREMENT, {u.id: u for u in _units()}) == (HEADING_AS_REQUIREMENT, [])
    ask, prompts = _asks(HEADING_AS_REQUIREMENT, CORRECTED)
    structure = E.read_structure(_units(), ask)
    assert len(prompts) == 2
    assert f"unit 1: title 1 (characters 0-{len(HEADING_21)}) and requirement 0" in prompts[1]
    assert "never two of them" in prompts[1]
    assert [r.code for r in structure.requirements] == ["SYS-21-01", "SYS-21-02"]


def test_an_overlap_still_there_on_the_second_try_stops_the_reading_saying_so() -> None:
    ask, prompts = _asks(HEADING_AS_REQUIREMENT, HEADING_AS_REQUIREMENT)
    with pytest.raises(E.StructureReadFailed) as failed:
        E.read_structure(_units(), ask)
    assert len(prompts) == 2  # bounded: never a third try
    assert failed.value.problems == ["overlapping_spans"]


def test_a_resolution_that_would_break_a_placement_rule_is_not_used() -> None:
    # Two copies of a section with different parents: which parent is right is not certain, so nothing is merged.
    answer = _answer([_section("a", 0, None), _section("b", 1, "a"), _section("b2", 1, None)], [_req("r1", 2, REQ_1, "b"), _req("r2", 3, REQ_2, "b2")])
    assert E.resolve_overlaps(answer, {u.id: u for u in _units()}) == (answer, [])


def test_the_log_says_why_an_overlap_was_left_to_the_model_without_the_documents_text() -> None:
    """Run 4 (2026-12-14) refused two duplicate sections and a section titled with a requirement, and the log could not say which rule held
    them back. The detail names the items' keys and parents, the requirement's code presence and the unit's kind; never the text."""
    units = _units()
    ids = {u.id: u for u in units}
    answer = _answer(
        [_section("s2", 0, None), _section("s21", 1, "s2"), _section("s21b", 1, None), _section("t", 2, "s21")],
        [_req("r1", 2, REQ_1, "s21")],
    )
    details = [E.overlap_log_detail(o, answer, ids) for o in E.overlaps(answer, ids)]
    assert any("section key=s21 parent=s2" in d and "section key=s21b parent=None" in d and "unit kind=heading level=2" in d for d in details)
    assert any("code_in_text=True" in d and "requirement key=r1 parent=s21 code=set" in d and "unit kind=paragraph level=None" in d for d in details)
    assert not any(text in d for d in details for text in (HEADING_21, REQ_1, "SYS-21-01"))


# Run 6 (2026-12-14, qwen3.6:35b, the 225-paragraph spec), recorded by the overlap log detail: part 2 re-declared the two sections part 1
# left open, "w0.sec_1" (parent None) and "w0.sec_1_4" (parent "w0.sec_1"), as new sections with title units in part 2: the first on the
# part's first requirement ("SYS-14-05 ..."), the second on the heading "2 Subsystem Branch 2" that the part's own new section claims.
# A key from an earlier part already has its title there: re-declared, it can only be wrong, and is dropped in code.
B1, B14, B2, B21 = "1 Subsystem Branch 1 General Specifications", "1.4 Module Group 1.4", "2 Subsystem Branch 2 Specifications", "2.1 Module Group 2.1"
R144 = "SYS-14-04 The subsystem module 1.4.4 shall sustain nominal throughput at 14 Hz."
R145 = "SYS-14-05 The subsystem module 1.4.5 shall sustain nominal throughput at 15 Hz."
R211 = "SYS-21-01 The subsystem module 2.1.1 shall sustain nominal throughput at 21 Hz."


def _two_part_units() -> list[E.Unit]:
    return [
        E.Unit(0, "heading", B1, 1, 1),
        E.Unit(1, "heading", B14, 2, 1),
        E.Unit(2, "paragraph", R144, None, 1),
        E.Unit(3, "paragraph", R145, None, 1),
        E.Unit(4, "heading", B2, 1, 1),
        E.Unit(5, "heading", B21, 2, 1),
        E.Unit(6, "paragraph", R211, None, 1),
    ]


def _by_part(part_two: dict):
    """Answers part 1 truthfully, and part 2 (the prompt that lists the sections open from part 1) with `part_two`."""
    prompts: list[str] = []

    def ask(system: str, user: str, schema: dict) -> tuple[dict, dict]:
        prompts.append(user)
        if "Open sections from earlier parts" not in user:
            return _answer([_section("sec_1", 0, None), _section("sec_1_4", 1, "sec_1")], [_req("r144", 2, R144, "sec_1_4")]), {"finishReason": "stop"}
        return part_two, {"finishReason": "stop"}

    return ask, prompts


def _part_size(units: list[E.Unit]) -> int:
    """The smallest window size that puts units 0-2 in part 1 and 3-6 in part 2."""
    for size in range(50, 2000):
        parts = E.windows(units, size)
        if len(parts) == 2 and [u.id for u in parts[0]] == [0, 1, 2]:
            return size
    raise AssertionError("no window size splits after unit 2")


def test_sections_re_declared_from_an_earlier_part_are_dropped_and_the_reading_completes() -> None:
    units = _two_part_units()
    part_two = _answer(
        [_section("w0.sec_1", 3, None), _section("w0.sec_1_4", 4, "w0.sec_1"), _section("sec_2", 4, None), _section("sec_2_1", 5, "sec_2")],
        [_req("req_SYS-14-05", 3, R145, "w0.sec_1_4"), _req("req_SYS-21-01", 6, R211, "sec_2_1")],
    )
    ask, prompts = _by_part(part_two)
    structure = E.read_structure(units, ask, max_chars=_part_size(units))
    assert len(prompts) == 2  # resolved in code: no second ask for part 2
    titles = sorted(s.title_unit for s in structure.sections)
    assert titles == [0, 1, 4, 5]  # each heading titles one section, once
    by_unit = {r.unit: r for r in structure.requirements}
    assert by_unit[3].parent == by_unit[2].parent  # SYS-14-05 stays under "1.4", opened in part 1


def test_a_known_key_is_never_dropped_when_no_earlier_part_opened_it() -> None:
    """Only keys the earlier parts actually opened are re-declarations: a part's own section named like one is kept."""
    units = _two_part_units()[:3]
    answer = _answer([_section("w0.sec_1", 0, None), _section("sec_1_4", 1, "w0.sec_1")], [_req("r144", 2, R144, "sec_1_4")])
    kept, dropped = E.drop_redeclared_sections(answer, set())
    assert kept is answer and dropped == []


def test_an_open_section_re_declared_under_a_new_key_on_its_own_heading_is_dropped_and_its_children_kept() -> None:
    """Owner run 2026-12-14 (the 200-requirement spec, part 5, section_unit_outside_window on both tries): a part lists a section an
    earlier part left open under a key of its own, titled on that section's heading in the earlier part. The heading identifies it."""
    units = _two_part_units()
    part_two = _answer(
        [_section("sec_1_4_again", 1, "w0.sec_1"), _section("sec_2", 4, None), _section("sec_2_1", 5, "sec_2")],
        [_req("req_SYS-14-05", 3, R145, "sec_1_4_again"), _req("req_SYS-21-01", 6, R211, "sec_2_1")],
    )
    ask, prompts = _by_part(part_two)
    structure = E.read_structure(units, ask, max_chars=_part_size(units))
    assert len(prompts) == 2  # no second ask: the copy is dropped in code
    assert sorted(s.title_unit for s in structure.sections) == [0, 1, 4, 5]
    by_unit = {r.unit: r for r in structure.requirements}
    assert by_unit[3].parent == by_unit[2].parent  # SYS-14-05 stays under "1.4", the section part 1 opened


def test_a_title_unit_outside_the_part_that_is_no_open_heading_still_fails_validation() -> None:
    """Only an open section's own heading identifies a copy: any other unit outside the part is the validator's, as before."""
    answer = _answer([_section("x", 0, None)], [])
    kept, dropped = E.drop_redeclared_sections(answer, {"w0.sec_1_4"}, {1: "w0.sec_1_4"})
    assert kept is answer and dropped == []
    units = _two_part_units()
    assert "section_unit_outside_window" in E.validate(kept, units[3:], {"w0.sec_1_4"}, set())


def test_an_open_key_written_without_its_part_prefix_is_that_open_section() -> None:
    """Owner real-model run 2026-12-14 (the customer spec, part 2 retry): the answer listed "sec_4" for the open "w0.sec_4", titled on
    the part's first heading, which the part's new section "sec_4.6" also titled. The prefix is the engine's own namespace, so the bare
    key is the open section: the copy goes and what names it as parent names the open key."""
    answer = _answer([_section("sec_4", 0, None), _section("sec_4.6", 0, "sec_4")], [_req("r", 3, R145, "sec_4.6")])
    kept, dropped = E.drop_redeclared_sections(answer, {"w0.sec_4", "w0.sec_4.5"})
    assert dropped == ["sec_4"]
    assert [(s["key"], s["parent"]) for s in kept["sections"]] == [("sec_4.6", "w0.sec_4")]


def test_a_bare_key_two_open_sections_share_is_left_for_the_validator() -> None:
    answer = _answer([_section("sec_4", 0, None)], [])
    kept, dropped = E.drop_redeclared_sections(answer, {"w0.sec_4", "w1.sec_4"})
    assert kept is answer and dropped == []


def test_a_closed_section_s_heading_is_not_used_as_identity() -> None:
    """A heading of a section no longer open is not given: the map holds open sections only, so nothing is remapped to it."""
    answer = _answer([_section("again", 0, None)], [_req("r", 3, R145, "again")])
    kept, dropped = E.drop_redeclared_sections(answer, {"w0.sec_1_4"}, {1: "w0.sec_1_4", 0: "w0.sec_closed"})
    assert kept is answer and dropped == []


def test_a_heading_titled_by_a_section_and_also_left_out_is_the_section_s() -> None:
    """Owner run 2026-12-14 (the 240-requirement fixture, part 10 on both tries): a section titled on a heading whose unit the answer also
    left out. The heading is the section's; only that unit leaves the left-out range."""
    units = _two_part_units()
    ids = {u.id: u for u in units}
    answer = _answer([_section("s1", 0, None), _section("s14", 1, "s1")], [_req("r144", 2, R144, "s14"), _req("r145", 3, R145, "s14")])
    answer["left_out"] = [{"from_unit": 1, "to_unit": 1}]
    fixed, resolved = E.resolve_overlaps(answer, ids)
    assert resolved == ["heading titled by a section and left out on unit 1"]
    assert fixed["left_out"] == [] and fixed["sections"] == answer["sections"]
    assert E.validate(fixed, units[:4], set(), set()) == []


def test_a_left_out_range_keeps_its_other_units_when_a_titled_heading_leaves_it() -> None:
    units = [E.Unit(0, "paragraph", "Intro text.", None, 1), E.Unit(1, "heading", B1, 1, 1), E.Unit(2, "paragraph", "More intro.", None, 1)]
    ids = {u.id: u for u in units}
    answer = _answer([_section("s1", 1, None)], [])
    answer["left_out"] = [{"from_unit": 0, "to_unit": 2}]
    fixed, _ = E.resolve_overlaps(answer, ids)
    assert fixed["left_out"] == [{"from_unit": 0, "to_unit": 0}, {"from_unit": 2, "to_unit": 2}]


def test_a_paragraph_titled_by_a_section_and_left_out_is_still_the_model_s_to_answer() -> None:
    """Not a heading: whose it is is not certain, so it stays for the second try."""
    units = [E.Unit(0, "paragraph", R144, None, 1)]
    answer = _answer([_section("s", 0, None)], [])
    answer["left_out"] = [{"from_unit": 0, "to_unit": 0}]
    fixed, resolved = E.resolve_overlaps(answer, {0: units[0]})
    assert fixed is answer and resolved == []


# Owner run 2026-12-14 (the 200-requirement spec on qwen3.6:35b, captured): part 2 titled the heading "2.3 Module Group 2.3" as "w0.sec_1_4",
# the section part 1 left open, and put the requirement after it under that key. The heading is the part's own and nothing else titles it.
H21, H22 = "2.1 Module Group 2.1", "2.2 Module Group 2.2"
R212 = "SYS-21-02 The subsystem module 2.1.2 shall sustain nominal throughput at 22 Hz."
R221 = "SYS-22-01 The subsystem module 2.2.1 shall sustain nominal throughput at 21 Hz."


def test_a_heading_of_this_part_given_an_open_key_is_kept_as_a_new_section_with_what_follows_it() -> None:
    ids = {
        3: E.Unit(3, "paragraph", R145, None, 1),
        4: E.Unit(4, "heading", "1.5 Module Group 1.5", 2, 1),
        5: E.Unit(5, "paragraph", R211, None, 1),
    }
    answer = _answer([_section("w0.sec_1_4", 4, "w0.sec_1")], [_req("a", 3, R145, "w0.sec_1_4"), _req("b", 5, R211, "w0.sec_1_4")])
    kept, units = E.keep_headings_given_open_keys(answer, {"w0.sec_1", "w0.sec_1_4"}, ids)
    assert units == [4]
    new_key = kept["sections"][0]["key"]
    assert new_key != "w0.sec_1_4" and kept["sections"][0]["parent"] == "w0.sec_1"
    by_key = {r["key"]: r["parent"] for r in kept["requirements"]}
    assert by_key == {"a": "w0.sec_1_4", "b": new_key}  # before the heading: the open section; after it: the heading's own
    dropped_answer, dropped = E.drop_redeclared_sections(kept, {"w0.sec_1", "w0.sec_1_4"})
    assert dropped == [] and dropped_answer is kept


def test_an_open_key_on_a_heading_another_section_titles_or_on_a_paragraph_is_still_a_copy() -> None:
    ids = {3: E.Unit(3, "paragraph", R145, None, 1), 4: E.Unit(4, "heading", B2, 1, 1)}
    on_paragraph = _answer([_section("w0.sec_1_4", 3, "w0.sec_1")], [])
    assert E.keep_headings_given_open_keys(on_paragraph, {"w0.sec_1_4"}, ids) == (on_paragraph, [])
    claimed = _answer([_section("w0.sec_1", 4, None), _section("sec_2", 4, None)], [])
    assert E.keep_headings_given_open_keys(claimed, {"w0.sec_1"}, ids) == (claimed, [])


def test_a_numbered_section_read_too_high_goes_under_its_numbered_parent() -> None:
    """ "3.1" read at the top level after "3", and "3.2" under "3.1": both end under "3". """
    units = [
        E.Unit(0, "heading", "3 Subsystem Branch 3 Specifications", 1, 1),
        E.Unit(1, "heading", "3.1 Module Group 3.1", 2, 1),
        E.Unit(2, "heading", "3.2 Module Group 3.2", 2, 1),
        E.Unit(3, "heading", "4 Subsystem Branch 4", 1, 1),
    ]
    by_id = {u.id: u for u in units}
    sections = [_section("s3", 0, None), _section("s31", 1, None), _section("s32", 2, "s31"), _section("s4", 3, None)]
    E._numbered_section_parents(sections, by_id, set())
    assert {s["key"]: s["parent"] for s in sections} == {"s3": None, "s31": "s3", "s32": "s3", "s4": None}


def test_an_unnumbered_parent_and_a_stated_section_are_left_as_read() -> None:
    units = [E.Unit(0, "heading", "3 Branch", 1, 1), E.Unit(1, "heading", "Overview", 2, 1), E.Unit(2, "heading", "3.1 Group", 2, 1)]
    by_id = {u.id: u for u in units}
    sections = [_section("s3", 0, None), _section("ov", 1, "s3"), _section("s31", 2, "ov")]
    E._numbered_section_parents(sections, by_id, set())
    assert sections[2]["parent"] == "ov"
    stated = [_section("s3", 0, None), _section("s31", 2, None)]
    E._numbered_section_parents(stated, by_id, {"s31"})
    assert stated[1]["parent"] is None


def _levelled_doc() -> dict[int, E.Unit]:
    texts = [
        ("heading", "4 Subsystem Branch 4", 1), ("heading", "4.1 Module Group 4.1", 2), ("paragraph", R144, None),
        ("heading", "4.2 Module Group 4.2", 2), ("paragraph", R145, None), ("heading", "4.3 Module Group 4.3", 2), ("paragraph", R211, None),
    ]
    return {i: E.Unit(i, kind, text, level, 1) for i, (kind, text, level) in enumerate(texts)}


def test_a_levelled_heading_no_section_titles_and_nothing_claims_is_restored_and_takes_its_requirements() -> None:
    """Owner run 2026-12-14 (captured): "4.2" claimed by nothing, its requirement put under the section titled on "4.3", after it."""
    by_id = _levelled_doc()
    merged = {
        "sections": [_section("s4", 0, None), _section("s41", 1, "s4"), _section("s43", 5, "s4")],
        "requirements": [_req("a", 2, R144, "s41"), _req("b", 4, R145, "s43"), _req("c", 6, R211, "s43")],
        "attachments": [], "left_out": [],
    }
    assert E._restore_document_headings(merged, by_id) == [3]
    restored = next(s for s in merged["sections"] if s["title_unit"] == 3)
    assert restored["parent"] == "s4"
    assert E._requirements_in_open_sections(merged, by_id) == 1
    assert {r["key"]: r["parent"] for r in merged["requirements"]} == {"a": "s41", "b": restored["key"], "c": "s43"}


def test_a_heading_left_out_explicitly_is_restored_and_leaves_the_left_out_list() -> None:
    by_id = _levelled_doc()
    merged = {
        "sections": [_section("s4", 0, None), _section("s41", 1, "s4"), _section("s43", 5, "s4")],
        "requirements": [_req("a", 2, R144, "s41"), _req("b", 4, R145, "s41"), _req("c", 6, R211, "s43")],
        "attachments": [], "left_out": [{"from_unit": 3, "to_unit": 3}],
    }
    assert E._restore_document_headings(merged, by_id) == [3]
    assert merged["left_out"] == []
    E._requirements_in_open_sections(merged, by_id)
    assert merged["requirements"][1]["parent"] == "doc_heading_3"


def test_a_requirement_under_an_enclosing_section_goes_into_the_section_open_at_its_place() -> None:
    """Owner run 2026-12-14 (final code): after a part break, 1.3.6 to 1.3.10 were put under chapter 1 while "1.3" was open there."""
    by_id = _levelled_doc()
    merged = {
        "sections": [_section("s4", 0, None), _section("s41", 1, "s4"), _section("s42", 3, "s4"), _section("s43", 5, "s4")],
        "requirements": [_req("a", 2, R144, "s4"), _req("b", 4, R145, "s42"), _req("c", 6, R211, "s43")],
        "attachments": [], "left_out": [],
    }
    assert E._requirements_in_open_sections(merged, by_id) == 1
    assert merged["requirements"][0]["parent"] == "s41"
    intro = {0: by_id[0], 1: E.Unit(1, "paragraph", R144, None, 1), 2: E.Unit(2, "heading", "4.1 Module Group 4.1", 2, 1)}
    before_first = {"sections": [_section("s4", 0, None), _section("s41", 2, "s4")], "requirements": [_req("i", 1, R144, "s4")], "attachments": [], "left_out": []}
    assert E._requirements_in_open_sections(before_first, intro) == 0  # before "4.1" starts, a requirement of chapter 4 stays in it


def test_documents_without_heading_levels_are_left_as_read() -> None:
    by_id = _levelled_doc()
    merged = {
        "sections": [_section("s4", 0, None), _section("s41", 1, "s4"), _section("s42", 3, "s4"), _section("s43", 5, "s4")],
        "requirements": [_req("a", 2, R144, "s41"), _req("b", 4, R145, "s42"), _req("c", 6, R211, "s43")],
        "attachments": [], "left_out": [],
    }
    flat = {i: E.Unit(u.id, "paragraph", u.text, None, 1) for i, u in by_id.items()}  # no heading levels: nothing is certain
    merged["requirements"][1]["parent"] = "s43"
    assert E._requirements_in_open_sections(merged, flat) == 0 and E._restore_document_headings(merged, flat) == []


def test_a_requirement_left_with_no_section_goes_into_the_one_open_at_its_place_and_a_title_late_by_one_unit_moves_onto_its_heading() -> None:
    """Owner run 2026-12-14 (the 240-requirement fixture, final code, captured): chapter 7 listed again on a requirement and dropped in code
    left its requirements with no section; chapter 10 was titled on the paragraph after its heading."""
    units = {
        0: E.Unit(0, "heading", "7 Subsystem 7", 1, 1), 1: E.Unit(1, "paragraph", R144, None, 1),
        2: E.Unit(2, "heading", "10 Subsystem 10", 1, 1), 3: E.Unit(3, "paragraph", "This chapter specifies subsystem 10.", None, 1),
        4: E.Unit(4, "paragraph", R145, None, 1),
    }
    merged = {
        "sections": [_section("s7", 0, None), _section("s10", 3, None)],
        "requirements": [_req("a", 1, R144, None), _req("b", 4, R145, "s10")],
        "attachments": [], "left_out": [{"from_unit": 2, "to_unit": 2}],
    }
    assert E._titles_onto_their_headings(merged, units) == [2]
    assert merged["sections"][1]["title_unit"] == 2 and {"from_unit": 3, "to_unit": 3} in merged["left_out"]
    assert {"from_unit": 2, "to_unit": 2} not in merged["left_out"]
    assert E._requirements_in_open_sections(merged, units) == 1
    assert merged["requirements"][0]["parent"] == "s7"


def test_a_title_on_a_paragraph_not_right_after_a_free_heading_and_a_requirement_before_any_heading_stay_as_read() -> None:
    units = {0: E.Unit(0, "paragraph", R144, None, 1), 1: E.Unit(1, "heading", "7 Subsystem 7", 1, 1), 2: E.Unit(2, "paragraph", "Intro.", None, 1)}
    merged = {"sections": [_section("s7", 1, None), _section("p", 2, "s7")], "requirements": [_req("a", 0, R144, None)], "attachments": [], "left_out": []}
    assert E._titles_onto_their_headings(merged, units) == []  # the heading before it is titled already
    assert E._requirements_in_open_sections(merged, units) == 0 or merged["requirements"][0]["parent"] is None


# Owner run 2026-12-23 (qwen3.6:35b-mlx, a 13-page spec, part 1 on both tries): "unit 15: left_out 4 and requirement 1 (characters 11-129)"
# on a table row. The model read the row's statement as a requirement and also left the whole row out. Owner decision 2026-12-23: the
# requirement keeps the text (no skips; nothing is invented, the text is the document's), and only that row leaves the left-out range.
ROW_HEADING = "4.1 General"
ROW = "REQ-4.1-01 | The set shall report its built-in test result to the operator within 2 seconds of power-on. | Test"
ROW_START = ROW.index("The set")
ROW_REQ = {"key": "r1", "unit": 1, "end_unit": 1, "start": ROW[ROW_START : ROW_START + 9], "end": "power-on.", "code": "REQ-4.1-01", "parent": "s"}


def _row_units(kind: str = "table_row") -> list[E.Unit]:
    return [E.Unit(0, "heading", ROW_HEADING, 2, 1), E.Unit(1, kind, ROW, None, 1), E.Unit(2, "table_row", "Note | Informative only | -", None, 1)]


def test_a_table_row_a_requirement_claims_and_also_left_out_is_the_requirement_s() -> None:
    units = _row_units()
    answer = _answer([_section("s", 0, None)], [dict(ROW_REQ)])
    answer["left_out"] = [{"from_unit": 1, "to_unit": 1}]
    assert E.overlaps(answer, {u.id: u for u in units})  # the recorded shape: left_out and a requirement on one row
    fixed, resolved = E.resolve_overlaps(answer, {u.id: u for u in units})
    assert resolved == ["table row claimed by a requirement and left out on unit 1"]
    assert fixed["left_out"] == [] and fixed["requirements"] == answer["requirements"] and fixed["sections"] == answer["sections"]
    assert E.validate(fixed, units, set(), set()) == []


def test_a_left_out_range_keeps_its_other_rows_when_a_claimed_row_leaves_it() -> None:
    units = _row_units()
    answer = _answer([_section("s", 0, None)], [dict(ROW_REQ)])
    answer["left_out"] = [{"from_unit": 1, "to_unit": 2}]
    fixed, _ = E.resolve_overlaps(answer, {u.id: u for u in units})
    assert fixed["left_out"] == [{"from_unit": 2, "to_unit": 2}]


def test_a_paragraph_a_requirement_claims_and_also_left_out_is_still_the_model_s_to_answer() -> None:
    """Only a table row: elsewhere whose text it is stays for the second try."""
    units = _row_units(kind="paragraph")
    answer = _answer([_section("s", 0, None)], [dict(ROW_REQ)])
    answer["left_out"] = [{"from_unit": 1, "to_unit": 1}]
    fixed, resolved = E.resolve_overlaps(answer, {u.id: u for u in units})
    assert fixed is answer and resolved == []


def test_a_reading_with_the_recorded_table_row_overlap_completes_in_one_call_with_the_requirement() -> None:
    answer = _answer([_section("s", 0, None)], [dict(ROW_REQ)])
    answer["left_out"] = [{"from_unit": 1, "to_unit": 2}]
    ask, prompts = _asks(answer)
    structure = E.read_structure(_row_units(), ask)
    assert len(prompts) == 1
    assert [r.code for r in structure.requirements] == ["REQ-4.1-01"]


def test_contents_lines_given_as_sections_and_left_out_stay_left_out() -> None:
    units = [E.Unit(0, "paragraph", "1 Scope ..... 3", None, 1), E.Unit(1, "paragraph", "1.1 Purpose ..... 3", None, 1),
             E.Unit(2, "paragraph", "Intro text.", None, 1)]
    answer = {"sections": [{"key": "a", "title_unit": 0, "title": "1 Scope", "parent": None},
                           {"key": "b", "title_unit": 1, "title": None, "parent": "a"}],
              "requirements": [], "attachments": [], "left_out": [{"from_unit": 0, "to_unit": 1}]}
    ids = {u.id: u for u in units}

    fixed, resolved = E.resolve_overlaps(answer, ids)

    assert fixed["sections"] == [] and fixed["left_out"] == answer["left_out"] and len(resolved) == 2
    assert E.validate(fixed, units, set(), set()) == []
