"""SmartArt read with its structure, for the knowledge base (PPTX and DOCX share it).

A SmartArt graphic stores its content in a data-model part: `dgm:pt` points (a `node` point holds authored text) and `dgm:cxn` links
(the default type, `parOf`, makes `destId` the child of `srcId` at position `srcOrd`). The document point (type `doc`) is the root, and its
`dgm:prSet/@loTypeId` names the layout (".../layout/process1", "cycle2", "hierarchy1", "orgChart1", "vList2", ...).

Written so a reader and the knowledge-base learner see the structure, and bidi-safe for Hebrew (no arrows between right-to-left runs):
a process or cycle is numbered steps (a cycle ends with "[back to 1]"), anything else an indented outline. Every paragraph of a node's text
is verbatim on its own line, so a sentence in a diagram can still be quoted. Without links or a known layout the text is plain, as before."""

from __future__ import annotations

import logging

from lxml import etree

logger = logging.getLogger(__name__)

_DGM_NS = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
_A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
_R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
# Layout-name fragments (the last part of loTypeId, case-insensitive) -> how the diagram reads.
_FAMILIES = (
    ("cycle", "cycle"),
    ("hierarchy", "hierarchy"),
    ("orgchart", "hierarchy"),
    ("process", "process"),
    ("chevron", "process"),
    ("arrow", "process"),
    ("funnel", "process"),
    ("timeline", "process"),
)
_ORDERED = ("process", "cycle")


def _family(lo_type_id: str | None) -> str | None:
    if not lo_type_id:
        return None
    name = lo_type_id.rsplit("/", 1)[-1].casefold()
    return next((family for fragment, family in _FAMILIES if fragment in name), "list")


def _paragraphs(point) -> list[str]:
    texts = []
    for paragraph in point.iter(f"{{{_A_NS}}}p"):
        text = "".join(
            " " if etree.QName(el).localname == "br" else (el.text or "")
            for el in paragraph.iter(f"{{{_A_NS}}}t", f"{{{_A_NS}}}br")
        ).strip()
        if text:
            texts.append(text)
    return texts


def _order(value: str | None) -> int:
    try:
        return int(value or 0)
    except ValueError:
        return 0


def diagram_lines(data_xml: bytes) -> list[str]:
    """The diagram's text as lines (see the module doc); [] for a part that cannot be read."""
    try:
        root = etree.fromstring(data_xml, etree.XMLParser(resolve_entities=False, no_network=True))
    except Exception:  # noqa: BLE001 -- a malformed diagram part must not abort the document
        logger.warning("could not read a SmartArt data part", exc_info=True)
        return []
    doc_id, lo_type_id = None, None
    texts: dict[str, list[str]] = {}
    storage: list[str] = []
    for point in root.iter(f"{{{_DGM_NS}}}pt"):
        kind = point.get("type", "node")
        model_id = point.get("modelId") or ""
        if kind == "doc":
            doc_id = model_id
            pr_set = point.find(f"{{{_DGM_NS}}}prSet")
            lo_type_id = pr_set.get("loTypeId") if pr_set is not None else None
        elif kind == "node":
            storage.append(model_id)
            texts[model_id] = _paragraphs(point)
    children: dict[str, list[tuple[int, str]]] = {}
    for link in root.iter(f"{{{_DGM_NS}}}cxn"):
        if link.get("type", "parOf") != "parOf":
            continue
        src, dst = link.get("srcId"), link.get("destId")
        if dst in texts and (src in texts or src == doc_id):
            children.setdefault(src, []).append((_order(link.get("srcOrd")), dst))
    family = _family(lo_type_id)
    if not children and family is None:
        return [t for node in storage for t in texts[node]]  # no structure known: plain, as before
    family = family or "list"
    seen: set[str] = set()
    lines = [f"[DIAGRAM: {family}]"]

    def walk(node: str, depth: int, number: int | None) -> None:
        seen.add(node)
        paragraphs = texts[node]
        if not paragraphs:  # a node with no text of its own: its children are still read
            pass
        elif number is not None:
            prefix = f"{number}. "
            lines.append(prefix + paragraphs[0])
            lines.extend(" " * len(prefix) + p for p in paragraphs[1:])
        else:
            indent = "  " * depth
            lines.append(f"{indent}- {paragraphs[0]}")
            lines.extend(f"{indent}  {p}" for p in paragraphs[1:])
        for _, child in sorted(children.get(node, [])):
            if child not in seen:
                walk(child, depth + 1, None)

    top = [n for _, n in sorted(children.get(doc_id, []))]
    linked_under = {c for kids in children.values() for _, c in kids}
    # A node no link reaches (a damaged or partial model) is still read, after the rest, in storage order.
    top += [n for n in storage if n not in linked_under and n not in top]
    for index, node in enumerate(top, start=1):
        if node not in seen:
            walk(node, 0, index if family in _ORDERED else None)
    if family == "cycle" and len(top) > 1:
        lines.append("[back to 1]")
    return lines


