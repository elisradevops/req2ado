"""Synthetic fixture for the Node details pass: sections with and without text of their own, a 4-column requirements table
(Verification, Status/owner), a 2-column one, and a prose requirement with its ID at the front. No customer content."""

import sys
from pathlib import Path

from docx import Document

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
d = Document()
d.add_heading("1 Scope and System Overview", level=1)
d.add_paragraph("This synthetic specification covers mechanical subsystem envelopes for verification only.")
d.add_paragraph("SCP-01 The subsystem documentation shall trace to top-level configuration baselines.")
d.add_heading("4 Mechanical Requirements", level=1)
d.add_heading("4.1 General and Scope", level=2)
t = d.add_table(rows=3, cols=4)
rows = [
    ("Requirement ID", "Requirement", "Verification", "Status/owner"),
    ("004.1-01", "The enclosure assembly shall conform to interface control drawing ICD-MECH-001.", "Inspection", "Approved / Mech Lead"),
    ("004.1-02", "All exposed fasteners shall be captive stainless steel with locking provisions.", "Inspection", "Open / Systems"),
]
for r, cells in enumerate(rows):
    for c, text in enumerate(cells):
        t.cell(r, c).text = text
d.add_heading("4.2 Mass, Dimensions and Structure", level=2)
d.add_paragraph("Mass and envelope budgets apply to the delivered Line Replaceable Unit without mounting hardware.")
t = d.add_table(rows=3, cols=2)
for r, cells in enumerate(
    [
        ("Requirement ID", "Requirement"),
        ("004.2-01", "Total dry mass of the Line Replaceable Unit shall not exceed 14.5 kg."),
        ("004.2-02", "External envelope dimensions shall fit within 420 mm x 260 mm x 180 mm excluding mounting lugs."),
    ]
):
    for c, text in enumerate(cells):
        t.cell(r, c).text = text
path = out / "Node_Details_Spec.docx"
d.save(str(path))
print(path)
