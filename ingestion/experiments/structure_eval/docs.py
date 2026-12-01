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

# --- D6: the production failure shape (file 2, 2026-11-30), synthetic (PDF) -------------------------------------------------------
# Front matter before the first requirement chapter (scope; an abbreviations table), numbered chapter and section headings at body
# size with a bracketed code after the title, revision bars beside some headings and requirements, coded requirements each followed
# by an "FDF Requirements:" trace line. In production this shape gave Scope and Abbreviations as the two top Epics over everything.
D6_TITLE = "FLIGHT DATA FUNCTION - SOFTWARE REQUIREMENTS SPECIFICATION"
D6_ABBREVIATIONS = [
    ("FDF", "Flight Data Function"),
    ("ADB", "Air Data Bus"),
    ("NVM", "Non-Volatile Memory"),
]
# (heading, revision bar beside it, [(code, text, trace, revision bar)])
D6_LINES = [
    ("3 FUNCTIONAL REQUIREMENTS [SRS-FUN]", True, []),
    (
        "3.1 Data Acquisition [SRS-FUN-ACQ]",
        False,
        [
            (
                "SRS-101",
                "The function shall sample the air data bus at 50 Hz.",
                "FDF-12, FDF-19",
                False,
            ),
            (
                "SRS-102",
                "The function shall time-stamp every sample with a resolution of 1 ms.",
                "FDF-13",
                True,
            ),
            (
                "SRS-103",
                "The function shall discard a sample whose parity check fails.",
                "FDF-14",
                False,
            ),
        ],
    ),
    (
        "3.2 Data Recording [SRS-FUN-REC]",
        True,
        [
            (
                "SRS-110",
                "The function shall record every valid sample in non-volatile memory.",
                "FDF-20",
                False,
            ),
            (
                "SRS-111",
                "The function shall keep the last 25 hours of recorded data.",
                "FDF-21, FDF-22",
                True,
            ),
        ],
    ),
    ("4 INTERFACE REQUIREMENTS [SRS-IFC]", False, []),
    (
        "4.1 Maintenance Port [SRS-IFC-MNT]",
        True,
        [
            (
                "SRS-201",
                "The function shall provide the recorded data on the maintenance port on request.",
                "FDF-30",
                False,
            ),
            (
                "SRS-202",
                "The function shall refuse a maintenance download while the aircraft is in flight.",
                "FDF-31",
                True,
            ),
        ],
    ),
]
D6 = [
    (
        "S",
        "FUNCTIONAL REQUIREMENTS [SRS-FUN]",
        [],
        [
            (
                "S",
                "Data Acquisition [SRS-FUN-ACQ]",
                [],
                [("R", c, t, []) for c, t, _, _ in D6_LINES[1][2]],
            ),
            (
                "S",
                "Data Recording [SRS-FUN-REC]",
                [],
                [("R", c, t, []) for c, t, _, _ in D6_LINES[2][2]],
            ),
        ],
    ),
    (
        "S",
        "INTERFACE REQUIREMENTS [SRS-IFC]",
        [],
        [
            (
                "S",
                "Maintenance Port [SRS-IFC-MNT]",
                [],
                [("R", c, t, []) for c, t, _, _ in D6_LINES[4][2]],
            ),
        ],
    ),
]

# --- D7: a larger document for multi-window reading (DOCX): 8 chapters x 4 sections, 160 coded requirements each followed by a trace
# line, every other one refined by two sub-requirements (".a", ".b"), the ".a" ones of even chapters refined once more (".a.1"). ------
D7_CHAPTERS = [
    "Power",
    "Sensing",
    "Control",
    "Communication",
    "Storage",
    "Display",
    "Safety",
    "Maintenance",
]
D7_SECTIONS = ["Start-up", "Normal operation", "Degraded operation", "Shutdown"]
_D7_VERBS = ["report", "record", "limit", "monitor", "confirm", "reject", "restore", "display"]
_D7_OBJECTS = ["supply voltage", "sensor reading", "valve position", "message rate", "stored event", "alarm state", "fault code",
               "operating mode"]  # fmt: skip


def _d7_text(c: int, s: int, n: int, suffix: str = "") -> str:
    verb, obj = _D7_VERBS[(c + n) % 8], _D7_OBJECTS[(s + n + len(suffix)) % 8]
    return f"The controller shall {verb} the {obj} of channel {n}{suffix} within {10 * (n + s)} ms during {D7_SECTIONS[s - 1].lower()}."


