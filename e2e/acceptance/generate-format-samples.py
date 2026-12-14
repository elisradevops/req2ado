"""One small synthetic sample per supported format, same content: two chapters, an intro paragraph each, four coded requirements."""
import csv, shutil, sys
from pathlib import Path

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
CH = [
    ("1 Power Supply", "This chapter covers the power supply of the unit.", [("PWR-01", "The unit shall operate from 28 V DC."), ("PWR-02", "The unit shall draw no more than 40 W.")]),
    ("2 Enclosure", "This chapter covers the enclosure.", [("ENC-01", "The enclosure shall weigh no more than 3 kg."), ("ENC-02", "The enclosure shall be sealed to IP65.")]),
]
lines = []
for h, intro, reqs in CH:
    lines += [h, "", intro, ""] + [f"{c} {t}" for c, t in reqs] + [""]
(out / "Sample_Text.txt").write_text("\n".join(lines))
md = []
for h, intro, reqs in CH:
    md += [f"# {h}", "", intro, ""] + [f"- **{c}** {t}" for c, t in reqs] + [""]
(out / "Sample_Markdown.md").write_text("\n".join(md))
rtf = [r"{\rtf1\ansi\deff0{\fonttbl{\f0 Arial;}}"]
for h, intro, reqs in CH:
    rtf.append(r"{\pard\b\fs32 " + h + r"\par}")
    rtf.append(r"{\pard " + intro + r"\par}")
    rtf += [r"{\pard " + f"{c} {t}" + r"\par}" for c, t in reqs]
rtf.append("}")
(out / "Sample_Rich.rtf").write_text("\n".join(rtf))

from docx import Document
d = Document()
for i, (h, intro, reqs) in enumerate(CH):
    d.add_heading(h, level=1); d.add_paragraph(intro)
    if i == 0:
        for c, t in reqs: d.add_paragraph(f"{c} {t}")
    else:
        table = d.add_table(rows=1 + len(reqs), cols=2)
        table.rows[0].cells[0].text, table.rows[0].cells[1].text = "ID", "Requirement"
        for r, (c, t) in enumerate(reqs, 1): table.rows[r].cells[0].text, table.rows[r].cells[1].text = c, t
d.save(out / "Sample_Word.docx")

from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
c = canvas.Canvas(str(out / "Sample_Pdf.pdf"), pagesize=A4); y = 800
for h, intro, reqs in CH:
    c.setFont("Helvetica-Bold", 14); c.drawString(60, y, h); y -= 24
    c.setFont("Helvetica", 11); c.drawString(60, y, intro); y -= 20
    for code, t in reqs: c.drawString(60, y, f"{code} {t}"); y -= 18
    y -= 16
c.save()

from openpyxl import Workbook
wb = Workbook(); ws = wb.active; ws.title = "Requirements"; ws.append(["ID", "Section", "Requirement"])
for h, _, reqs in CH:
    for code, t in reqs: ws.append([code, h, t])
wb.save(out / "Sample_Sheet.xlsx")
with open(out / "Sample_Table.csv", "w", newline="") as f:
    w = csv.writer(f); w.writerow(["ID", "Section", "Requirement"])
    for h, _, reqs in CH:
        for code, t in reqs: w.writerow([code, h, t])

from pptx import Presentation
p = Presentation()
for h, intro, reqs in CH:
    s = p.slides.add_slide(p.slide_layouts[1]); s.shapes.title.text = h
    tf = s.placeholders[1].text_frame; tf.text = intro
    for code, t in reqs: tf.add_paragraph().text = f"{code} {t}"
p.save(out / "Sample_Slides.pptx")

from PIL import Image, ImageDraw, ImageFont
img = Image.new("RGB", (1240, 900), "white"); g = ImageDraw.Draw(img)
try: font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 30)
except OSError: font = ImageFont.load_default()
y = 60
for line in lines:
    g.text((60, y), line, fill="black", font=font); y += 44
img.save(out / "Sample_Scan.png"); img.save(out / "Sample_Scan.jpg", quality=92); img.save(out / "Sample_Scan.tiff")
# The legacy .xls/.doc samples cannot be written without LibreOffice: given as files when available (argv[2], argv[3]).
if len(sys.argv) > 2 and sys.argv[2] and Path(sys.argv[2]).is_file():
    shutil.copy(Path(sys.argv[2]), out / "Sample_Legacy.xls")
if len(sys.argv) > 3 and sys.argv[3] and Path(sys.argv[3]).is_file():
    shutil.copy(Path(sys.argv[3]), out / "Sample_Legacy_Word.doc")
