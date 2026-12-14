"""Plan S7 / section 6: a large synthetic Word document the structure reading reads in about six parts, with a marker in the third part
(after about 20,000 characters), so the acceptance run can make exactly that part unreadable and check the job fails there, then recovers."""
import sys
from pathlib import Path

from docx import Document

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
MARKER = "QZXMARKERPARTTHREE"
doc = Document()
doc.add_heading("Large Radar Subsystem Specification", 0)
chars = 0
marked = False
for chapter in range(1, 13):
    doc.add_heading(f"{chapter} Subsystem {chapter}", 1)
    intro = f"This chapter specifies subsystem {chapter}: its interfaces, its performance and its environment, as the system requires."
    doc.add_paragraph(intro); chars += len(intro)
    for n in range(1, 21):
        text = (
            f"SUB{chapter}-{n:03d} The subsystem {chapter} unit {n} shall report its built-in test status to the system controller within "
            f"{n * 10} ms of a request, over the maintenance interface, and shall keep the last {n + 4} results for later inspection by the operator."
        )
        if not marked and chars > 20_000:
            text += f" Reference {MARKER}."
            marked = True
        doc.add_paragraph(text); chars += len(text)
doc.save(out / "Large_Parts_Spec.docx")
print(f"Large_Parts_Spec.docx: {chars} characters, marker in place: {marked}")
