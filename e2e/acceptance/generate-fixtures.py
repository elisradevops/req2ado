#!/usr/bin/env python3
"""Generates synthetic engineering specification fixtures for isolated Follow-Up acceptance tests."""
import os
import sys
from pathlib import Path
from docx import Document

OUT_DIR = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/req2ado-followup-fixtures")
OUT_DIR.mkdir(parents=True, exist_ok=True)


def add_three_col_table(doc: Document, rows: list[tuple[str, str, str]], repeat_header_after: int | None = None) -> None:
    headers = ("Requirement ID", "Requirement", "Status/owner")
    table = doc.add_table(rows=1, cols=3)
    for c_idx, text in enumerate(headers):
        table.rows[0].cells[c_idx].text = text
    for idx, (rid, stmt, owner) in enumerate(rows):
        if repeat_header_after is not None and idx == repeat_header_after:
            doc.add_page_break()
            # Continued table after page break with repeated header row!
            table = doc.add_table(rows=1, cols=3)
            for c_idx, text in enumerate(headers):
                table.rows[0].cells[c_idx].text = text
        row = table.add_row()
        row.cells[0].text = rid
        row.cells[1].text = stmt
        row.cells[2].text = owner


def build_subsystem_13page() -> None:
    """13-page synthetic [SUBSYSTEM].docx with Pages 1-7 background + Chapter 4 (11 groups, 3-col tables)."""
    doc = Document()
    # Pages 1-7: Cover + Chapters 1..3 (explicitly out of mechanical write scope)
    doc.add_heading("1 Scope and System Overview", level=1)
    doc.add_paragraph("This synthetic system specification covers mechanical subsystem envelopes for verification only.")
    doc.add_paragraph("REQ-SCOPE-01 The subsystem documentation shall trace to top-level configuration baselines.")
    doc.add_page_break()
    doc.add_heading("2 Applicable Configurations", level=1)
    doc.add_paragraph("Configuration A (Baseline), Configuration B (Extended Environment).")
    doc.add_page_break()
    doc.add_paragraph("Page 3 configuration matrix notes and installation envelope overview.")
    doc.add_page_break()
    doc.add_heading("3 Acronyms, Standards and References", level=1)
    doc.add_paragraph("LRU - Line Replaceable Unit; MIL-STD-810H Environmental Engineering Considerations.")
    doc.add_page_break()
    doc.add_paragraph("Page 5 reference documents table summary.")
    doc.add_page_break()
    doc.add_paragraph("Page 6 abbreviation index and definitions.")
    doc.add_page_break()
    doc.add_paragraph("Page 7 baseline compliance matrix notes.")
    doc.add_page_break()

    # Pages 8-13: Chapter 4 Mechanical Requirements + 11 subsections (4.1..4.11)
    doc.add_heading("4 Mechanical Requirements", level=1)
    doc.add_paragraph("Chapter 4 specifies the mechanical design requirements for the subsystem enclosure and interfaces.")

    groups = [
        ("4.1 General And Scope", [
            ("004.1-01", "The enclosure assembly shall conform to interface control drawing ICD-MECH-001 under nominal and transport conditions.", "Approved / Owner_A"),
            ("004.1-02", "All exposed fasteners shall be captive stainless steel with locking provisions\nacross service inspection panels.", "Draft / Owner_B"),
        ], 1),  # repeated table header across page break inside 4.1!
        ("4.2 Mass, Dimensions and Structure", [
            ("004.2-01", "Total dry mass of the Line Replaceable Unit shall not exceed 14.5 kg.", "Approved / Owner_B"),
            ("004.2-02", "External envelope dimensions shall fit within 420 mm x 260 mm x 180 mm excluding mounting lugs.", "Review / Owner_C"),
        ], None),
        ("4.3 Mounting and Alignment", [
            ("MECH-4.3-01", "Primary mounting pins shall maintain alignment repeatability within 0.15 mm after 50 removal cycles.", "Approved / Owner_A"),
        ], None),
        ("4.4 Vibration and Shock", [
            ("MECH-4.4-01", "The structure shall withstand 20 g half-sine 11 ms operational shock without permanent deformation.", "Draft / Owner_D"),
        ], None),
        ("4.5 Thermal Dissipation Interface", [
            ("MECH-4.5-01", "Baseplate mounting surface flatness shall be within 0.05 mm over 100 mm span.", "Approved / Owner_E"),
        ], None),
        ("4.6 Sealing and Ingress Protection", [
            ("MECH-4.6-01", "The main chassis gasketed perimeter shall satisfy IP65 ingress protection per IEC 60529.", "Review / Owner_F"),
        ], None),
        ("4.7 Materials, Finishes and Corrosion", [
            ("MECH-4.7-01", "Aluminum structural housing parts shall be chromate conversion coated per MIL-DTL-5541 Type II.", "Approved / Owner_G"),
        ], None),
        ("4.8 Maintainability and Access", [
            ("MECH-4.8-01", "LRU replacement time using standard field hand tools shall not exceed 15 minutes.", "Draft / Owner_H"),
        ], None),
        ("4.9 Markings and Identification", [
            ("MECH-4.9-01", "Permanent laser-marked part identification plate shall remain legible after salt-fog exposure.", "Approved / Owner_I"),
        ], None),
        ("4.10 Transportation and Packaging", [
            ("MECH-4.10-01", "Shipping container tie-down points shall support 4.0 g longitudinal acceleration.", "Draft / Owner_J"),
        ], None),
        ("4.11 Safety and Hazards", [
            ("MECH-4.11-01", "External sharp edges and corners shall be broken to a minimum 0.5 mm radius.", "Approved / Owner_K"),
        ], None),
    ]

    for idx, (heading, rows, repeat_after) in enumerate(groups):
        if idx in (2, 5, 7, 9):
            doc.add_page_break()
        doc.add_heading(heading, level=2)
        add_three_col_table(doc, rows, repeat_header_after=repeat_after)

    doc.save(OUT_DIR / "[SUBSYSTEM].docx")


