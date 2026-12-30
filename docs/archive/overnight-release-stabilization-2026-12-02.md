# Overnight release stabilization, 2026-12-02

> **Name.** The engine the overnight sections call Candidate C is now the **Semantic Structure Engine (SSE), formerly Candidate C**. Internal identifiers keep the old name for this release: `STRUCTURE_ENGINE=candidate_c`, the persisted engine value, reading-session and contract identifiers (`structure-contract-2`), API fields and prompt versions. A separate, backward-compatible rename to `semantic_structure` follows production qualification.

Branch `fix/candidate-c-format-parity` (on PR #74's head `22d75ef8`), uncommitted. Nothing is committed, pushed or deployed. Synthetic
documents only; Azure DevOps is mocked (no real ADO call).

> **How to read this report.** The sections **"Release closure (morning, 2026-12-02)"** and **"Final validation (final working
> tree, morning)"** are authoritative. Everything from "Final report" down is the overnight record, kept as history: where it differs
> from the morning sections (verdicts, test totals, table reassignment, the owner decisions, the commit plan), the morning sections win.

## State (overnight; superseded where the morning sections differ)

- **Status:** final. The loop's actionable work is done; what remains needs production access, production models or owner approval.
- **Verdicts:**

| Level | Verdict |
|---|---|
| Local implementation | Ready. All suites, builds and the legacy golden E2E pass. |
| Local real-model processing (qwen3.6:35b, gemma4:26b) | Works on most fixtures. Failures are explicit. Local models fail some documents (Hebrew, dense trace, the TV twin), so local results do not qualify production models. |
| Local browser workflows | Ready for the flows tested; see "Browser workflows". (Historical: table reassignment E was built in the morning; see "Release closure".) |
| Authorized production Preview | Not yet. Needs, in production: storage authorisation, the D1–D10 and TV-twin probe on the Opus and GPT-5 families against this final prompt, and PR #74's own checks. |
| Production ADO Write | Not ready until production Preview passes, and dry-run diffs on the first authorised documents are reviewed. |

## Release closure (morning, 2026-12-02)

The owner approved decisions 1–5. These are done on the same branch, uncommitted.