def _d7_tree() -> list:
    chapters = []
    for c, chapter in enumerate(D7_CHAPTERS, 1):
        sections = []
        for s, section in enumerate(D7_SECTIONS, 1):
            reqs = []
            for n in range(1, 6):
                code = f"CTL-{c}{s}{n:02d}"
                children = []
                if n % 2 == 1:
                    grand = (
                        [("R", f"{code}.a.1", _d7_text(c, s, n, ".a.1"), [])] if c % 2 == 0 else []
                    )
                    children = [
                        ("R", f"{code}.a", _d7_text(c, s, n, ".a"), grand),
                        ("R", f"{code}.b", _d7_text(c, s, n, ".b"), []),
                    ]
                reqs.append(("R", code, _d7_text(c, s, n), children))
            sections.append(("S", f"{section} of {chapter.lower()}", [], reqs))
        chapters.append(("S", chapter, [], sections))
    return chapters


D7 = _d7_tree()
D7_TITLE = "Process Controller PC-8 System Requirements"
D7_TRACE = {
    req[1]: f"STK-{req[1][4:]}" for chapter in D7 for section in chapter[3] for req in section[3]
}


# --- D8: every heading followed by one coded requirement, top-level headings and no title (validation finding F-S1, 2026-12-01) --
# The current engine merged each heading with its coded requirement on this shape. The two requirements state different values for
# the same parameter, so the same file is the conflict detector's case too (F-K1).
D8_MD = """# 1 Power

PSU-001: The power supply shall deliver 28 V DC to the payload.

# 2 Payload interface

PAY-001: The power supply shall deliver 24 V DC to the payload.
"""
D8 = [
    ("S", "Power", [], [("R", "PSU-001", "The power supply shall deliver 28 V DC to the payload.", [])]),
    ("S", "Payload interface", [], [("R", "PAY-001", "The power supply shall deliver 24 V DC to the payload.", [])]),
]

# --- D9: one uncoded obligation right after a coded requirement's trace line (validation finding F-C3, 2026-12-01) ------------------
# The TV twin's only uncoded requirement has this shape, and one model left it out once. Measured, never patched by a rule.
D9_TITLE = "On-Screen Menu Requirements"
D9_MD = f"""# {D9_TITLE}

## 1 Menu

MEN-1 The on-screen menu shall open within 1 s of a menu key press.

Satisfies: SYS-10

MEN-2 The on-screen menu shall close itself after 30 s without a key press.

Satisfies: SYS-11 SYS-12

The menu text shall keep a contrast ratio of at least 4.5 to 1 against its background.

MEN-3 The on-screen menu shall show a help text for the selected setting.

Satisfies: SYS-13
"""
# The trace references D9_MD prints under "Satisfies:", per requirement code (the gold annotation; the uncoded one has none).
D9_TRACE = {"MEN-1": "SYS-10", "MEN-2": "SYS-11 SYS-12", "MEN-3": "SYS-13"}

D9 = [
    (
        "S",
        "Menu",
        [],
        [
            ("R", "MEN-1", "The on-screen menu shall open within 1 s of a menu key press.", []),
            ("R", "MEN-2", "The on-screen menu shall close itself after 30 s without a key press.", []),
            ("R", None, "The menu text shall keep a contrast ratio of at least 4.5 to 1 against its background.", []),
            ("R", "MEN-3", "The on-screen menu shall show a help text for the selected setting.", []),
        ],
    )
]


# --- D10: the same shape inside a long, dense run (validation finding F-C3, 2026-12-01 re-validation) -------------------------------
# D9 did not reproduce the TV-twin miss. What D9 lacks and the twin has: the uncoded obligation sits in the middle of a later 12k
# window, inside a long uniform run of coded requirements, each followed by its trace line, some trace lines split over two paragraphs
# ("Satisfies:" alone, then the codes). Two such obligations here. Generated text, no real content; measured, never patched by a rule.
D10_TITLE = "Display Unit Requirements"
_D10_SECTIONS = ["Picture", "Sound", "Menu", "Remote control", "Power", "Inputs", "Network", "Service"]
_D10_ACTIONS = [
    "shall report its state within {n} ms of a change",
    "shall keep its setting after {n} power cycles",
    "shall accept a command at least every {n} ms",
    "shall show a warning when the value stays above {n} for 5 s",
    "shall recover within {n} s after a supply interruption",
    "shall log every change with a time stamp to {n} ms",
]


