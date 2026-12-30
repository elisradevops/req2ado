# Hand-off: grade categories by KB conditions, step 1b (KB visual content), 2026-12-15

Repo `req2ado`, branch `fix/sse-front-matter-assets`, everything uncommitted (on top of the earlier check-based grading work). Plan: `~/.claude/plans/groovy-finding-breeze.md` (the approved revision, with step 1 "As built" and step 1b). Memory: `projects/req2ado/owner-findings-2026-12-15.md`.

## Owner decisions this session (binding)
- No weights, no overall number; each category graded by the conditions the KB states for it, shown visually per category.
- **The KB decides, not a person**: no human marks which KB sentences are conditions. Validation = the build's own coverage audit (`KbProfile.ungraded`: every normative sentence is a condition with a verbatim quote, or listed with a reason) + stability across rebuilds.
- KB visual content (SmartArt, diagrams, shapes, tables, figures) is a **wide fix inside step 1** ("there are many cases of SmartArt in the pptx"), with **Hebrew/RTL supported throughout**.

## Done (tests green)
- Step 1: `app/kb/conditions.py`, `app/kb/condition_model.py`, prompts `classify_kb_statements.v1`, `synthesize_category_conditions.v1`, client methods + schemas, wired in `build_profile` (`Category.conditions`, `condition_basis`, `Conflict(kind="contradiction")`, `KbProfile.ungraded`, `SCHEMA_VERSION kb-profile-7`). Tests: `tests/test_category_conditions.py`, 3 client tests at the end of `tests/test_orchestrator_llm_client.py`.
- 1b.1 vision description never quotable: `figure_utils.model_written` / `document_words` (U+27E6/27E7 marks; also strips bidi controls); `main._with_transcription` marks the KB description; `conditions._valid` checks quotes against `document_words`. Tests updated in `tests/test_ingest_endpoint.py` (KB caption format).
- 1b.2 SmartArt structure: `app/loaders/diagram_utils.py` (`diagram_lines`, `smartart_data_rid`; numbered steps for process/cycle, outline for hierarchy/list, plain when no structure); PPTX via `_smartart_node_texts(..., structured=for_kb)`; DOCX SmartArt + **DOCX text boxes** read for the KB. Tests: `tests/test_diagram_utils.py`, end of `tests/test_pptx_loader.py`, end of `tests/test_docx_loader.py`.
- 1b.12 `for_kb` loader option through `dispatch_by_extension` → `load_pptx`, `load_docx`, `_load_legacy_office`. Requirement-file parsing unchanged (asserted in tests).

## Next, in order
1. `app/kb/ingest_service.py` ~202: call `dispatch_by_extension(..., for_kb=True, languages=...)`. **1b.11** KB OCR is always `eng` today: KB ingest must take the orchestrator's `OCR_LANGUAGES` (forward like jobs do: `ingestion-http.client.ts` ~388, `file-rulebook.service.ts` ~83/130) — trace the KB ingest call path in the orchestrator first.
2. 1b.8 parse versions: `PPTX_PARSE_VERSION` 2→3, add DOCX and PDF versions in `parse_version_for` so stored documents re-ingest.
3. 1b.3 PPTX connectors (`p:cxnSp` with `a:stCxn`/`a:endCxn`) → `[FROM] A [TO] B` lines (bidi-safe; never `→` between Hebrew runs).
4. 1b.5 PPTX reading order: top→bottom, left→right; right→left for RTL slides (`a:pPr rtl="1"` or mostly Hebrew), title first. KB only.
5. 1b.4 drawn diagrams: slide with unbound arrows/connectors or several text-free shapes → render (soffice → PDF → image) + KB vision caption; PDF page region with vector drawing outside tables → crop render + vision. Fonts with Hebrew (Liberation) and `tesseract heb` are in the image (verified).
6. 1b.6 table cut mid-row (org standard chunk 25): reproduce on the real file, fix the cause. 1b.7 personal KB entries 01/03 with no chunks: find why, surface on KB page.
7. Hebrew fixtures for each remaining item; a Word-exported Hebrew PDF (soffice in the container) to check extraction order (a reportlab Hebrew PDF extracts in logical order — verified locally).
8. Then plan steps 2–6 (check per condition, grading, orchestrator, mockup artifact, frontend, chat).