| # | Decision | Result |
|---|---|---|
| 1 | Table reassignment | **Done.** Contract addition: `WorkItemNode.table_html` (table id → its exact HTML in the description), in the shared schema and the regenerated types, carried to the diff entry as `tableHtml`. Route `PATCH /jobs/:id/diff/:localId/tables/:tableId`. A move takes the table's id and exact HTML out of one description and into another. It is versioned, persisted, and refused for written, excluded or missing targets, and for a description edited by hand. Undo is the move back: `tableMovedFrom` lets an item that already exists in Azure DevOps take back only its own table. UI: "Move to…" on each table in the item details, with Undo on the toast. Browser: moved Power's table to a requirement and undid it from the toast; the stored diff was exact both ways. Tests: 5 service tests, 3 panel tests and 1 ingestion test. |
| 2 | SSE pre-study | **Already bypassed.** The legacy rulebook pre-study (`/study`) is not run for SSE; PR #74 did this (`NewJobWizard`, `status: 'cancelled'`). The server also leaves the rulebook out of SSE jobs. Telemetry: no `study_file_rules*` prompt ran on any SSE file. What Start waits for on a tracker export is the **document study** (`study_document.v3`). It is not structure learning: it is the reading the acceptance-criteria proposals use in both modes, so it is kept. The structure reading of a tracker export makes 0 model calls. |
| 3 | Retry with validation feedback | **Done.** The one re-ask now carries the rejected answer's problem codes, as the application's own text from `read_structure_retry.v1.txt`, after the document's block. The budget is unchanged (1 re-ask), the validation is unchanged, and the model is unchanged. `PROMPT_VERSION` includes the retry file: `4841dd6b9031`. Before and after on qwen3.6:35b: **d4 Hebrew** failed every run before; now exact in 2/2 runs (2 calls each). **Workbook** (overlap) failed before; now read. **d10** failed fast before; now no answer within the 15-minute cap, so it is still not read and slower to fail. **TV twin** failed before; still fails explicitly (window 0, `overlapping_spans`) after about 30 minutes. d9 is a semantic miss, not a validation failure, so the re-ask does not apply and the result is unchanged. |
| 4 | Independent tables on one sheet | **Done.** The `.xlsx` reader splits a sheet into another table only on clear evidence: empty rows, then a heading row of its own (2 or more filled cells, all bold, different from the table above). The later table keeps the sheet's coordinates (its own id `t<sheet>_<n>`, its own identity offset, image anchors mapped to it) and has no caption, so the sheet is named once. An empty row alone never splits. Where the evidence is ambiguous (a bold heading row with no empty row before it), the table stays one, but rows the reading gives an item that start with their own heading row are written under that row, never under the other table's headings. Tests: split, no split, and rendering. |
| 5 | Document-level front matter | **Done.** Front matter stays document-level context; no item is invented for it. On a SSE job, a paragraph in no item that states an obligation (shall, must) is now its own `obligation_unaccounted` record. It blocks Write and is acknowledged paragraph by paragraph (`ACKNOWLEDGE_ONLY`), never with the generic "Mark handled" for unplaced text, which stays `text_unaccounted`. Legacy is unchanged. Only English obligation words are recognised. |
| 6 | Report reconciliation | **D2:** fixed overnight (wizard change and a test that fails without it); the defect log wrongly said "Open" and is corrected. **D6:** environmental (a fresh Chroma), not a code fix; the user saw it as the job warning `dedup_check_failed`. **Count:** 13 code defects fixed (D1–D5, D7–D14), plus D6 classified as environmental. **Tests:** the earlier 4,682 included the 52 accuracy tests (so 4,630 + 52). Overnight there were 4,644 + 52, the 14 tests added overnight. This morning there are 4,701 in one full run including accuracy. **D7 large nested:** see "Final validation". |

### Final validation (final working tree, morning)

| Check | Status | Result |
|---|---|---|
| Ingestion pytest, full, including `tests/accuracy` | Complete | 4,701 passed, 8 skipped, 3 xfailed, 0 failed. Ingestion code unchanged after this run. |
| Orchestrator jest, full | Complete | 3,017 passed (119 suites). In the run before, `backfill.controller.e2e-spec` timed out once in its 5 s app-boot hook while the ingestion suite ran in parallel; it passes 3/3 alone. Backfill code is untouched. |
| Frontend vitest, full | Complete | 3,367 passed (215 files) |
| Static checks | Complete | ruff clean; `tsc -b` (frontend) and `tsc -p tsconfig.build.json` (orchestrator) clean. **No lint script exists** in frontend or orchestrator; the earlier "lint clean" was a wrong reading of a piped exit code. |
| Schemas and generated types | Complete | `pnpm generate` leaves no diff (in sync) |
| Production build | Complete | `pnpm build` passes |
| Docker images | Complete | ingestion, orchestrator, pipeline-worker and frontend all build from the final tree |
| Legacy rollback golden E2E (`--baseline-only`) | Complete | Passed |
| SSE local E2E (browser, mocked ADO) | Complete | Overnight: full journey to a mock-ADO write with the payload checked. Morning, on the final images: table move and Undo, identity reconciliation (reuse, unreconciled, changed-since-written), duplicate skip shown. |
| Real-model regression (qwen3.6:35b) | Complete | d4 and the workbook are now read (retry feedback). d10 times out at 15 min. The TV twin and d7 large nested fail explicitly (`overlapping_spans`). d1–d3, d5, d6 and d8 are exact (overnight, unchanged since: only the retry path changed). d9 misses uncoded#2. |
| Production models (Opus, GPT-5) | **Untested** | Not available locally |
| XXE, zip bomb, encrypted files, Valkey memory exhaustion | **Untested** | |

