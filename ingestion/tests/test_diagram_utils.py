"""SmartArt read with its structure (owner request 2026-12-15): a process keeps its order, a cycle closes, a hierarchy keeps who is under
whom. Written bidi-safe (numbered steps, indented outline; no arrows between Hebrew runs), every node's text verbatim on its own line."""

from __future__ import annotations

from app.loaders.diagram_utils import diagram_lines

DGM = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
DOC = "{00000000-0000-0000-0000-000000000000}"


def _data(nodes: dict[str, list[str]], links: list[tuple[str, str, int]], layout: str | None) -> bytes:
    """nodes: id -> paragraphs; links: (parent id or DOC, child id, order)."""
    lo = f' loTypeId="urn:microsoft.com/office/officeart/2005/8/layout/{layout}"' if layout else ""
    points = f'<dgm:pt modelId="{DOC}" type="doc"><dgm:prSet{lo}/><dgm:spPr/></dgm:pt>'
    for node_id, paragraphs in nodes.items():
        body = "".join(f"<a:p><a:r><a:t>{p}</a:t></a:r></a:p>" for p in paragraphs)
        points += f'<dgm:pt modelId="{node_id}"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/>{body}</dgm:t></dgm:pt>'
    # Presentation points and their links carry no authored content.
    points += '<dgm:pt modelId="{p1}" type="pres"><dgm:prSet/><dgm:spPr/></dgm:pt>'
    cxns = "".join(
        f'<dgm:cxn modelId="{{x{i}}}" srcId="{src}" destId="{dst}" srcOrd="{order}" destOrd="0"/>'
        for i, (src, dst, order) in enumerate(links)
    )
    cxns += '<dgm:cxn modelId="{xp}" type="presOf" srcId="n1" destId="{p1}" srcOrd="0" destOrd="0"/>'
    return (
        f'<dgm:dataModel xmlns:dgm="{DGM}" xmlns:a="{A}"><dgm:ptLst>{points}</dgm:ptLst><dgm:cxnLst>{cxns}</dgm:cxnLst></dgm:dataModel>'
    ).encode()


def test_a_process_is_numbered_steps_in_its_order_not_its_storage_order() -> None:
    nodes = {"n1": ["איסוף דרישות"], "n2": ["כתיבת דרישה"], "n3": ["קישור לבדיקה"]}
    links = [(DOC, "n3", 2), (DOC, "n1", 0), (DOC, "n2", 1)]
    assert diagram_lines(_data(nodes, links, "process1")) == [
        "[DIAGRAM: process]",
        "1. איסוף דרישות",
        "2. כתיבת דרישה",
        "3. קישור לבדיקה",
    ]


def test_a_cycle_closes_back_to_its_first_step() -> None:
    nodes = {"n1": ["Plan"], "n2": ["Do"], "n3": ["Check"]}
    links = [(DOC, "n1", 0), (DOC, "n2", 1), (DOC, "n3", 2)]
    assert diagram_lines(_data(nodes, links, "cycle2")) == [
        "[DIAGRAM: cycle]",
        "1. Plan",
        "2. Do",
        "3. Check",
        "[back to 1]",
    ]


def test_a_hierarchy_keeps_who_is_under_whom() -> None:
    nodes = {"n1": ["דרישת מערכת"], "n2": ["דרישת תוכנה"], "n3": ["דרישת חומרה"], "n4": ["מקרה בדיקה"]}
    links = [(DOC, "n1", 0), ("n1", "n2", 0), ("n1", "n3", 1), ("n2", "n4", 0)]
    assert diagram_lines(_data(nodes, links, "hierarchy1")) == [
        "[DIAGRAM: hierarchy]",
        "- דרישת מערכת",
        "  - דרישת תוכנה",
        "    - מקרה בדיקה",
        "  - דרישת חומרה",
    ]


def test_an_org_chart_is_a_hierarchy_and_other_layouts_are_lists() -> None:
    nodes = {"n1": ["A"], "n2": ["B"]}
    links = [(DOC, "n1", 0), ("n1", "n2", 0)]
    assert diagram_lines(_data(nodes, links, "orgChart1"))[0] == "[DIAGRAM: hierarchy]"
    assert diagram_lines(_data(nodes, links, "vList2")) == ["[DIAGRAM: list]", "- A", "  - B"]
    assert diagram_lines(_data(nodes, links, "chevron1"))[0] == "[DIAGRAM: process]"


def test_a_node_with_several_paragraphs_keeps_each_paragraph_whole() -> None:
    nodes = {"n1": ["Review", "בדיקת עמיתים"], "n2": ["Approve"]}
    links = [(DOC, "n1", 0), (DOC, "n2", 1)]
    assert diagram_lines(_data(nodes, links, "process1")) == [
        "[DIAGRAM: process]",
        "1. Review",
        "   בדיקת עמיתים",
        "2. Approve",
    ]


def test_without_links_or_a_known_layout_the_text_is_plain_as_before() -> None:
    nodes = {"n1": ["שלב ראשון: Collect"], "n2": ["Review", "בדיקת עמיתים"]}
    assert diagram_lines(_data(nodes, [], None)) == ["שלב ראשון: Collect", "Review", "בדיקת עמיתים"]


def test_a_node_no_link_reaches_is_still_read() -> None:
    nodes = {"n1": ["A"], "n2": ["B"], "n9": ["Orphan"]}
    links = [(DOC, "n1", 0), (DOC, "n2", 1)]
    assert diagram_lines(_data(nodes, links, "process1"))[-1] == "3. Orphan"


def test_a_malformed_part_reads_as_nothing() -> None:
    assert diagram_lines(b"<not xml") == []
    assert diagram_lines(b"<x/>") == []


def test_a_link_cycle_in_the_data_does_not_loop_forever() -> None:
    nodes = {"n1": ["A"], "n2": ["B"]}
    links = [(DOC, "n1", 0), ("n1", "n2", 0), ("n2", "n1", 0)]
    assert diagram_lines(_data(nodes, links, "hierarchy1")) == ["[DIAGRAM: hierarchy]", "- A", "  - B"]
