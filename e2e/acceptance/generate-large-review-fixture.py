#!/usr/bin/env python3
"""Generates a large 200-requirement synthetic DOCX specification with duplicate requirement titles across branches."""
import sys
from pathlib import Path
from docx import Document

OUT_DIR = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/req2ado-review-fixtures")
OUT_DIR.mkdir(parents=True, exist_ok=True)


def build_large_review_spec() -> None:
    doc = Document()
    req_counter = 0
    for b in range(1, 6):
        doc.add_heading(f"{b} Subsystem Branch {b} Specifications", level=1)
        for s in range(1, 5):
            doc.add_heading(f"{b}.{s} Module Group {b}.{s}", level=2)
            for r in range(1, 11):
                req_counter += 1
                code = f"SYS-{b}{s}-{r:02d}"
                # ID-search cases: a leading-zero ID and an ID with dots and a slash.
                if b == 1 and s == 2 and r == 7:
                    code = "SYS-0007"
                elif b == 4 and s == 2 and r == 1:
                    code = "SYS-04.2/A-01"
                # Inject duplicate phrasing/titles in Branch 2 Feature 2.1 and Branch 4 Feature 4.2
                if (b == 2 and s == 1 and r == 3) or (b == 4 and s == 2 and r == 3):
                    stmt = f"{code} Power-Up Self Test shall verify voltage rails within 50 ms on power application."
                elif b == 4 and s == 3 and r == 7:
                    stmt = f"{code} Deep Telemetry Watchdog shall reset communication buses within 200 ms after timeout."
                else:
                    stmt = f"{code} The subsystem module {b}.{s}.{r} shall sustain nominal throughput at {10 + r} Hz."
                doc.add_paragraph(stmt)
    doc.save(OUT_DIR / "Large_Review_Spec.docx")
    print(f"Generated Large_Review_Spec.docx with {req_counter} requirements across 5 Epics and 20 Features")


if __name__ == "__main__":
    build_large_review_spec()