- **Final versions:** engine default `candidate_c`; contract `structure-contract-2`; prompt version `4841dd6b9031`.
- **Ingestion defaults:** `STRUCTURE_READING_STORAGE_AUTHORIZED=false`, `STRUCTURE_READING_TTL_SECONDS=3600`, scope `[]` (all area paths).
- **Noted, not fixed (P2):** "Looks right — start job" is enabled before the structure reading finishes. Starting early is refused by the server with "Wait for it, or read the file again" (409), so nothing goes wrong. This dates from PR #74.

## Final report (overnight, historical)

> Historical. Superseded where it differs by "Release closure" and "Final validation" above: the test totals, the lint statement, the
> decisions (all decided) and the commit plan (by component, four commits).

### Executive summary
- **Overnight:** 14 defects were confirmed in the running application (browser and real model), each fixed with a regression test (D1–D14). One approved gap (E, table reassignment) needs a contract decision.
- **Most serious, all fixed:**
  - The v2 prompt broke reading (D1).
  - Tracker exports were reshaped and retitled, and blocked by a false finding (D3–D5).
  - A section's own text never reached Azure DevOps, and the proof check falsely reported every Candidate C job (D7).
  - AI Review dropped every captioned figure (D8).
  - A model answer could crash the preview with HTTP 500 (D11).
  - Workbook images were lost on both engines (D14).
- **Verified end to end in the browser on the isolated stack, mocked ADO:**
  - upload → model reading → preview → Standard and AI Review jobs → review → asset decisions → Write gate → Write to mock ADO;
  - the payload ADO received was checked.
- **Not verified:**
  - Production models.
  - Production infrastructure.
  - Real customer documents. None were used, as required.

### Changes made tonight (on top of the evening's F1–F7 work)

| Area | Files | Change |
|---|---|---|
| Prompt | `ingestion/app/prompts/read_structure.v1.txt` | The sections instruction is restored to v1's sentence, with `title` explained in its own sentence (D1). |
| Engine | `ingestion/app/structure/engine.py` | `validate()` reports `overlapping_spans` (two claims on one text, including a title inside a left-out range), so the answer is re-asked. An assembly conflict becomes `StructureReadFailed(placement_conflict)` (D11). |
| Adapter | `ingestion/app/structure/adapter.py` | A section's own text is its description (D7a). `SourceRef` carries `block_id` and `last_block_id` (D7b). |
| Integration | `ingestion/app/structure/integration.py` | `project_for_ado` never moves a stated row (D3). A summary never overwrites a section's own text (D7a). A document-captioned figure is never "decorative" (D8). `finalize_canonical` drops reverted structure-pass warnings (D9). An empty row fragment holds nothing (D13). |
| Legacy shared | `ingestion/app/leveling/rule_builder.py`, `requirement_titles.py`, `tree_proof.py` | `is_rule_built` also matches the canonical reading's explicit IDs (D3–D5). The title pass skips stated rows (D4). The proof counts section context as held (D7). |
| Readers | `ingestion/app/loaders/xls_loader.py`, `xlsx_loader.py`, `app/dispatch.py` | `.xls` carries bold, hidden rows and hidden sheets (D12). `.xlsx` sheet images become figures with sheet and cell anchors (D14). |
| Frontend | `frontend/src/pages/NewJobWizard.tsx`, `components/UnattachedAssets.tsx` | No legacy "left out" claim on Candidate C jobs (D2). Attach targets are named with their type (D10). |
| Tests and fixtures | `ingestion/tests/test_structure_format_parity.py`, `tests/fixtures/build_format_parity_fixtures.py`, `tests/fixtures/format_parity_*.xls`, `frontend/.../NewJobWizard.test.tsx`, `UnattachedAssets.test.tsx`, `shared/test-vectors/candidate-c-written-descriptions.json` | A regression test per defect, each confirmed to fail without its fix. The synthetic `.xls` fixtures are new. The vector was regenerated: the Power and Layout descriptions now carry their own text. |

- **No contract or schema change tonight.** The model answer schema is unchanged; only the prompt wording changed, so `engine_version` changes with the prompt hash.

### Final verification (after the last code change)

