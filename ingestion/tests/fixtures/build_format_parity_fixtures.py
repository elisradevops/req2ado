"""Synthetic documents for the Candidate C format-parity tests (tests/test_structure_format_parity.py). Every name, code and value here is
invented; nothing comes from a customer document. Each builder writes one file into `folder` and returns its path; the expected results
live in the tests, written from these sources, not from any engine's output."""

from __future__ import annotations

import csv
from pathlib import Path

from PIL import Image, ImageDraw

# A tracker export: two roots, an Epic under an Epic, Features under Features, a Requirement refining a Requirement six levels down, a
# source ID column (never a Customer ID), a Test Case row (not imported), a Requirement directly under an Epic (kept, named as a violation) and a skipped level (a
# Title 3 Feature right under a Title 1 Epic, kept under it).
TRACKER_HEADER = ["ID", "Work Item Type", "Title 1", "Title 2", "Title 3", "Title 4", "Title 5", "Title 6", "Customer ID", "Description", "Tags"]
TRACKER_ROWS = [
    ["101", "Epic", "Electrical System", "", "", "", "", "", "", "<div>All <b>electrical</b> needs.</div>", "Power"],
    ["102", "Epic", "", "Ground Power", "", "", "", "", "", "", ""],
    ["103", "Feature", "", "", "Power Supply", "", "", "", "", "", ""],
    ["104", "Feature", "", "", "", "Converters", "", "", "", "", ""],
    ["105", "Requirement", "", "", "", "", "Voltage", "", "EL-001", "The PSU shall deliver 28 V DC.", "Power; Safety"],
    ["106", "Requirement", "", "", "", "", "", "Ripple", "EL-002", "<p>Ripple shall stay below <b>50 mV</b>.</p>", ""],
    ["107", "Test Case", "", "", "", "", "", "Ripple test", "", "", ""],
    ["108", "Requirement", "", "", "", "", "Protection", "", "EL-003", "", ""],
    ["109", "Feature", "", "", "Battery", "", "", "", "", "", ""],
    ["110", "Requirement", "", "", "", "Capacity", "", "", "EL-004", "The battery shall hold 40 Ah.", ""],
    ["111", "Epic", "Communication", "", "", "", "", "", "", "", ""],
    ["113", "Feature", "", "", "Antennas", "", "", "", "", "", ""],
    ["112", "Requirement", "", "Link budget", "", "", "", "", "CM-001", "The link shall close at 50 km.", ""],
]


def tracker_csv(folder: Path) -> Path:
    path = folder / "tracker_export.csv"
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(TRACKER_HEADER)
        writer.writerows(TRACKER_ROWS)
    return path


def tracker_xlsx(folder: Path) -> Path:
    from openpyxl import Workbook

    path = folder / "tracker_export.xlsx"
    book = Workbook()
    sheet = book.active
    sheet.title = "Export"
    sheet.append(TRACKER_HEADER)
    for row in TRACKER_ROWS:
        sheet.append(row)
    book.save(path)
    return path


def plain_requirements_csv(folder: Path) -> Path:
    """An ordinary customer sheet: a "Type" column of other values, no Title levels. Not a tracker export."""
    path = folder / "plain_requirements.csv"
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["Req ID", "Type", "Requirement", "Priority"])
        writer.writerow(["R-1", "Functional", "The unit shall boot within 5 s.", "High"])
        writer.writerow(["R-2", "Performance", "The unit shall draw at most 10 W.", "Medium"])
        writer.writerow(["R-3", "Functional", "The unit shall log every fault.", "Low"])
    return path


def _png(folder: Path, name: str, color: tuple[int, int, int]) -> Path:
    """A small, distinct, non-blank image (distinct colours: the loaders drop repeated image bytes)."""
    path = folder / f"{name}.png"
    image = Image.new("RGB", (96, 64), color)
    draw = ImageDraw.Draw(image)
    draw.rectangle((10, 10, 80, 50), outline=(0, 0, 0), width=3)
    draw.line((10, 10, 80, 50), fill=(255, 255, 255), width=2)
    image.save(path)
    return path