def build_simple_spec(filename: str, root_title: str, req_prefix: str) -> None:
    doc = Document()
    doc.add_heading(root_title, level=1)
    doc.add_paragraph(f"Scope paragraph for {root_title}.")
    doc.add_heading(f"1.1 {req_prefix} Core Specifications", level=2)
    doc.add_paragraph(f"{req_prefix}-01 The {req_prefix} module shall operate continuously over -20 C to +55 C ambient temperature.")
    doc.add_heading(f"1.2 {req_prefix} Auxiliary Interfaces", level=2)
    doc.add_paragraph(f"{req_prefix}-02 The {req_prefix} interface bus shall sustain 100 Mbps throughput under full telemetry load.")
    doc.save(OUT_DIR / filename)


def build_survey_quality_spec() -> None:
    """Doc with vague terms, typo ('shlal'), contradiction (mass 50 kg vs 65 kg), and duplicate source IDs."""
    doc = Document()
    doc.add_heading("Quality Audit Mechanical Spec", level=1)
    doc.add_heading("1.1 Quality And Consistency Checks", level=2)
    add_three_col_table(doc, [
        ("QUAL-01", "The operator display shall be user-friendly and fast and handle errors appropriately.", "Draft / QA"),
        ("QUAL-02", "The frame shlal sustain 1200 N static load with TBD safety margin.", "Open / QA"),
        ("QUAL-DUP", "Total housing mass shall not exceed 50 kg at nominal configuration.", "Review / QA"),
        ("QUAL-DUP", "Total housing mass shall not exceed 65 kg at nominal configuration.", "Review / QA"),
    ])
    doc.save(OUT_DIR / "Survey_Quality_Audit.docx")


def build_text_and_invalid() -> None:
    (OUT_DIR / "Flattened_Plain_Spec.txt").write_text(
        "1 Flattened Mechanical Interfaces\n\n"
        "Scope of flattened mechanical interface specification.\n\n"
        "1.1 Structural Fasteners\n\n"
        "FLAT-001.01 The flange shall accept M8 bolts torqued to 25 N-m.\n\n"
        "1.2 Corrosion Coatings\n\n"
        "FLAT-001.02 The cover shall resist salt spray for 96 hours per ASTM B117.\n",
        encoding="utf-8",
    )
    (OUT_DIR / "Empty_Document.txt").write_text("   \n\n  \n", encoding="utf-8")


if __name__ == "__main__":
    build_subsystem_13page()
    build_simple_spec("Alpha_Widget.docx", "1 Alpha Widget Assembly", "ALPH")
    build_simple_spec("Custom_Named_Override.docx", "1 Custom Bracket Spec", "CSTM")
    build_simple_spec("Standalone_Spec.docx", "1 Standalone Unit Spec", "STND")
    build_simple_spec("Sibling_Two.docx", "1 Second Sibling Document", "SIB2")
    build_simple_spec("Thermal_Control_Spec.docx", "1 Thermal Control Subsystem", "THRM")
    build_simple_spec("Conflict_Parent_Doc.docx", "1 Conflict Parent Test Spec", "CNFL")
    build_simple_spec("Amb_Target.docx", "1 Ambiguous Parent Target Doc", "AMBT")
    build_survey_quality_spec()
    build_text_and_invalid()
    print(f"Generated fixtures in {OUT_DIR}")