| Check | Result |
|---|---|
| Ingestion pytest | 4,644 passed, 8 skipped, 3 xfailed; plus `tests/accuracy`, 52 passed |
| Orchestrator jest | 3,011 passed (119 suites) |
| Frontend vitest | 3,364 passed (215 files) |
| Static checks | ruff clean; frontend `tsc -b` and lint clean |
| Build | `pnpm build` passes (orchestrator, frontend, mcp-ado-server) |
| Docker images | ingestion, orchestrator, pipeline-worker and frontend all build. Ingestion defaults: `candidate_c False 3600 [] structure-contract-2` |
| Golden E2E `--baseline-only` | Passed. This proves the explicit legacy rollback only. |
| Candidate C E2E | Done in the browser on the isolated stack with mocked ADO; see below. This is the Candidate C-specific end-to-end run. |

- **Final real-model sweep:** qwen3.6:35b on the final code, 2 runs each.
  - Exact and identical across runs: d1, d2, d3, d5, d6, d8.
  - d9: recall 0.75 (misses uncoded#2, the #52 pattern), the same in both runs.
  - d4 and d10: explicit schema failure in both runs.
  - Results match PR #74's v1 prompt document for document.
  - gemma4:26b: exact on d2 and d5; d1 fails with `start_not_found`. It reads the workbook validly, all 6 parents right, PW-2 not split.
  - TV twin on qwen: explicit failure, never a partial reading.
- **Timing of the last two engine changes:** they were made after the full suites ran: the left-out overlap check and its extension to whole titles and middle units. The structure, engine and eval suites (116 tests) were rerun after them.
- **Tests excluded:** none; none were skipped beyond the existing markers.
- **Flaky tests:** none seen tonight.

### Security
- Another user gets 404 on every route of a job: the job, its figure files, asset decisions and confirm.
- An asset decision on a missing or invalid target gets 404 or 400.
- Write bypasses fail:
  - Marking every item reviewed, then calling confirm directly, is refused with 409, naming the blockers (`asset_unresolved`, `text_unaccounted`, `duplicate_skip_unapproved`).
  - Marking the asset warning handled does not clear the asset gate.
- Prompt injection: a paragraph telling the model to drop every requirement was ignored by qwen (both requirements kept).
- Not tested tonight:
  - XXE, zip bombs, macros, external links and encrypted files. These are shared reader behaviour; the existing loader tests cover corrupted and unreadable `.xls`.
  - Valkey memory exhaustion.

### Production handoff
1. **Activation.** With the defaults, every job is refused until an operator sets `STRUCTURE_READING_STORAGE_AUTHORIZED=true`. The alternative is `STRUCTURE_ENGINE=legacy` (explicit rollback). Then restart ingestion. Sessions live in the existing Valkey for `STRUCTURE_READING_TTL_SECONDS` (3600).
2. **Rollback.** Set `STRUCTURE_ENGINE=legacy` and restart ingestion. Jobs that already took a reading still build from it, and readings expire within the TTL.
3. **Production-model qualification.** Before authorised Preview, run on the Opus and GPT-5 families, from an ingestion pod:
   - D1–D10, `--runs 3`;
   - the TV twin and `d7_large_nested` window run.

   The commands are in `experiments/structure_eval/PROBE.md`. Do the TV twin first: locally it ended in an explicit failure (`placement_conflict`, later `overlapping_spans`). Check #52 (D9/D10) on both families.
4. **First authorised Preview.** One small Word document with headings and coded requirements; one tracker export (CSV or XLSX); one customer workbook. Compare each preview's counts with the source, then run a Standard job and dry-run diff only.
5. **PR #74 checks.** They still apply and can run in the same window: storage authorisation, the browser checklist, and TV-twin #52.
6. **Existing jobs.** Jobs made before this branch build as before. Readings stored under contract 1 are refused at submit, and the user reads the file again. Candidate C jobs from before have no asset relevance field, so every listed asset blocks Write until decided.

### Decisions for the owner (historical: all decided on the morning of 2026-12-02; see "Release closure")
1. **E, table reassignment:** approve a contract addition (each node's rendered table HTML by table ID) and a move route.
2. **The pre-study:** it calls the model for every file and Start waits for it, including tracker exports that Candidate C reads by code. Keep it, or skip it on Candidate C jobs?
3. **Retry with feedback:** the local models answer deterministically, so the one re-ask repeats the same invalid answer. Adding the problem codes to the re-ask would rescue some readings. It is a prompt and interface change and needs production requalification.
4. **Multi-region sheets:** one sheet holding a requirement table and a parameter table is one table, so parameter rows are written under the requirement table's header. No value is lost. Splitting by blank rows is a reader enhancement.
5. **Document-level text** (front matter the reading gives no section) is reported as `text_unaccounted` and can be marked handled. It is not written anywhere.

### Proposed commits (historical: replaced by the four commits by component)

| # | Title | Contents |
|---|---|---|
| 1 | Candidate C format parity: tracker exports, written tables, asset ownership and reader evidence | The evening's ingestion and shared-schema work |
| 2 | Candidate C asset resolution and Write gate, preview asset summary | The evening's orchestrator and frontend work |
| 3 | Candidate C stabilization: prompt, explicit failures, stated rows, section text, sheet images | Tonight's fixes D1–D14, with tests and fixtures |
| 4 | Docs: Candidate C format parity and overnight stabilization | The handoff doc and this report |

Exclude `.certs` (a local link) from every commit.

## Validation environment

An isolated local stack, compose project `req2ado-stab`, is built from this worktree. It does not touch the owner's running `req2ado` stack, which talks to real Azure DevOps.

| Service | Host port |
|---|---|
| Frontend | 14182 |
| Orchestrator | 13101 |
| Ingestion | 18110 |
| mcp-ado-server | 14200, `ADO_BACKEND=mock` |
| Postgres | 15433 |
| Valkey/Redis | 16380 |
| Chroma | 18002 |
| Fake ADO identity (sign-in only, node stub) | 14202 |

Configuration:
- Ingestion runs with `STRUCTURE_ENGINE=candidate_c` and `STRUCTURE_READING_STORAGE_AUTHORIZED=true`. This is local test storage only.
- The env and override files live in the session scratchpad, outside the repository.
- Local-only links:
  - `.certs`, linked to the other worktree's bundle. It is untracked and must not be committed.
  - `docker-compose.override.yml`. It is git-ignored.
- Models go through local Open WebUI (Ollama): qwen3.6:35b, gemma4:26b, gemma4:e4b (vision), devstral-small-2:24b and qwen3:4b. The production models (Claude Opus family, GPT-5 family) are **not** available locally, so production-model qualification stays outstanding.

## Iteration log

### 1
- The baseline is preserved: 36 changed paths, uncommitted.
- Built and started the isolated stack. Sign-in goes through the fake ADO identity stub, and the model connection is saved via the API; the key is never printed.
- **Real-model smoke (qwen3.6:35b through the orchestrator `/llm/chat` route):** d8 exact; d1 **failed** (`schema:unknown_parent`, the same answer twice).

## Defects

| # | Pri | Defect | Root cause | Status |
|---|---|---|---|---|
| D1 | P0 | The contract v2 prompt makes qwen drop container headings (level-1 headings that hold only sections) while still using them as parents, so d1 fails with `unknown_parent` and the retry repeats the same answer. PR #74's v1 prompt reads d1 exactly. | The sections instruction was rewritten into one long sentence that buries "every section title". Isolated on the real model: v1 prompt + v2 schema is exact, and v2 prompt + v1 schema scores section recall 0.6. | Fixed (prompt A1): the v1 sections sentence is kept whole, followed by a separate sentence on `title`. qwen: exact on d1, d2, d3, d5, d6 and d8; d4 under investigation. |
| D2 | P0 | The wizard (steps 1 and 2) says "Left out, not requirements: Antennas" for the tracker CSV, but the Candidate C job creates Antennas. | The left-out notice comes from the legacy baseline tree built for the preview (`orchestrator/.../document-preview.ts`), not from the canonical reading the job takes. | Fixed: on a Candidate C job the wizard no longer shows the legacy left-out claim (`NewJobWizard.tsx`, `previewLeftOut`). A regression test fails without the fix. Browser: the claim is gone on steps 1 and 2. |
| D3 | P0 | Tracker CSV job: a stated Requirement directly under an Epic ("Link budget" under "Communication") was moved under a synthetic bridge Feature, so Azure DevOps would not receive the file's tree. | `integration.project_for_ado` ran `ensure_ladder` over every node; legacy (`tree_rules.apply_tree_rules`) excludes rows a table states. The existing test missed it because it checked canonical parents and skipped mapping artifacts. | Fixed: stated rows are left out of the repair scope through the shared `is_rule_built` predicate, which now also matches the explicit IDs `c_x<t>_<row>`. Covered by a test on what Azure DevOps receives. |
| D4 | P0 | Tracker CSV job (Standard): the file's titles were rewritten by the model ("Voltage" became "PSU delivers 28 V DC"). | The adapter marks every node `verbatim`, and `write_requirement_titles` targets every verbatim Requirement. Legacy rule-built rows are not verbatim. | Fixed: the title pass skips `is_rule_built` rows; shortened titles (R6) are still written. Tested. |
| D5 | P0 | Tracker CSV job: `rulebook_mismatch` ("12 items differ … missing"), a Write-blocking "fix" finding that is false. | `verify_tree_against_rules` looked rows up by legacy IDs only (`r<t>_<k>`). | Fixed: it falls back to the canonical reading's explicit IDs. Tested. |
| D6 | P2 | 8 of 13 duplicate checks failed on the tracker job (`dedup_check_failed`). | Environmental: the first job on a fresh stack has no KB collection yet (Chroma answers 400). It did not recur on the next job. | **Not a code fix.** Classified as environmental. The failure was visible to the user as the job warning `dedup_check_failed` ("8 of 13 duplicate checks could not run"). |
| D7 | P0 | Asset doc: a section's own paragraphs ("Operating limits are listed below.") were in no written description, so Azure DevOps never received them. The job reported `text_unaccounted` ("their text would not be written") for 6 paragraphs, 4 of them requirement paragraphs that *were* written. | (a) The adapter wrote only a section's title, not its context (legacy wrote section introductions). (b) Candidate C `SourceRef`s had no `block_id`/`last_block_id`, so the proof check could not tie any block to its item: a false positive on every Candidate C job. | Fixed: (a) a section's own text blocks (context, without figure or unsupported placeholders) form its description, and an AI summary of such a section is proposed as a suggestion instead of overwriting it; (b) refs carry their first and last block (statement, notes, trace), and the proof counts section context as held. The shared vector was regenerated; only the Power and Layout descriptions changed. Tested. |
| D8 | P0 | AI Review (local vision gemma4:e4b) judged all three images "decorative", so **no figure would be uploaded**, including "Figure 1: PSU wiring" and "Figure 2: Board layout", which carry the document's own captions, one of them referenced by a requirement. Standard attached them. The reviewer cannot see or reverse this (decorative figures are hidden from the item view). | `_attach_figure` trusted `caption_status == "insignificant"` over the document's caption label; in AI Review, vision replaces the block's caption line with `none`. | Fixed: a figure with its own caption label in the document is never marked insignificant (it attaches and, if unattached, is "uncertain", so it blocks Write until decided). Uncaptioned images judged decorative stay out as before. Tested. |
| D9 | P1 | AI Review warnings described structure changes the reading had put back: Layout "left out", 3 roots "grouped under a new Epic", and bridge Features reported twice. | Legacy structure passes run on canonical nodes in AI Review; `finalize_canonical` restores the structure but kept their warnings. | Fixed: `finalize_canonical` drops those passes' structure warnings; `project_for_ado` reports its own. Tested. |

| D10 | P2 | Asset panel: the "Attach to" list showed "Power" twice (the Epic and its bridge Feature), so the reviewer could not tell them apart. | Options showed titles only. | Fixed: options and the decision line name the type, e.g. "Power (Epic)". Tested. |
| D11 | P0 | Workbook preview crashed with HTTP 500 (qwen). | The model attached a "note" that repeats its owner's statement; every place was found, so `validate()` passed, and `assemble()`'s exactly-once assertion raised out of the endpoint. | Fixed: `validate()` reports `overlapping_spans`, so the answer is re-asked under the existing bounded retry, then fails explicitly. Any remaining assembly conflict becomes `StructureReadFailed(placement_conflict)`, a 422 shown in the wizard as "could not be read. Nothing was kept." Tested. Browser: the explicit failure is shown, and Start is refused by the server (409), with no legacy fallback. |
| D12 | P1 | Real `.xls` workbooks lost structure evidence: bold rows, hidden rows and hidden sheets were not marked, so hidden content was read as ordinary. | `xls_loader` converts through `.xlsx` but copied only values, merges and the frozen header. | Fixed: bold, hidden rows and sheet visibility are carried into the conversion. Real synthetic `.xls` fixtures were added (written by xlwt from the `.xlsx` fixtures). The XLS units equal the XLSX units exactly, and the XLS tracker export is read by code exactly like the CSV. Tested. |
| D13 | P2 | gemma's workbook reading: the "Battery" section's description held a table made of the header and its own title row. | The empty remainder of a category row (section title in its first cell) counted as a row the section "holds". | Fixed: a held fragment with no text holds nothing. Tested. |

| D14 | P0 | Pictures placed on an `.xlsx` sheet were not read at all, on both engines: lost without a word. | `xlsx_loader` never looked at the sheet images. | Fixed: each image becomes a figure of its sheet's table, with `table_id`/`table_row` from its anchor cell and a name of sheet and cell ("Power D2"). The bytes go through the same capture (storage, vision) as other loaders, in figure order. Candidate C places it where its row belongs; an image on no item's row is listed for a decision. Tested; browser: 3 images stored, PW-1 owns its row's images, the heading-row image waits for a decision. Old `.xls` images are still not read (xlrd cannot): a shared limitation. |
| E | P1 | Reassigning a table that was attached automatically is not possible (figures can be moved). | The diff entry holds a table only as HTML merged into its description, with no map from table ID to HTML, so the orchestrator cannot take one table out cleanly. | Done in the morning (Release closure, decision 1). (Historical: this row first read "Needs owner approval".) |

## Real-model results (local Open WebUI; overnight, historical: retry-feedback results are in "Release closure")

qwen3.6:35b, routed by the orchestrator `/llm/chat` with the user's connection. The router does not report which model actually answered.

| Doc | v1 prompt (PR #74) | v2 prompt A1 (this branch) |
|---|---|---|
| d1 uncoded | exact | exact |
| d2 hierarchy | exact | exact |
| d3 tables | exact | exact |
| d4 Hebrew | fails: `start_not_found` | fails: `start_not_found`, `attachment_not_found` |
| d5 multi | exact | exact |
| d6 file-2 shape | exact | exact |
| d8 heading coded | exact | exact |
| d9 uncoded after trace | R 0.75, misses uncoded#2 | R 0.75, misses uncoded#2 |
| d10 dense trace | fails: `attachment_not_found` | fails: `attachment_not_found` |

- **Calls:** 1 per document, plus 1 retry on a failure.
- **Retry behaviour:** the retry repeated the same answer every time. The local model answers deterministically at these settings, so a re-ask without feedback cannot help it.
- **Speed:** 6–33 s per document.
- **d4, d10 (shared with v1):** model limitations. The model copies Hebrew or attachment words that do not match the source.
- **d9:** reproduces the open TV-twin #52 pattern on qwen. An uncoded obligation right after a trace line is missed.

Production models (Opus, GPT-5) are not available locally.

## Browser workflows run
- Sign-in with the mock ADO.
- Upload `tracker_export.csv`. The wizard read it with **0 model calls**, per the ingestion log line "0 model call(s), 1 table(s) read by code". The preview showed 7 sections and 5 requirements.
- Started a Standard job. The diff was ready with 13 items, which exposed D3, D4 and D5.