def _d10() -> tuple[list, str, dict[str, str]]:
    tree: list = []
    traces: dict[str, str] = {}
    lines = [f"# {D10_TITLE}", ""]
    count = 0
    for s, section in enumerate(_D10_SECTIONS, start=1):
        prefix = section.split()[0][:3].upper()
        reqs: list = []
        lines += [f"## {s} {section}", ""]
        for r in range(1, 18):
            count += 1
            code = f"{prefix}-{r}"
            text = f"The {section.lower()} function {_D10_ACTIONS[(s + r) % len(_D10_ACTIONS)].format(n=10 * r + s)}."
            reqs.append(("R", code, text, []))
            lines += [f"{code} {text}", ""]
            trace = f"SYS-{s}.{r} MRD-{100 * s + r}"
            traces[code] = trace
            lines += (["Satisfies:", "", trace, ""] if r % 4 == 0 else [f"Satisfies: {trace}", ""])
            if (s, r) in {(5, 7), (6, 12)}:  # after a one-line trace, and after a trace split over two paragraphs
                uncoded = f"The {section.lower()} indicator shall keep a contrast ratio of at least {3 + s / 2} to 1 against its background."
                reqs.append(("R", None, uncoded, []))
                lines += [uncoded, ""]
        tree.append(("S", section, [], reqs))
    return tree, "\n".join(lines), traces


# D10_TRACE: the trace references D10_MD prints under "Satisfies:" (one line, or split over two paragraphs), per requirement code.
D10, D10_MD, D10_TRACE = _d10()


TRUTH = {
    "d1_uncoded": D1,
    "d2_hierarchy": D2,
    "d3_tables": D3,
    "d4_hebrew": D4,
    "d5_multi": D5,
    "d6_file2_shape": D6,
    "d7_large_nested": D7,
    "d8_heading_coded": D8,
    "d9_uncoded_after_trace": D9,
    "d10_uncoded_in_dense_trace": D10,
}
FILES = {
    "d1_uncoded": "d1_uncoded.docx",
    "d2_hierarchy": "d2_hierarchy.pdf",
    "d3_tables": "d3_tables.docx",
    "d4_hebrew": "d4_hebrew.docx",
    "d5_multi": "d5_multi.md",
    "d6_file2_shape": "d6_file2_shape.pdf",
    "d8_heading_coded": "d8_heading_coded.md",
    "d9_uncoded_after_trace": "d9_uncoded_after_trace.md",
    "d10_uncoded_in_dense_trace": "d10_uncoded_in_dense_trace.md",
}
# The larger document is read only when asked for (--large): it measures multi-window reading, not accuracy on its own.
LARGE = {"d7_large_nested": "d7_large_nested.docx"}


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
    paths["d8_heading_coded"].write_text(D8_MD, encoding="utf-8")
    paths["d9_uncoded_after_trace"].write_text(D9_MD, encoding="utf-8")
    paths["d10_uncoded_in_dense_trace"].write_text(D10_MD, encoding="utf-8")

    c = canvas.Canvas(str(paths["d6_file2_shape"]), pagesize=(595, 842))
    y = 790

    def line(text: str, font: str, size: int, bar: bool = False) -> None:
        nonlocal y
        if y < 80:
            c.showPage()
            y = 790
        c.setFont(font, size)
        c.drawString(72, y, text)
        if bar:  # a change mark in the left margin, on the same row
            c.setFont("Helvetica", size)
            c.drawString(40, y, "|")
        y -= size + 9

    line(D6_TITLE, "Helvetica-Bold", 16)
    line("1 SCOPE [SRS-SCP]", "Helvetica-Bold", 11)
    line(
        "This specification states the software requirements of the flight data function.",
        "Helvetica",
        11,
    )
    line("2 ABBREVIATIONS [SRS-ABR]", "Helvetica-Bold", 11)
    for term, meaning in D6_ABBREVIATIONS:
        c.setFont("Helvetica", 11)
        c.drawString(72, y, term)
        c.drawString(160, y, meaning)
        y -= 20
    for heading, bar, reqs in D6_LINES:
        line(
            heading, "Helvetica-Bold", 11, bar
        )  # headings at body size, as in the production document
        for code, text, trace, req_bar in reqs:
            line(f"{code} {text}", "Helvetica", 11, req_bar)
            line(f"FDF Requirements: {trace}", "Helvetica", 11)
    c.save()

    d = Document()
    d.add_heading(D7_TITLE, 0)
    for c, (_, chapter, _, sections) in enumerate(D7, 1):
        d.add_heading(f"{c} {chapter}", 1)
        for s, (_, section, _, reqs) in enumerate(sections, 1):
            d.add_heading(f"{c}.{s} {section}", 2)

            def write(entries: list) -> None:
                for _, code, text, children in entries:
                    d.add_paragraph(f"{code} {text}")
                    if code in D7_TRACE:
                        d.add_paragraph(f"Derived from: {D7_TRACE[code]}")
                    write(children)

            write(reqs)
    paths["d7_large_nested"] = out / LARGE["d7_large_nested"]
    d.save(paths["d7_large_nested"])
    return paths


if __name__ == "__main__":
    for name, path in render(Path(sys.argv[1])).items():
        print(name, path)