def assets_docx(folder: Path) -> Path:
    """Sections with requirements, an image right after a requirement and captioned, an image in another section that a requirement
    refers to ("see Figure 2"), a reference with no caption ("Table 9"), a descriptive table, a table of requirements with a parameter
    row and an image in a cell, and a bold line that is a section title without a heading style."""
    from docx import Document
    from docx.shared import Inches

    document = Document()
    document.add_heading("Power", level=1)
    document.add_paragraph("PSU-1 The PSU shall deliver 28 V DC (see Figure 2).")
    document.add_picture(str(_png(folder, "wiring", (200, 30, 30))), width=Inches(1))
    document.add_paragraph("Figure 1: PSU wiring", style="Caption")
    document.add_paragraph("PSU-2 The PSU shall limit inrush current as defined in Table 9.")
    document.add_paragraph("Operating limits are listed below.")
    limits = document.add_table(rows=3, cols=2)
    for r, (a, b) in enumerate([("Parameter", "Limit"), ("Input voltage", "18 V to 32 V"), ("Temperature", "-40 °C to 70 °C")]):
        limits.cell(r, 0).text, limits.cell(r, 1).text = a, b
    battery = document.add_paragraph()
    battery.add_run("Battery").bold = True
    document.add_paragraph("BAT-1 The battery shall hold 40 Ah.")
    rows = document.add_table(rows=3, cols=2)
    rows.cell(0, 0).text, rows.cell(0, 1).text = "ID", "Requirement"
    rows.cell(1, 0).text, rows.cell(1, 1).text = "BAT-2", "The battery shall charge in 2 h."
    rows.cell(2, 0).text = "BAT-3"
    rows.cell(2, 1).paragraphs[0].add_run("The battery connector shall match this drawing.")
    rows.cell(2, 1).add_paragraph().add_run().add_picture(str(_png(folder, "connector", (30, 160, 30))), width=Inches(0.8))
    document.add_heading("Layout", level=1)
    document.add_paragraph("The board layout is shown below.")
    document.add_picture(str(_png(folder, "layout", (30, 30, 200))), width=Inches(1))
    document.add_paragraph("Figure 2: Board layout", style="Caption")
    path = folder / "assets.docx"
    document.save(path)
    return path


def cross_page_pdf(folder: Path) -> Path:
    """A requirement on page 1 that refers to a figure printed, with its caption, on page 2."""
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import Image as RLImage
    from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate

    styles = getSampleStyleSheet()
    path = folder / "cross_page.pdf"
    story = [
        Paragraph("Cooling", styles["Heading1"]),
        Paragraph("CL-1 The fan shall keep the board below 70 C (see Figure 4).", styles["BodyText"]),
        PageBreak(),
        Paragraph("Drawings", styles["Heading1"]),
        RLImage(str(_png(folder, "airflow", (120, 60, 200))), width=144, height=96),
        Paragraph("Figure 4: Airflow path", styles["BodyText"]),
    ]
    SimpleDocTemplate(str(path), pagesize=letter).build(story)
    return path


def slides_pptx(folder: Path) -> Path:
    """One slide per section: a title, a requirement in a text box, a picture, and a slide with a table."""
    from pptx import Presentation
    from pptx.util import Inches

    deck = Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[5])
    slide.shapes.title.text = "Display"
    box = slide.shapes.add_textbox(Inches(0.5), Inches(1.5), Inches(8), Inches(1))
    box.text_frame.text = "DSP-1 The display shall show the heading in degrees."
    slide.shapes.add_picture(str(_png(folder, "display", (200, 200, 30))), Inches(1), Inches(3), Inches(2), Inches(1.3))
    slide = deck.slides.add_slide(deck.slide_layouts[5])
    slide.shapes.title.text = "Brightness"
    table = slide.shapes.add_table(2, 2, Inches(0.5), Inches(1.5), Inches(6), Inches(1)).table
    table.cell(0, 0).text, table.cell(0, 1).text = "Mode", "Luminance"
    table.cell(1, 0).text, table.cell(1, 1).text = "Night", "5 cd/m2"
    box = slide.shapes.add_textbox(Inches(0.5), Inches(3), Inches(8), Inches(1))
    box.text_frame.text = "DSP-2 The display shall dim to the night luminance in the table above."
    path = folder / "slides.pptx"
    deck.save(path)
    return path