## Known state
- `tests/kb/test_org_kb_routes.py::test_the_rubric_view_shows_the_organisations_categories_and_each_conflict` fails: caused by the earlier uncommitted rubric-view fields (checks, checksDrafted, weight); fix in step 2 when the weight field leaves the view.
- `tests/test_org_weights.py` tests the dropped weights design (imports removed functions); exclude from runs; rewrite its quote-rule/pending_ado/failed-categories parts in step 3.
- Last full ingestion run (before 1b): 4905 passed, 1 failed (above). Touched suites after 1b work: 811 passed, 1 failed (same test).
- Not verified: new prompts against a real model; the org profile rebuild (needs a model; ask before local Ollama, check power, unload after). `docs/kb-study-2026-12-15.md` holds company KB excerpts: untracked, never publish.
- Commits need separate approval; never commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`.

## Progress, second session (2026-12-15, evening)
Done, tests green (all uncommitted):
- **1b.11** KB ingest reads with `for_kb=True` and the orchestrator's `OCR_LANGUAGES`: `IngestionHttpClient.useOcrLanguages` (set in `kb.module.ts`) sends `languages` on all four KB ingest bodies; ingestion request models validate it (`_OCR_LANGUAGES_PATTERN`) and `_tesseract_languages` turns `eng,heb` (the Helm value) into `eng+heb`. Chunks store `ocr_languages` (PDF/images only, `dispatch.reads_with_ocr`); the skip-unchanged check compares it, so a languages change re-reads.
- **1b.8** `parse_version_for`: pptx 3; docx, doc, xlsx 1; PDF and images 1 (`_OCR_READ_PARSE_VERSION`).
- **1b.3** `diagram_utils.connector_lines`: bound connectors → `[FROM] A [TO] B` (arrowhead decides; `headEnd` flips) or `[BETWEEN] A [AND] B`; unbound connectors are not read.
- **1b.5** `app/loaders/reading_order.py`: KB slides read title first, rows top→bottom (same row = ≥50% vertical overlap), left→right, right→left when Hebrew/Arabic letters outnumber Latin (or most paragraphs `rtl="1"`); groups too.
- **1b.4 (PDF half)** `app/loaders/pdf_drawings.py`: stroked boxes/lines/curves outside tables and margins, clustered (12 pt); a cluster with ≥2 boxes, or a curve/slanted line among ≥3 objects, is rendered (pdf2image, 150 dpi, cropped) and captioned via `describe_figure`; a None verdict drops it. Wired through `load_pdf(for_kb)` ← `load_pdf_with_ocr_fallback(for_kb)` ← dispatch.
- **1b.6** Real file `01_…Standard.pdf`: chunk 25 was never cut — cell line breaks inside a Markdown row made it look cut; KB chunker now writes each cell on one line (`chunker._one_line_cells`). A real cut was table t4 across pages 4→5 (repeated header + split row): `pdf_loader._kb_continuation_rows` (for_kb only) drops repeated headers and joins a first-cell-empty row, except under a vertically merged first column or when the cut cell ends a sentence.

## Blocked / needs a decision
- **1b.4 PPTX half**: the ingestion image has `libreoffice-core/draw/writer` but not `libreoffice-impress`; `soffice --convert-to pdf x.pptx` in the container answers "source file could not be loaded" (verified). Rendering slides needs `libreoffice-impress` added to `ingestion/Dockerfile` (image size grows) — waiting for owner approval. Then: trigger (unbound connector/arrow, or ≥3 text-free shapes) → one soffice PPTX→PDF per deck with `ExportHiddenSlides` → page render → `describe_figure`.
- **1b.7** Cause found: the personal rows for 01/03 (and an 02 row) belong to an older identity, ingested 2026-07-28; on 2026-08-31 (`bc086cd3`) the embed model was folded into the KB collection name, which orphans pre-pin collections by design. The rows are `legacy` (no `driveId`) with `chunkCount` NULL (column added 2026-11-02), so the page cannot show "no vectors". Fix options need a decision: make the KB list/browse chunk count live from `/kb/sources` (one store read per page load) or mark rows whose source is absent at reconcile time.

## Found out of scope (not fixed)
- **High, S**: jobs send `OCR_LANGUAGES=eng,heb` (Helm) straight to Tesseract, which fails to load `eng,heb` (verified locally): scanned PDFs/images in prod jobs are probably not OCR'd. Fix: apply the same comma→plus conversion on `/ingest` (or in the orchestrator config).
- **Low**: the local Chroma server returns 500 on list-collections (`KeyError('_type')`), so orphaned collections cannot be enumerated.

## Next
1. Owner decisions above (Impress package, 1b.7 approach, the OCR prod bug).
2. Step 7 Hebrew: a Hebrew drawn-diagram PDF fixture; a Word-exported Hebrew PDF (soffice writer is in the container) to check extraction order.
3. Then plan steps 2–6.

## Owner decisions applied (same evening) — all three done, uncommitted
- **Prod OCR bug fixed on every path**: `dispatch.tesseract_languages` (`eng,heb` → `eng+heb`) applied once inside `dispatch_by_extension` (jobs, source excerpt, KB), and to the excerpt cache key. Tests fail with the fix disabled. Verified in the container: a Hebrew scan reads with `heb,eng`.
- **`libreoffice-impress` added** to `ingestion/Dockerfile` (≈4 MB new packages). `diagram_utils.needs_render` (free connector, arrow/line shape without text, or ≥3 text-free shapes) → `app/loaders/slide_render.render_slides` (one soffice PDF export per deck with hidden slides, page count must equal slide count, poppler at 110 dpi) → `describe_figure`, placed after the slide's text. Verified in the rebuilt container on a Hebrew deck (0.5 s, hidden slide kept the numbering). The ingestion service was recreated from `req2ado/docker-compose.yml`.
- **KB chunk counts are live**: `KbService.liveChunkCounts` (one `/kb/sources` read) feeds `listDocuments` and the folder tree; a row the store does not hold shows 0, so the existing "no vectors" state and re-add action appear; if the store cannot be read, the last-ingest snapshot is shown.

## Hebrew check (end of session) — a blocker found
- Hebrew drawn-diagram PDF test added (`tests/test_pdf_drawings.py`, font: Liberation Sans or Arial Unicode, else skipped).
- **Word-exported Hebrew PDFs read reversed.** In the container: a DOCX with `w:bidi` paragraphs exported by LibreOffice Writer → `load_pdf` gives `תכרעמה תושירד` for `דרישות המערכת`; LTR runs (`SRS-12`) stay intact inside the reversed line. Cause: pdfplumber orders a line's characters by x, so any Hebrew PDF that DISPLAYS correctly extracts in visual order. reportlab Hebrew fixtures extract "correctly" only because reportlab draws Hebrew wrongly — they cannot test this. The PDF loader has no RTL handling at all, so **job requirement files in Hebrew PDF are affected too**, not only the KB. Also: the 2-column borderless table in that file was not detected as a table.
- Fix shape (waiting for the owner's scope decision: shared loader = jobs and KB, or KB only): per extracted line containing Hebrew/Arabic letters, convert visual → logical (reverse the line, then restore each LTR run; mirror brackets), at the point where pdfplumber lines become text; Word-exported Hebrew PDF fixtures (made with soffice in the container, checked in as files) as the tests; re-check on a real Hebrew customer PDF.
- Session ended large (150+ requests): start a fresh session from this hand-off.
- **Owner decision (2026-12-15):** fix Hebrew visual order in the SHARED PDF loader (jobs and KB).
- **Done (uncommitted):** `app/loaders/bidi_text.py` (`logical_order`: a line with more Hebrew/Arabic than Latin letters is reversed and its Latin/digit runs restored; otherwise only Hebrew runs are reversed; no bracket swap — LibreOffice stores the real bracket). Applied to every pdfplumber line (`all_pages_lines`), table cells (before OCR recovery, which is already logical) and `structure.engine._margin_lines`. Fixture `tests/fixtures/hebrew_word_export.pdf` (built in the container by `build_hebrew_word_pdf_fixture.py`), tests `tests/test_bidi_text.py`. Real `Specification Document (Hebrew).pdf` (owner's Downloads) now reads correctly. Full suite 5085 passed, 1 known failure. Ingestion service rebuilt and recreated.
- **Found, not fixed (Medium):** in that real PDF some words are split before their last letter (`נתוני ם`, `חייש ן`) — present before the fix too; character spacing in pdfplumber's word grouping.
- **Next session:** plan steps 2–6 (start fresh; this session is large).
- **Hebrew split words fixed (uncommitted):** cause 1 — Word writes a doubled space in RTL text whose second space glyph sits inside the next letter's box; sorted by x it split words (`נתוני ם`). `pdf_loader._covered_spaces` / `_without_covered_spaces` drop a space ≥50% covered by a letter on the same line (page filter beside `_without_tilted_text`). Cause 2 — text-strategy tables guessed over right-aligned Hebrew prose and bullet lists cut words; `_table_has_chopped_word` needs a lower-case letter (Hebrew has none). `_column_edge_cuts_a_word` rejects a candidate whose inner or outer column edge passes between two touching letters (any script). Real Hebrew spec: 0 split words, only its real table kept. Real KB PDFs 01/02: each lost one false "table" — a numbered reference list whose right edge cut words (`… processes - Re`), now full paragraphs; 03 unchanged. Full suite 5089 passed, 1 known failure. Ingestion rebuilt and recreated.
