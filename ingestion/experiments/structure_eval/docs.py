"""The Stage 1 synthetic documents and their expected structure, written from one content model per document, before and
independently of any candidate. Truth is the source hierarchy only (no Azure DevOps mapping):

    ("S", title, children)                      a section (title as printed, without its number)
    ("R", code_or_None, text, children)        a requirement: its identifier (None when the text gives none), its verbatim text
                                                without the identifier, and requirements nested under it

Sections holding no requirement anywhere below them are not part of the scored truth (context, front or back matter): a candidate
is neither required to keep nor penalised for keeping them. Run `python -m experiments.structure_eval.docs <out_dir>` to render.
"""

from __future__ import annotations

import sys
from pathlib import Path

from docx import Document

# --- D1: uncoded requirements, heading styles without numbers (DOCX) ----------------------------------------------------------------
D1_TITLE = "Garden Irrigation Controller - Product Requirements"
D1 = [
    (
        "P",
        "Purpose",
        [
            "This document states what the garden irrigation controller must do for its first release."
        ],
    ),
    (
        "S",
        "Watering",
        [],
        [
            (
                "S",
                "Schedules",
                ["Schedules are usually set up once per season."],
                [
                    ("R", None, "The controller shall store up to sixteen watering schedules.", []),
                    (
                        "R",
                        None,
                        "Each schedule shall allow a start time and a duration for every zone.",
                        [],
                    ),
                ],
            ),
            (
                "S",
                "Weather",
                [],
                [
                    (
                        "R",
                        None,
                        "The controller shall skip a scheduled watering when the rain sensor reports rain.",
                        [],
                    ),
                    (
                        "R",
                        None,
                        "The controller should reduce the watering duration by half when the forecast temperature is below 10 degrees.",
                        [],
                    ),
                ],
            ),
        ],
    ),
    (
        "S",
        "Connectivity",
        [],
        [
            ("R", None, "The mobile app shall show the status of every zone.", []),
            (
                "S",
                "Notifications",
                [],
                [
                    (
                        "R",
                        None,
                        "The controller shall send a notification when a zone valve fails to open.",
                        [],
                    ),
                ],
            ),
        ],
    ),
    ("P", "Glossary", ["Zone: a group of sprinklers opened and closed by one valve."]),
]

# --- D2: inconsistent hierarchy (PDF): a skipped level, a skipped number, an unnumbered heading, a lost chapter heading ----------
D2_TITLE = "Power Supply Unit PSU-7 Specification"
# (printed heading or None for a lost one, visual level, requirements as (code, text)) in reading order
D2_LINES = [
    ("1 General", 1, [], ["This specification applies to the PSU-7 power supply unit."]),
    ("2 Power", 1, [], []),
    (
        "2.1 Input",
        2,
        [("PWR-010", "The unit shall accept an input voltage from 18 V to 32 V DC.")],
        [],
    ),
    (
        "2.1.1 Transients",
        3,
        [("PWR-011", "The unit shall withstand 50 V transients lasting up to 50 ms.")],
        [],
    ),
    (
        "2.3 Output",
        2,
        [("PWR-020", "The unit shall deliver 28 V DC within 1 percent at full load.")],
        [],
    ),
    (
        "Thermal",
        2,
        [("THM-001", "The unit shall operate between -40 and +71 degrees Celsius.")],
        [],
    ),
    (None, 1, [], []),  # "3 Interfaces" is missing from the document
    ("3.1 Serial", 2, [("IFC-001", "The unit shall provide one RS-422 serial port.")], []),
    ("3.2 Discrete", 2, [("IFC-002", "The unit shall report a power-good discrete signal.")], []),
]
D2 = [
    (
        "S",
        "Power",
        [],
        [
            (
                "S",
                "Input",
                [],
                [
                    (
                        "R",
                        "PWR-010",
                        "The unit shall accept an input voltage from 18 V to 32 V DC.",
                        [],
                    ),
                    (
                        "S",
                        "Transients",
                        [],
                        [
                            (
                                "R",
                                "PWR-011",
                                "The unit shall withstand 50 V transients lasting up to 50 ms.",
                                [],
                            )
                        ],
                    ),
                ],
            ),
            (
                "S",
                "Output",
                [],
                [
                    (
                        "R",
                        "PWR-020",
                        "The unit shall deliver 28 V DC within 1 percent at full load.",
                        [],
                    )
                ],
            ),
            (
                "S",
                "Thermal",
                [],
                [
                    (
                        "R",
                        "THM-001",
                        "The unit shall operate between -40 and +71 degrees Celsius.",
                        [],
                    )
                ],
            ),
        ],
    ),
    # The chapter heading is missing: its sections are top-level (never under "Power"); a gap warning is welcome, not required.
    ("S", "Serial", [], [("R", "IFC-001", "The unit shall provide one RS-422 serial port.", [])]),
    (
        "S",
        "Discrete",
        [],
        [("R", "IFC-002", "The unit shall report a power-good discrete signal.", [])],
    ),
]