def general_workbook(folder: Path) -> Path:
    """A customer workbook that is not a tracker export: a sheet per subsystem; a merged category column over its rows; a bold row that is
    a section heading; a cell holding two requirements; a parameter table; a hidden row and a hidden sheet; a formula with no stored
    result; a traceability sheet that repeats requirement codes; Hebrew and English."""
    from openpyxl import Workbook
    from openpyxl.styles import Font

    book = Workbook()
    power = book.active
    power.title = "Power subsystem"
    power.append(["Category", "Req ID", "Requirement", "Priority"])
    power.append(["Supply", "PW-1", "The PSU shall deliver 28 V DC.", "High"])
    power.append([None, "PW-2", "The PSU shall survive a 50 ms dropout. The PSU shall report the dropout.", "High"])
    power.append([None, "PW-3", "The PSU shall limit inrush to 10 A.", "Medium"])
    power.merge_cells("A2:A4")
    power.append(["Battery", None, None, None])
    for cell in power[5]:
        cell.font = Font(bold=True)
    power.append([None, "PW-4", "הסוללה תספק 40 אמפר-שעה.", "High"])
    power.append([None, "PW-5", "The battery shall be replaceable in 5 min.", "Low"])
    power.row_dimensions[7].hidden = True
    power.append(["Parameter", "Min", "Max", None])
    for cell in power[8]:
        cell.font = Font(bold=True)
    power.append(["Input voltage", "18", "32", None])
    power.append(["Total load", "=B9*2", None, None])  # a formula: no stored result in a file openpyxl wrote
    comms = book.create_sheet("Comms subsystem")
    comms.append(["Req ID", "Requirement"])
    comms.append(["CM-1", "The radio shall close the link at 50 km."])
    trace = book.create_sheet("Traceability")
    trace.append(["Req ID", "Verified by"])
    trace.append(["PW-1", "TC-11"])
    trace.append(["CM-1", "TC-21"])
    notes = book.create_sheet("Notes")
    notes.append(["Internal note: PW-3 value to be confirmed."])
    notes.sheet_state = "hidden"
    path = folder / "general_workbook.xlsx"
    book.save(path)
    return path


def tracked_changes_docx(folder: Path) -> Path:
    """A requirement whose value was changed with Track Changes on and never accepted (24 V deleted, 28 V inserted), and hidden text."""
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    def run(tag: str, text: str):  # noqa: ANN202
        element, r, t = OxmlElement(tag), OxmlElement("w:r"), OxmlElement("w:delText" if tag == "w:del" else "w:t")
        element.set(qn("w:id"), "1" if tag == "w:ins" else "2")
        element.set(qn("w:author"), "Reviewer")
        t.text = text
        t.set(qn("xml:space"), "preserve")
        r.append(t)
        element.append(r)
        return element

    document = Document()
    paragraph = document.add_paragraph("PSU-1 The PSU shall deliver ")
    paragraph._p.append(run("w:del", "24 V DC"))
    paragraph._p.append(run("w:ins", "28 V DC"))
    paragraph.add_run(".")
    hidden = document.add_paragraph().add_run("PSU-2 The PSU shall log every dropout.")
    hidden.font.hidden = True
    path = folder / "tracked_changes.docx"
    document.save(path)
    return path


def image_workbook(folder: Path) -> Path:
    """A requirements sheet with pictures placed on it: one anchored on a requirement's row (a drawing of what PW-1 states), one on the
    row of a technical parameter of the Supply category, and one on the heading row (no item's). Expected, from the sheet: the first is
    PW-1's, the second is the Supply section's, the third is in no item and is listed for a decision."""
    from openpyxl import Workbook
    from openpyxl.drawing.image import Image as SheetImage

    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Power"
    for row in [
        ["Category", "Req ID", "Requirement", "Drawing"],
        ["Supply", "PW-1", "The PSU shall match the connector drawing.", ""],
        ["", "", "Connector pin pitch 2.54 mm", ""],
        ["Battery", "PW-2", "The battery shall hold 40 Ah.", ""],
    ]:
        sheet.append(row)
    sheet.merge_cells("A2:A3")
    sheet.add_image(SheetImage(str(_png(folder, "pinout", (40, 120, 200)))), "D2")
    sheet.add_image(SheetImage(str(_png(folder, "pitch", (200, 120, 40)))), "D3")
    sheet.add_image(SheetImage(str(_png(folder, "logo", (120, 40, 200)))), "D1")
    path = folder / "image_workbook.xlsx"
    workbook.save(path)
    return path


