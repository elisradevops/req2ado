# Hand-off: grade categories by KB conditions, steps 2–6 (2026-12-15, end of day)

Repo `req2ado`, branch `fix/sse-front-matter-assets`, **everything uncommitted** (on top of the earlier check-based grading work).
Plan: `~/.claude/plans/groovy-finding-breeze.md` (approved; read sections "2." to "6.", "Tests", "Verification", "Limits").
Memory: `projects/req2ado/owner-findings-2026-12-15.md`. Previous hand-off (full step 1/1b history): `docs/handoff-kb-conditions-step1b-2026-12-15.md`.

## Owner decisions (binding)
- No weights of any kind, no overall number for check-graded items. Each category is graded by the conditions the KB states for it (all met = 100 %), shown visually per category.
- The KB decides, not a person: no human labelling of conditions. Validation = the build's own coverage audit (`KbProfile.ungraded`) + stability across rebuilds, shown on the KB page.
- Build the owner's rules as stated: no alternative designs, no option menus; ask only when truly blocked.
- Hebrew/RTL supported throughout. KB-only reading changes sit behind `for_kb=True`; the Hebrew PDF fixes below are deliberately in the shared loader (owner decision: jobs read Hebrew PDFs reversed too).

## Done (tests green; ingestion service rebuilt and running locally)
- Step 1: KB conditions per category (`app/kb/conditions.py`, `condition_model.py`, prompts `classify_kb_statements.v1`, `synthesize_category_conditions.v1`, `KbProfile.ungraded`, `SCHEMA_VERSION kb-profile-7`).
- Step 1b, KB visual content: vision text never quotable (U+27E6/27E7 marks, bidi controls stripped); SmartArt structure (PPTX + DOCX) and DOCX text boxes; PPTX connectors `[FROM] A [TO] B` / `[BETWEEN] A [AND] B`; PPTX reading order incl. RTL (`app/loaders/reading_order.py`); drawn diagrams rendered + described — PDF regions (`app/loaders/pdf_drawings.py`) and PPTX slides (`app/loaders/slide_render.py`, `diagram_utils.needs_render`; **`libreoffice-impress` added to `ingestion/Dockerfile`**); PDF tables continued across pages joined for the KB (`_kb_continuation_rows`), KB chunk cells on one line; parse versions for every changed format (`parse_version_for`); KB OCR uses the orchestrator's `OCR_LANGUAGES` (`useOcrLanguages`), chunks store `ocr_languages`.
- Prod OCR bug: Helm `OCR_LANGUAGES=eng,heb` broke Tesseract on every path → `dispatch.tesseract_languages` inside `dispatch_by_extension`.
- KB page chunk counts are live from the store (`KbService.liveChunkCounts`): rows orphaned by the 2026-08-31 embed-model collection pin now show 0 → existing "no vectors" + re-add.
- Hebrew PDFs (shared loader): lines and table cells put in reading order (`app/loaders/bidi_text.py`); doubled-space glyph inside a letter dropped (`_covered_spaces`); text-strategy "tables" whose edges cut a word rejected for any script (`_column_edge_cuts_a_word`). Fixture `tests/fixtures/hebrew_word_export.pdf` (built in the container by `build_hebrew_word_pdf_fixture.py`). Verified on the owner's real `~/Downloads/Specification Document (Hebrew).pdf`; real KB PDFs 01/02 each lost one false table (a reference list), 03 unchanged.

## Known state
- Ingestion full suite: 5089 passed, 1 known failure `tests/kb/test_org_kb_routes.py::test_the_rubric_view_shows_the_organisations_categories_and_each_conflict` (rubric view still has `checks/checksDrafted/weight`; fix in step 2/3 when the weight field leaves the view). Run with `--ignore=tests/test_org_weights.py` (tests the dropped weights design; rewrite its quote-rule / pending_ado / failed-categories parts in step 3). `tests/test_study_runner.py::test_a_breaker_stop_logs_its_statistics` failed once in a full run and passes alone (order-dependent, not touched).
- Orchestrator: KB + ingestion-client specs 359 passed; `npx tsc --noEmit -p tsconfig.build.json` clean (plain `tsconfig.json` reports rootDir noise).
- Not verified: the new prompts against a real model; the org profile rebuild (needs a model: ask before local Ollama, check AC power, unload after); the KB page in a browser after the live-count change.
- Local stack is `req2ado/docker-compose.yml` (+ override): `docker compose build <svc>` then `docker compose up -d --no-deps <svc>` from `req2ado/`.
- Never commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`. `docs/kb-study-2026-12-15.md` holds company KB excerpts: untracked, never publish. Commits need separate approval; never write the proxy's product name (say "the proxy").

## Next, in order (plan sections 2–6)
1. **Step 2 — one check per condition**: `draft_category_checks.v2`, `CheckSpec.condition_id`, coverage fallback (an uncovered condition becomes a judgment check whose question is the condition), `MAX_CHECKS` 10 with KB-page notice, `_check_basis` includes conditions, catalog fact `has_verification_link` with `pending_ado`, `ItemFacts.in_ado` / `tested_by`.
2. **Step 3 — grade**: met ÷ judged per category; `pending_ado` status; quote rule for "yes"; `failed_categories`; `quality_score = null` on the check path (legacy path unchanged); no `SCORING_MISSING`; node/response fields; fix the rubric-view test; rewrite `test_org_weights.py` parts.
3. **Step 4 — orchestrator**: pass-through of failed categories and check rows, null score safe in every consumer, Discussion note on write, `POST kb/profile/rebuild`.
4. **Mockup artifact first** (condition meter, column strip, KB conditions list) for the owner's OK, **then Step 5 — frontend**.
5. **Step 6 — chat** (`chat_refine_item.v3`, `rewrite_check` reference warning).
6. Verification per the plan (coverage audit + 3-rebuild stability on the real org KB, full suites, rebuild services, browser at 1280/1440 on job c06e2753).

Tests first for every step (plan section "Tests"). Run the session guard (`tokens_statusline.py --report <newest .jsonl>`) before each phase and hand off when the session grows large.