def smartart_data_rid(graphic_data) -> str | None:
    """The relationship id of a SmartArt graphic's data-model part, from its `a:graphicData` element; None when it is not SmartArt."""
    if graphic_data is None or not (graphic_data.get("uri") or "").endswith("/diagram"):
        return None
    rel_ids = next((child for child in graphic_data if etree.QName(child).localname == "relIds"), None)
    return None if rel_ids is None else rel_ids.get(f"{{{_R_NS}}}dm")


_P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
_NO_ARROW = ("", "none")


def _shape_text(shape) -> str:
    """A shape's text, its paragraphs joined by a space ("" for a shape with none)."""
    body = shape.find(f"{{{_P_NS}}}txBody")
    return " ".join(_paragraphs(body)) if body is not None else ""


def _has_arrow(line, end: str) -> bool:
    element = line.find(f"{{{_A_NS}}}{end}") if line is not None else None
    return element is not None and (element.get("type") or "") not in _NO_ARROW


def connector_lines(shape_tree) -> list[str]:
    """A slide's connectors that join two shapes with text, as lines: `[FROM] A [TO] B` for a connector with one arrowhead (the
    arrow points at B), `[BETWEEN] A [AND] B` for one with none or two. `shape_tree` is the slide's `p:spTree`; shapes inside groups
    count. Markers, not arrows, sit between the two texts, so Hebrew on both sides stays in its own order. A connector that is not
    attached at both ends (a free arrow) is not read here. [] when there is none."""
    texts: dict[str, str] = {}
    for shape in shape_tree.iter(f"{{{_P_NS}}}sp"):
        c_nv_pr = shape.find(f"{{{_P_NS}}}nvSpPr/{{{_P_NS}}}cNvPr")
        text = _shape_text(shape)
        if c_nv_pr is not None and text:
            texts[c_nv_pr.get("id") or ""] = text
    lines: list[str] = []
    for connector in shape_tree.iter(f"{{{_P_NS}}}cxnSp"):
        c_nv = connector.find(f"{{{_P_NS}}}nvCxnSpPr/{{{_P_NS}}}cNvCxnSpPr")
        start = c_nv.find(f"{{{_A_NS}}}stCxn") if c_nv is not None else None
        end = c_nv.find(f"{{{_A_NS}}}endCxn") if c_nv is not None else None
        if start is None or end is None:
            continue
        a, b = texts.get(start.get("id") or ""), texts.get(end.get("id") or "")
        if not a or not b:
            continue
        line = connector.find(f"{{{_P_NS}}}spPr/{{{_A_NS}}}ln")
        # DrawingML: headEnd decorates the line's start, tailEnd its end.
        at_start, at_end = _has_arrow(line, "headEnd"), _has_arrow(line, "tailEnd")
        if at_end and not at_start:
            lines.append(f"[FROM] {a} [TO] {b}")
        elif at_start and not at_end:
            lines.append(f"[FROM] {b} [TO] {a}")
        else:
            lines.append(f"[BETWEEN] {a} [AND] {b}")
    return ["[DIAGRAM: connections]", *lines] if lines else []


# A slide with this many shapes that carry no text (and are not placeholders or pictures) is drawn, not written.
_TEXT_FREE_SHAPES_FOR_A_DRAWING = 3


def needs_render(shape_tree) -> bool:
    """Whether a slide holds a diagram its text cannot carry, so it is rendered and described for the knowledge base: a connector
    not attached at both ends (a free arrow), an arrow or line shape without text, or several shapes without text. A slide whose
    connectors all join boxes with text is read by connector_lines instead."""
    for connector in shape_tree.iter(f"{{{_P_NS}}}cxnSp"):
        c_nv = connector.find(f"{{{_P_NS}}}nvCxnSpPr/{{{_P_NS}}}cNvCxnSpPr")
        if c_nv is None or c_nv.find(f"{{{_A_NS}}}stCxn") is None or c_nv.find(f"{{{_A_NS}}}endCxn") is None:
            return True
    text_free = 0
    for shape in shape_tree.iter(f"{{{_P_NS}}}sp"):
        if shape.find(f"{{{_P_NS}}}nvSpPr/{{{_P_NS}}}nvPr/{{{_P_NS}}}ph") is not None or _shape_text(shape):
            continue
        geometry = shape.find(f"{{{_P_NS}}}spPr/{{{_A_NS}}}prstGeom")
        preset = (geometry.get("prst") or "") if geometry is not None else ""
        if "arrow" in preset.casefold() or preset == "line":
            return True
        text_free += 1
    return text_free >= _TEXT_FREE_SHAPES_FOR_A_DRAWING
