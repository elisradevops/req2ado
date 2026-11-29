"""The TV twin as spreadsheets (wave 2: XLSX, XLS, CSV), from the same target tree as the documents (tv_gold_tree.json), so every format must
build one tree. Two shapes a customer sends:

- **An Azure DevOps export** (a tree query's columns: ID, Work Item Type, Title 1..6, Customer ID, Description, Tags, Requirement Type), in
  tree order. It states every item's type, place and title, and some requirements state their tags and Requirement Type; the rest leave
  them blank. Owner decision 16: a stated file keeps its titles and types; only cleanup applies. Decision 7: its tags are kept and written.
  Decision 8: a stated Requirement Type wins; the model only fills blanks.
- **A plain sheet** a person keeps by hand: the sections as columns (outermost first), the requirement's code, its text, and its trace. It
  states no type: the study reads its shape (sheet_study.py).

`EXPORT_TAGS` and `EXPORT_TYPES` are what the export states; the gold tree plus these is the export's target. Builds CSV and XLSX directly;
XLS needs xlwt, which is not a project dependency, so `tv_twin_export.xls` is built once and committed:

    uv run --with xlwt python tests/fixtures/tv_twin/build_tv_twin_sheets.py --xls
"""

from __future__ import annotations

import csv
import json
import sys
from pathlib import Path

HERE = Path(__file__).parent
GOLD = json.loads((HERE / "tv_gold_tree.json").read_text(encoding="utf-8"))["nodes"]
BY_ID = {n["id"]: n for n in GOLD}
MAX_LEVELS = 6
EXPORT_COLUMNS = ["ID", "Work Item Type", *(f"Title {i}" for i in range(1, MAX_LEVELS + 1)), "Customer ID", "Description", "Tags", "Requirement Type"]

# What the export states for some requirements (by Customer ID prefix); the others leave Tags and Requirement Type blank.
EXPORT_TAGS = {"saf": ["Safety", "Certification"], "env": ["Environment"], "btn": ["Remote"], "irc": ["Remote", "Infrared"]}
EXPORT_TYPES = {"saf": "Safety", "inp": "Interface", "tun": "Functional", "pwr": "Operational"}


def _depth(node: dict) -> int:
    depth = 0
    while node["parent"]:
        node = BY_ID[node["parent"]]
        depth += 1
    return depth


def tree_order() -> list[dict]:
    """The gold items depth first, each before its children, siblings in file order: the order a tree query exports."""
    children: dict[str | None, list[dict]] = {}
    for node in GOLD:
        children.setdefault(node["parent"], []).append(node)
    ordered: list[dict] = []

    def walk(parent: str | None) -> None:
        for node in children.get(parent, []):
            ordered.append(node)
            walk(node["id"])

    walk(None)
    return ordered


def stated_tags(node: dict) -> list[str]:
    prefix = (node["customer_id"] or "").split("_")[0]
    return EXPORT_TAGS.get(prefix, []) if node["type"] == "Requirement" else []


def stated_type(node: dict) -> str | None:
    prefix = (node["customer_id"] or "").split("_")[0]
    return EXPORT_TYPES.get(prefix) if node["type"] == "Requirement" else None


def export_rows() -> list[list[str]]:
    rows = [EXPORT_COLUMNS]
    for node in tree_order():
        titles = [""] * MAX_LEVELS
        titles[_depth(node)] = node["title"]
        rows.append(
            ["", node["type"], *titles, node["customer_id"] or "", node["description"], "; ".join(stated_tags(node)), stated_type(node) or ""]
        )
    return rows


PLAIN_COLUMNS = ["Product", "Area", "Section", "Subsection", "Req ID", "Requirement", "Satisfies"]


def plain_rows() -> list[list[str]]:
    """One row per requirement: every Epic and Feature above it as section columns, outermost first, the product included, so the sheet
    states the whole tree (the owner's rule: the file's own tree is the output hierarchy, exactly); then its code, statement and trace."""
    rows = [PLAIN_COLUMNS]
    for node in tree_order():
        if node["type"] != "Requirement":
            continue
        path = []
        parent = BY_ID.get(node["parent"]) if node["parent"] else None
        while parent is not None:
            if parent["type"] != "Requirement":
                path.append(parent["title"])
            parent = BY_ID.get(parent["parent"]) if parent["parent"] else None
        sections = list(reversed(path))  # outermost first, the product included
        assert len(sections) <= 4, sections
        sections = (sections + [""] * 4)[:4]
        statement, _, trace = node["description"].partition("\n\n")
        trace = trace.removeprefix("Satisfies:\n").replace("\n", ", ")
        rows.append([*sections, node["customer_id"] or "", statement, trace])
    return rows


def write_csv(rows: list[list[str]], path: Path) -> Path:
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        csv.writer(handle).writerows(rows)
    return path


def write_xlsx(rows: list[list[str]], path: Path, sheet: str) -> Path:
    import openpyxl

    book = openpyxl.Workbook()
    ws = book.active
    ws.title = sheet
    for row in rows:
        ws.append(row)
    book.save(path)
    return path


def write_xls(rows: list[list[str]], path: Path, sheet: str) -> Path:
    import xlwt  # only to build the committed .xls (see the module docstring)

    book = xlwt.Workbook(encoding="utf-8")
    ws = book.add_sheet(sheet)
    for r, row in enumerate(rows):
        for c, value in enumerate(row):
            ws.write(r, c, value)
    book.save(str(path))
    return path


def build_tv_twin_sheets(out_dir: Path) -> dict[str, Path]:
    """Every sheet rendering of the twin that needs no extra package, by label."""
    out_dir = Path(out_dir)
    return {
        "export.csv": write_csv(export_rows(), out_dir / "tv_twin_export.csv"),
        "export.xlsx": write_xlsx(export_rows(), out_dir / "tv_twin_export.xlsx", "Requirements"),
        "plain.csv": write_csv(plain_rows(), out_dir / "tv_twin_plain.csv"),
        "plain.xlsx": write_xlsx(plain_rows(), out_dir / "tv_twin_plain.xlsx", "Requirements"),
    }


if __name__ == "__main__":
    if "--xls" in sys.argv:
        print(write_xls(export_rows(), HERE / "tv_twin_export.xls", "Requirements"))
    else:
        for label, path in build_tv_twin_sheets(HERE).items():
            print(label, path)