# --- D3: requirements in tables (DOCX): an ID column with lower-case codes, a table without IDs, and a data table --------------------
D3_TITLE = "Marine Navigation Receiver - Requirements"
D3_NAV = [
    ("nav.001", "The receiver shall report its position ten times per second.", "Test"),
    (
        "nav.002",
        "The receiver shall reach a position fix within 60 seconds of a cold start.",
        "Test",
    ),
    (
        "nav.003",
        "The receiver shall flag a position as invalid when fewer than four satellites are tracked.",
        "Analysis",
    ),
]
D3_DISPLAY = [
    ("The display shall show the heading in degrees.", "High"),
    ("The display shall dim automatically at night.", "Medium"),
]
D3 = [
    ("S", "Navigation", [], [("R", code, text, []) for code, text, _ in D3_NAV]),
    ("S", "Display", [], [("R", None, text, []) for text, _ in D3_DISPLAY]),
]

# --- D4: Hebrew and mixed-language content (DOCX) ----------------------------------------------------------------------------------
D4_TITLE = "מפרט דרישות - מערכת בקרת אקלים"
D4 = [
    ("P", "כללי", ["מסמך זה מגדיר את הדרישות ממערכת בקרת האקלים של המבנה."]),
    (
        "S",
        "בקרת טמפרטורה",
        [],
        [
            ("R", "מע-101", "המערכת תשמור על טמפרטורה בין 18 ל-24 מעלות צלזיוס.", []),
            ("R", "מע-102", "The controller shall log the temperature every 60 seconds.", []),
            (
                "S",
                "התראות",
                [],
                [
                    ("R", "מע-110", "המערכת תשלח התראה כאשר הטמפרטורה חורגת מהטווח.", []),
                ],
            ),
        ],
    ),
    (
        "S",
        "Interfaces",
        [],
        [
            ("R", "מע-201", "המערכת תתמוך בפרוטוקול Modbus TCP.", []),
        ],
    ),
]

# --- D5: several requirements in one paragraph (Markdown) --------------------------------------------------------------------------
D5_TITLE = "Cargo Bicycle Brake Requirements"
D5_MD = f"""# {D5_TITLE}

## 1 Braking

### 1.1 Service brake

BRK-1 The service brake shall stop the loaded bicycle from 25 km/h within 7 m. BRK-2 The service brake shall be operable with one hand. BRK-3 The lever force shall not exceed 200 N.

### 1.2 Parking brake

BRK-10 The parking brake shall hold the loaded bicycle on a 20 percent slope. Note: the slope test uses the maximum payload.

BRK-11 The parking brake shall release only when the rider squeezes both levers.
"""
D5 = [
    (
        "S",
        "Braking",
        [],
        [
            (
                "S",
                "Service brake",
                [],
                [
                    (
                        "R",
                        "BRK-1",
                        "The service brake shall stop the loaded bicycle from 25 km/h within 7 m.",
                        [],
                    ),
                    ("R", "BRK-2", "The service brake shall be operable with one hand.", []),
                    ("R", "BRK-3", "The lever force shall not exceed 200 N.", []),
                ],
            ),
            (
                "S",
                "Parking brake",
                [],
                [
                    # The note belongs to BRK-10 as printed; a candidate may keep it in BRK-10's text or as context.
                    (
                        "R",
                        "BRK-10",
                        "The parking brake shall hold the loaded bicycle on a 20 percent slope.",
                        [],
                    ),
                    (
                        "R",
                        "BRK-11",
                        "The parking brake shall release only when the rider squeezes both levers.",
                        [],
                    ),
                ],
            ),
        ],
    ),
]