def two_table_sheet(folder: Path) -> Path:
    """One sheet with two independent tables: requirements (ID, statement, priority), an empty row, then a parameter table with its own
    bold heading row (Parameter, Min, Max, Unit). Expected: two tables, the parameter values under their own headings. And one sheet where an
    empty row only separates groups of the same table (no new heading row): one table."""
    from openpyxl import Workbook
    from openpyxl.styles import Font

    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Power"
    rows = [
        ["Req ID", "Requirement", "Priority", None],
        ["PW-1", "The PSU shall deliver 28 V DC.", "High", None],
        ["PW-2", "The PSU shall limit inrush to 10 A.", "Medium", None],
        [None, None, None, None],
        ["Parameter", "Min", "Max", "Unit"],
        ["Input voltage", 18, 32, "V"],
        ["Inrush current", None, 10, "A"],
    ]
    for row in rows:
        sheet.append(row)
    for column in range(1, 4):
        sheet.cell(1, column).font = Font(bold=True)
    for column in range(1, 5):
        sheet.cell(5, column).font = Font(bold=True)
    grouped = workbook.create_sheet("Comms")
    for row in [["Req ID", "Requirement"], ["CM-1", "The radio shall close the link at 50 km."], [None, None], ["CM-2", "The radio shall log every link loss."]]:
        grouped.append(row)
    grouped.cell(1, 1).font = Font(bold=True)
    grouped.cell(1, 2).font = Font(bold=True)
    path = folder / "two_table_sheet.xlsx"
    workbook.save(path)
    return path


def d11_front_matter_docx(folder: Path) -> Path:
    """A specification shaped like the production report (F-SSE3): a front-matter chapter (identification, reference documents,
    abbreviations), requirement chapters with nested containers, empty "None" / "Not applicable" sections, a genuine requirement under an
    informational heading, a technical-data section with a table and a figure but no requirement, and a traceability matrix that repeats
    the requirement codes. Expected (from the source): the reading keeps every section; Azure DevOps gets items only for 2, 2.1, 2.2, 2.2.1
    and 3 with their four requirements; the other sections are left out by name, and their tables and figure wait for a decision."""
    from docx import Document
    from docx.shared import Inches

    document = Document()

    def table(rows: list[tuple[str, str]]) -> None:
        t = document.add_table(rows=len(rows), cols=2)
        for r, (a, b) in enumerate(rows):
            t.cell(r, 0).text, t.cell(r, 1).text = a, b

    document.add_heading("1 Introduction", level=1)
    document.add_heading("1.1 Identification", level=2)
    document.add_paragraph("This document specifies the XR-9 controller.")
    document.add_heading("1.2 Reference documents", level=2)
    table([("Document", "Title"), ("RD-1", "System specification"), ("RD-2", "Interface control document")])
    document.add_heading("1.3 Abbreviations", level=2)
    table([("Term", "Meaning"), ("PSU", "Power supply unit"), ("RS-422", "Serial interface standard")])
    document.add_heading("2 Requirements", level=1)
    document.add_heading("2.1 Power", level=2)
    document.add_paragraph("PWR-001 The controller shall draw less than 5 W.")
    document.add_paragraph("PWR-002 The controller shall start within 3 s.")
    document.add_heading("2.2 Interfaces", level=2)
    document.add_heading("2.2.1 Serial", level=3)
    document.add_paragraph("IFC-001 The controller shall provide one RS-422 port.")
    document.add_paragraph("Satisfies: SYS-12")
    document.add_heading("2.3 Environmental", level=2)
    document.add_paragraph("None.")
    document.add_heading("2.4 Maintenance", level=2)
    document.add_paragraph("Not applicable.")
    document.add_heading("3 Scope", level=1)
    document.add_paragraph("The controller shall survive a 1 m drop onto concrete.")
    document.add_heading("4 Technical data", level=1)
    document.add_paragraph("Supporting parameters follow.")
    table([("Parameter", "Value"), ("Mass", "1.2 kg")])
    document.add_paragraph().add_run().add_picture(str(_png(folder, "block_diagram", (90, 160, 90))), width=Inches(1))
    document.add_paragraph("Figure 1: Block diagram", style="Caption")
    document.add_heading("5 Traceability matrix", level=1)
    table([("Requirement", "Verification"), ("PWR-001", "Test"), ("PWR-002", "Test"), ("IFC-001", "Inspection")])
    path = folder / "d11_front_matter.docx"
    document.save(path)
    return path
