#!/usr/bin/env python3
"""Customer-shaped synthetic fixture (owner acceptance, 2026-12-14). Synthetic data only.

Mechanical_Requirements.docx: three introductory chapters (no requirements: left out), then chapter 4 "Mechanical Requirements" with
eleven Heading 2 sections, each with a table: Requirement ID | Requirement | Status/Owner | Requirement Type | Discipline. Statements are
technical and some span two lines; identifiers carry punctuation and leading zeros.

Writes Mechanical_Requirements.truth.json beside it: the expected Epics, Features and requirements (ID -> statement), with the optional
fields, defined here from the specification (not from any product output). Expected tree under the chosen parent:
  existing subsystem Epic -> "Mechanical Requirements" Epic -> 11 Features -> the rows of each section's table.
"""
import json
import sys
from pathlib import Path

from docx import Document

out = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
out.mkdir(parents=True, exist_ok=True)

SECTIONS = [
    ("Enclosure", [
        ("MEC-001", "The enclosure shall be sealed to IP65 when all connectors are mated.", "Approved / R. Cohen", "Functional", "Mechanical"),
        ("MEC-002", "The enclosure shall weigh no more than 3.5 kg\nincluding the mounting brackets.", "Draft / R. Cohen", "", ""),
    ]),
    ("Mounting", [
        ("MEC-4.2/001", "The unit shall mount on a standard 19-inch rack using four M6 fasteners.", "Approved", "Interface", "Mechanical"),
        ("MEC-4.2/002", "The mounting points shall withstand a static load of 200 N each.", "Draft", "", ""),
    ]),
    ("Shock and Vibration", [
        ("MEC-0007", "The unit shall survive 15 g half-sine shock of 11 ms duration on each axis.", "Approved", "Quality of Service", ""),
        ("MEC-0008", "The unit shall operate during random vibration of 0.04 g2/Hz\nfrom 20 Hz to 2000 Hz.", "TBD / QA", "", "Mechanical"),
    ]),
    ("Thermal Interface", [
        ("MEC-010", "The cold plate shall keep the board interface below 70 °C at 55 °C ambient.", "Approved", "Functional", "Mechanical"),
        ("MEC-011", "The thermal pad shall have a conductivity of at least 3 W/m·K.", "Draft", "", ""),
    ]),
    ("Cooling", [
        ("MEC-020", "The fan tray shall be replaceable without tools within 5 minutes.", "Approved", "Operational", ""),
        ("MEC-021", "Airflow shall be front to back at no less than 40 CFM.", "Draft", "", ""),
    ]),
    ("Materials and Finish", [
        ("MEC-030", "External surfaces shall be anodised aluminium 6061-T6, colour RAL 7035.", "Approved", "", "Mechanical"),
    ]),
    ("Connectors", [
        ("MEC-040", "All external connectors shall be MIL-DTL-38999 Series III.", "Approved", "Interface", ""),
        ("MEC-041", "Connector keying shall prevent cross-mating of power and signal lines.", "Draft / S. Mor", "Safety", ""),
    ]),
    ("Handling and Lifting", [
        ("MEC-050", "The unit shall have two lifting handles rated for four times its mass.", "Approved", "Safety", "Mechanical"),
    ]),
    ("Marking and Labelling", [
        ("MEC-060", "The unit shall carry a nameplate with part number, serial number and revision.", "Approved", "", ""),
        ("MEC-061", "Labels shall remain legible after 500 hours of salt fog exposure.", "Draft", "", ""),
    ]),
    ("Maintainability", [
        ("MEC-070", "Each line-replaceable unit shall be removable in under 15 minutes\nby one technician.", "Approved", "Operational", ""),
    ]),
    ("Environmental Sealing", [
        ("MEC-080", "Gaskets shall keep the IP65 rating after 50 open-close cycles.", "Approved", "Quality of Service", "Mechanical"),
        ("MEC-081", "Breather valves shall equalise pressure within 60 s of a 10 kPa step.", "Draft", "", ""),
    ]),
]
assert len(SECTIONS) == 11

doc = Document()
doc.add_heading("Radar Subsystem Mechanical Requirements Specification", 0)
doc.add_heading("1 Scope", level=1)
doc.add_paragraph("This document specifies the mechanical requirements of the radar subsystem. It applies to all production units.")
doc.add_heading("2 Applicable Documents", level=1)
doc.add_paragraph("MIL-STD-810H Environmental Engineering Considerations and Laboratory Tests.")
doc.add_paragraph("MIL-DTL-38999 Connectors, Electrical, Circular, Miniature, High Density.")
doc.add_heading("3 Definitions", level=1)
doc.add_paragraph("LRU: line-replaceable unit. CFM: cubic feet per minute. TBD: to be determined.")
doc.add_heading("4 Mechanical Requirements", level=1)
doc.add_paragraph("This chapter states the mechanical requirements. Each section lists its requirements in a table.")
for n, (title, rows) in enumerate(SECTIONS, 1):
    doc.add_heading(f"4.{n} {title}", level=2)
    table = doc.add_table(rows=1 + len(rows), cols=5)
    for c, head in enumerate(["Requirement ID", "Requirement", "Status/Owner", "Requirement Type", "Discipline"]):
        table.rows[0].cells[c].text = head
    for r, row in enumerate(rows, 1):
        for c, value in enumerate(row):
            table.rows[r].cells[c].text = value
doc.save(out / "Mechanical_Requirements.docx")

truth = {
    "epics": ["Mechanical Requirements"],
    "features": [title for title, _ in SECTIONS],
    "requirements": {rid: " ".join(stmt.split()) for _, rows in SECTIONS for rid, stmt, *_ in rows},
    "featureOf": {rid: title for title, rows in SECTIONS for rid, *_ in rows},
    "requirementType": {rid: rtype for _, rows in SECTIONS for rid, _, _, rtype, _ in rows if rtype},
    "discipline": {rid: disc for _, rows in SECTIONS for rid, _, _, _, disc in rows if disc},
    "statusOwner": {rid: so for _, rows in SECTIONS for rid, _, so, _, _ in rows},
    "excludedChapters": ["Scope", "Applicable Documents", "Definitions"],
}
(out / "Mechanical_Requirements.truth.json").write_text(json.dumps(truth, indent=2, ensure_ascii=False))
print(f"Mechanical_Requirements.docx: 1 Epic, {len(SECTIONS)} Features, {len(truth['requirements'])} requirements")