TRUTH = {"d1_uncoded": D1, "d2_hierarchy": D2, "d3_tables": D3, "d4_hebrew": D4, "d5_multi": D5}
FILES = {
    "d1_uncoded": "d1_uncoded.docx",
    "d2_hierarchy": "d2_hierarchy.pdf",
    "d3_tables": "d3_tables.docx",
    "d4_hebrew": "d4_hebrew.docx",
    "d5_multi": "d5_multi.md",
}


def _docx_tree(doc: Document, entries: list, level: int) -> None:
    for entry in entries:
        if entry[0] == "P":
            doc.add_heading(entry[1], level)
            for line in entry[2]:
                doc.add_paragraph(line)
        elif entry[0] == "S":
            doc.add_heading(entry[1], level)
            for line in entry[2]:
                doc.add_paragraph(line)
            _docx_tree(doc, entry[3], level + 1)
        else:
            code, text = entry[1], entry[2]
            doc.add_paragraph(f"{code} {text}" if code else text)


def render(out: Path) -> dict[str, Path]:
    out.mkdir(parents=True, exist_ok=True)
    paths = {name: out / file for name, file in FILES.items()}

    d = Document()
    d.add_heading(D1_TITLE, 0)
    _docx_tree(d, D1, 1)
    d.save(paths["d1_uncoded"])

    from reportlab.pdfgen import (
        canvas,
    )  # dev-only: the probe ships the rendered files, never renders

    c = canvas.Canvas(str(paths["d2_hierarchy"]), pagesize=(595, 842))
    y = 790
    c.setFont("Helvetica-Bold", 18)
    c.drawString(72, y, D2_TITLE)
    y -= 40
    for heading, level, reqs, paras in D2_LINES:
        if heading:
            c.setFont("Helvetica-Bold", {1: 16, 2: 13, 3: 12}[level])
            c.drawString(72, y, heading)
            y -= 26
        for code, text in reqs:
            c.setFont("Helvetica", 11)
            c.drawString(72, y, f"{code} {text}")
            y -= 20
        for text in paras:
            c.setFont("Helvetica", 11)
            c.drawString(72, y, text)
            y -= 20
    c.save()

    d = Document()
    d.add_heading(D3_TITLE, 0)
    d.add_heading("Navigation", 1)
    d.add_paragraph("The receiver requirements are listed in the table below.")
    t = d.add_table(rows=1, cols=3)
    [
        setattr(t.rows[0].cells[i], "text", h)
        for i, h in enumerate(["ID", "Requirement", "Verification"])
    ]
    for row in D3_NAV:
        cells = t.add_row().cells
        for i, v in enumerate(row):
            cells[i].text = v
    d.add_heading("Display", 1)
    t = d.add_table(rows=1, cols=2)
    [setattr(t.rows[0].cells[i], "text", h) for i, h in enumerate(["Requirement", "Priority"])]
    for row in D3_DISPLAY:
        cells = t.add_row().cells
        for i, v in enumerate(row):
            cells[i].text = v
    d.add_paragraph("Reference values used by the display:")
    t = d.add_table(rows=1, cols=2)
    [setattr(t.rows[0].cells[i], "text", h) for i, h in enumerate(["Parameter", "Value"])]
    for row in [("Update rate", "10 Hz"), ("Accuracy", "2.5 m")]:
        cells = t.add_row().cells
        cells[0].text, cells[1].text = row
    d.save(paths["d3_tables"])

    d = Document()
    d.add_heading(D4_TITLE, 0)
    _docx_tree(d, D4, 1)
    d.save(paths["d4_hebrew"])

    paths["d5_multi"].write_text(D5_MD, encoding="utf-8")
    return paths


if __name__ == "__main__":
    for name, path in render(Path(sys.argv[1])).items():
        print(name, path)
