# Consolidated readiness report: intake → processing → review → write, 2026-12-14

Scope: plan `spicy-launching-stardust` (S0–S8) and the owner's ten verification tasks of 2026-12-14. Nothing is committed, pushed, deployed
or written to a live Azure DevOps / TFS. All runs are local, on synthetic or approved test fixtures. The real-model runs use the authorized
local model, **qwen3.6:35b** (Ollama, qwen35moe, 36B, Q4_K_M, digest `07d35212…`), one call at a time (`LLM_SERVER_CONCURRENCY=1`,
`SURVEY_STUDY_CONCURRENCY=1`). The app's chat calls are forwarded to raw Ollama by the acceptance stub, which records every request and
answer. Azure DevOps is the mock backend behind a recording proxy.

Revision: every run is HEAD `92a38b72` plus the uncommitted working tree. Each run's exact diff is saved next to its output
(`<run>.rev/diff.patch`), e.g. r4 = diff md5 `3520e3b7…`, r5 = see below.

## Decision

**NO-GO for a production release at 14:30 today.** On the final code, the real local model reads the 200- and 240-requirement files, the customer-shaped file and every sample format to the exact truth, and the customer write path is verified against the mock Azure DevOps. The remaining gaps are outside today's authorization or need more time than is left:

1. **The production model route is not verified.** Every real-model result here is qwen3.6:35b on local Ollama. Production uses the
   LiteLLM / Open WebUI proxy with Claude/GPT-class models. These runs show that the engine and its new safety rules work with a real model's
   answers, not how the production models answer. Authorization for this run excluded external providers and production access.
2. **Nine deterministic correction rules and a write-identity change landed between 11:00 and 13:00 today.** Each one is tested, and
   each was triggered by a captured real-model failure. Together they change how every engine reading is assembled and how written items
   are found again. On the final code they have one fresh real-model pass (r5) plus replays of four captured readings, and no soak.
3. **No write to a real Azure DevOps / TFS** (not authorized). Every write result is against the mock. The earlier condition still
   holds: a target TFS preflight plus one isolated write test before release.

Deadline risk: reported now. None of the three can be closed before 14:30 within today's authorization.

## BLOCKER (found today, fixed today; the fixes are what needs the owner's acceptance)

| # | Finding | Evidence | Fix | Verified by |
|---|---|---|---|---|
| B1 | **An interrupted write, retried, silently lost a requirement and reported success.** | Customer-shaped scenario, faults on: 30 of 31 items written, MEC-011 never created, job `succeeded`. Same run without faults: 31 of 31. | Root cause: an engine item's position identity was offsets *within its own unit*, so items at the same offsets of different paragraphs or rows collided (6 pairs in the customer file). On retry, the write-time re-check took MEC-011 for MEC-080's item #25. **(a)** Ingestion: only the items whose identity collides get their unit added. Every other item keeps its identity, so items written before still match on a re-upload. **(b)** Orchestrator: the re-check never links an entry to an item this job created, and never trusts an identity that two diff entries share. | `test_structure_adapter.py` (2 new), `jobs.service.spec.ts` (2 new); customer scenario with both faults: 31/31, read-back exact, no orphan item in the area path, duplicate approval refused (409). |
| B2 | **The 200-requirement DOCX failed on the real model** (`section_unit_outside_window`, part 5, both tries). | r2: failed at about 11 min, twice. | A section listed again under a new key, titled on the heading of a section still open from an earlier part, is that section; it is dropped and references are remapped. | 3 tests; r3 and r4 read the file to the end. |
| B3 | **The 240-requirement recovery fixture failed on the real model** (`overlap_unresolved`, part 10). | r2: a heading both titled by a section and listed as left out, both tries. | A heading a section titles whole is the section's; only that unit leaves the left-out range. Paragraphs are not touched. | 3 tests; r3 and r4: 240/240. |
| B4 | **Real-model hierarchy wrong on both large files.** 200-requirement file: 9 Epics, 6 generated Features, 3.1–3.4 as top-level Epics, 2.3 and 4.2 missing, then 14 requirements under their chapter instead of 1.3 / 3.3. 240-requirement file: chapter 10 titled on its intro paragraph; 8 requirements of chapter 7 under a generated document Epic. All requirements were present every time; the places were wrong. | r3, r4, with every model answer captured. | Six rules, each from a captured answer. (1) A heading of this part given an open key is a new section, not a copy. (2) A leveled heading nothing claims is a section again; a Title, or a heading before the first section, is not. (3) Numbering also moves a section *down* ("3.1" read at top level goes under "3"). (4) A requirement is in the innermost section open at its place, including one left with no section. (5) A section titled on the paragraph right after a free leveled heading is titled on that heading. (6) With rule 4, the requirements of a chapter dropped as a copy return to it. Rules 1–6 apply only when every section is titled on a leveled heading; documents without levels and stated tables are untouched. | 13 tests. All four captured real-model readings (Large_Review r3 and r4, Large_Parts r3 and r4) replay through the final engine to the exact truth: every requirement under its own Feature / chapter, nothing missing or generated. Fresh real-model confirmation on the final engine: r5. |
| B7 | **Markdown titles kept the bold ID** ("**PWR-01** The unit shall …"). | r4, Sample_Markdown.md. | The leading Customer ID is stripped with its own emphasis (`**`, `__`, `*`, `_`); an ID elsewhere in the text is kept. | 1 test (4 cases); r5. |
| B5 | **CSV/XLSX `placement_conflict`**: a Section column could not build the hierarchy. | Earlier today. | The identifier claim stops at a section title in the same unit. Provenance and overlap protection kept; validation not disabled. | `test_sheet_section_column.py` (9: repeated / blank / merged sections, several sheets, repeated headers, no Section column, rows before any section, overlap still refused, 1500 rows); real model CSV/XLSX below. |
| B6 | **Area-path race**: a destination change landing while the duplicate check ran could write the old check's results. | Earlier today. | The change is refused atomically once the duplicate check has started (`area_path_too_late`). The final write is conditional on the area path and fails safely as `destination_changed`. | `jobs.service.spec.ts`, `pipeline.worker.spec.ts` race tests; customer scenario changes the parent mid-run and reads back. |

## REGRESSION

None open. Two were introduced today and fixed before this report:

- Ingestion schema conformance: the new `discipline` field was missing from `shared/schemas/work-item-tree.schema.json`. 22 tests failed;
  added to the schema and generated types; 25/25 pass.
- Eight `pipeline.worker` assertions predated the area-path guard on the final write. They were updated to the new contract; the guard
  is the intended change.

## VERIFIED

### Real-model runs (qwen3.6:35b, actual Start → Review path, one job at a time)

Times in seconds. "Tree + checks" is the AI review part after the reading (pre-study, study, tree, duplicate check).

| Run | File | Result | Queue | Parse | Structure | Tree + checks | Total | Calls (structure) | Expected → actual | Missing / dup / invented / no-ID |
|---|---|---|---|---|---|---|---|---|---|---|
| r2 (10:47 code) | Large_Review (200) | **failed** `structure_read_failed` part 5, both tries | | | | | ≈670 | 6 | — | — |
| r2 | Large_Parts (240) | **failed** `overlap_unresolved` part 10, both tries | | | | | ≈1100 | 11 | — | — |
| r2 | Sample_Text.txt | review, truth OK | | | 11.9 | | 36.5 | 1 | 2 Epics, 4 req | 0 / 0 / 0 / 0 |
| r3 (11:18 code) | Large_Review | review, **hierarchy wrong** (B4) | 0.3 | 18.9 | 658 | 160 | 837 | 8 (7 parts, 1 retry) | 5 E / 20 F / 200 → 9 E / 14+6 gen F / 200 | 0 / 0 / 0 / 0 |
| r3 | Large_Parts | review, truth OK | 0 | 61.6 | 936 | 318 | 1316 | 13 (11 parts) | 12 chapters / 240 → 12 / 240 | 0 / 0 / 0 / 0 |
| r3 | Mechanical_Requirements (customer) | review, truth OK¹ | 0 | 17.8 | 56.6 | 29.8 | 104 | 1 | 1 E / 11 F / 19 → 1 / 11 / 19, 0 generated | 0 / 0 / 0 / 0 |
| r4 (final code, before rule 4) | Large_Review | review; 14 requirements under their chapter (B4 rule 4) | 0.3 | 27.2 | 708 | 151 | 886 | 10 (8 parts) | 5 / 20 / 200 → 5 / 20+2 gen / 200 | 0 / 0 / 0 / 0 |
| r4 | Large_Parts | review; chapter 10 titled on its intro paragraph; SUB7-013…020 under a generated document Epic (B4 rules 5, 6) | 0 | 56.6 | 932 | 286 | 1275 | 11 | 12 / 240 → 12 (+1 doc Epic) / 240 | 0 / 0 / 0 / 0 |
| r4 | Mechanical_Requirements | review, truth OK | 0 | 15.7 | 54.1 | 28.2 | 98 | 1 | 1 / 11 / 19 → 1 / 11 / 19 | 0 / 0 / 0 / 0 |
| r4 | Sample_Text.txt | review, truth OK | 0 | 9.8 | 10.4 | 7.5 | 27.7 | 1 | 2 chapters / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Table.csv | review, truth OK | 0 | 19.8 | 10.0 | 5.0 | 34.8 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Sheet.xlsx | review, truth OK | 0 | 13.4 | 9.0 | 0.1 | 22.5 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Word.docx | review, truth OK | 0 | 9.3 | 10.0 | 4.4 | 23.7 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Markdown.md | review; 2 titles kept "**PWR-01**" (B7) | 0 | 8.6 | 11.1 | 7.2 | 26.8 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Pdf.pdf | review, truth OK | 0 | 11.2 | 11.4 | 0.1 | 22.7 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Rich.rtf | review, truth OK | 0 | 0.1 | 10.6 | 0.1 | 10.8 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Slides.pptx | review, truth OK | 0 | 0.1 | 10.4 | 0.0 | 10.5 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| r4 | Sample_Scan.png | review, truth OK | 0 | 0.6 | 10.1 | 0.1 | 10.7 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |
| **r5 (final code, diff md5 `2bf53ce8…`)** | Large_Review (200) | **review, truth OK**, each requirement under its own Feature | 0.3 | 18.1 | 561 | 141 | 721 | 7 (7 parts, 0 re-asks) | 5 / 20 / 200 → 5 / 20 / 200, 0 generated | 0 / 0 / 0 / 0 |
| r5 | Large_Parts (240) | **review, truth OK**, each requirement in its own chapter | 0 | 58.8 | 924 | 226 | 1209 | 11 (11 parts, 0 re-asks) | 12 / 240 → 12 / 240 (12 bridge Features: the file has no Feature level) | 0 / 0 / 0 / 0 |
| r5 | Mechanical_Requirements (customer) | **review, truth OK** (per-requirement Feature checked) | 0 | 20.4 | 56.6 | 28.8 | 106 | 1 | 1 / 11 / 19 → 1 / 11 / 19, 0 generated | 0 / 0 / 0 / 0 |
| r5 | Sample_Markdown.md | **review, truth OK**, titles clean | 0 | 13.5 | 13.9 | 8.8 | 36 | 1 | 2 / 4 → 2 / 4 | 0 / 0 / 0 / 0 |

¹ The harness flagged "MIL-DTL-38999" (a standard the statement cites) as a code in the title. The check was narrowed to the item's own ID
or a leading code; the statement is correct.

Recovery attempts: none needed in r3–r5 (attempt 1 every time). Within a reading the engine asked again 1–2 times per file
(`overlapping_spans`) and resolved in code what is certain ("section titled with requirement text", "re-declared sections dropped",
"headings kept as new sections"); each is logged, text-free.

### Browser destination / parent workflow (mock Azure DevOps, isolated stack)

Customer-shaped scenario, all checks pass (final integrated run and `stub-r10`):

- Filename suggestion; title-word search (new `match: 'words'`); a same-title Epic in another area path is not offered.
- A wrong-type item and a deleted ID are refused.
- The sibling Epic chosen at setup is changed to the subsystem Epic while the job runs; the file is not read again; identity and ancestry
  are shown.
- No write before approval (the proxy saw 0 writes).
- Write interrupted twice (ADO 502 on a create, lost response on a link), then finished: 31/31 items, every requirement under its Feature,
  one area path, siblings and decoy untouched. ADO holds no item the job did not record. A duplicate approval is refused (409).
- No horizontal overflow at 1440 / 768 / 375.

### Formats

| Format | Accepted | Extracted | Structure | Requirements | Review usable | Output verified (mock write) |
|---|---|---|---|---|---|---|
| docx | yes | yes | real model: truth OK (r4); large files and customer file in the tables above | 4/4 | yes | yes (mock write, customer file 31/31) |
| pdf, rtf, pptx, png | yes | yes | real model: truth OK (r4); stub: pass | 4/4 | yes | stub write path only |
| md | yes | yes | real model: requirements right, titles kept the bold ID (B7, fixed; r5) | 4/4 | yes | stub write path only |
| jpg, tiff | yes | yes (Tesseract) | stub: pass; not run on the real model (same reader as png) | 4/4 (stub) | yes | stub write path only |
| txt | yes | yes | real model: truth OK (r2, r4). Only the stub is limited (one requirement per paragraph unit). | 4/4 real; 2/4 stub | yes | — |
| csv | yes | yes | real model: truth OK (r4); stub pass | 4/4 | yes | — |
| xlsx | yes | yes | real model: truth OK (r4); stub pass | 4/4 | yes | — |
| doc | yes | yes (LibreOffice 25.2 in the ingestion image) | stub pass | 4/4 | yes | — |
| xls | yes | yes (xlrd in the image) | stub pass | 4/4 | yes | — |

`.doc` / `.xls` ran in the existing `req2ado-ingestion:latest` image with the current source mounted (same `pyproject.toml`); nothing was
installed on the host. A first `.doc` failed because my fixture was broken: LibreOffice's own docx→doc export flattens a python-docx table.
The repo's `tv_twin_spec.doc` keeps all 4 tables, and a fixture made through odt passes.

### Other

- **Generated Features:** created only where requirements sit directly under an Epic (the hierarchy rule). The customer file and the
  200-requirement file need none. Generated Features are marked "Generated" in the tree with a tooltip, and the write confirmation names
  how many. Tests cover explicit and ambiguous structures (3 in `test_hierarchy_rules.py`, plus DiffTree / JobDetail).
- **Requirement Type / Discipline** columns are read from the file and carried to the write.
- **Failure status:** the step bar says "File read" and "Sections", so a structure failure no longer shows "Parse ✗". `destination_changed`
  names the operation and its recovery.
- **Durable Start, retry, reload:** jobLifecycle passes with the documented stub pacing: forced failure at part 3 of 6, named; Retry →
  attempt 2 → 240 requirements; reload mid-reading shows progress in the first frame; same intake key returns the same job.
- **Prisma client:** `orchestrator/node_modules/@prisma/client` resolves into the `req2ado-wt-pdf-structure` pnpm store. Its generated
  schema is identical to this checkout's. The Dockerfile runs its own `prisma generate`, so images are unaffected. Not modified.

### Tests (final source)

- Orchestrator: 3104 tests. 3103 passed in the full run; `openwebui.file-signal.spec.ts` (abort timing, not touched today) failed under
  real-model load and passes alone 5/5. `tsc` clean.
- Frontend: 3449 / 3449, `tsc` clean. MCP server: 134 / 134. Shared types: 5 / 5.
- Ingestion (final engine): 4818 passed, 8 skipped, 3 xfailed. `test_study_runner.py::test_a_breaker_stop_logs_its_statistics`
  (log timing, not touched today) failed once under real-model load and passes alone.
- Acceptance, final integrated stub run on the final code (`final-stub2`, paced): roundTrip, idSearch, operatorProxy, keyboardAx,
  reviewToWrite and customerShaped passed. wizardFormats 11/12 (txt: stub limit; real model 4/4). `launch` drives the setup-reading flow
  that S5 retired (README) and is not part of the gate. jobLifecycle passed at 11:52. At 12:40, under load, one check failed: the first
  frame after a reload said "Waiting for the model" for 0.14 s before "part 3 of 6" (DEFERRED, Low). verifyFixes: two scoring checks
  fail after other scenarios (DEFERRED, rescore).

## Scale: hundreds or thousands of requirements

Measured on qwen3.6:35b (local, one call at a time): a part is about 26–40 units (about 4–5k characters), and each part's call takes
60–100 s. Structure time grows linearly: 200 requirements took 561–708 s (7–8 parts), 240 took 924–936 s (11 parts). After the
reading, tree building and checks take another 140–320 s.

- **Hundreds of requirements: workable.** Expect 10–25 minutes per document on this model. The job runs in the background with progress
  and a named failure part. Today's rules make the result exact on both large fixtures.
- **Thousands of requirements: not operationally suitable as built.** Extrapolated, 2000 requirements is about 90 parts, roughly 1.5–2.5
  hours of sequential calls on this model. The parts cannot run in parallel: each part is given the sections left open by the one
  before. A reading is all or nothing (owner decision D1: the reading is never stored), so one part that fails twice near the end
  re-reads the whole document on Retry. Each extra part is another chance of a two-try failure. A worker killed mid-run holds the job
  for up to 30 minutes. Production-class models are likely faster per part, but none was measured here.
- **What would make it suitable** (owner decisions, not started): keep the finished parts of an attempt in the job for the retry only
  (a change to D1); read independent top-level chapters in parallel once their boundaries are known from heading levels; a shorter
  stall lock for the pipeline worker.

## FINISHING MODE (13:00–13:50): fixes, verification, deployment

### Fixes

| ID | Fix | Tests |
|---|---|---|
| P0-1 | **No silent duplicates from ambiguous earlier writes.** Before the first write of a job, every selected item whose old position identity was shared by more than one item is looked up in the earlier-write records. If any was written before, the write is refused with 409 `ambiguous_earlier_write`, which lists the item IDs and their Azure DevOps work items and says what to do. If the check itself fails, the write is refused with `earlier_write_unchecked`. Nothing is written in either case. | 3 (refuse, no hit proceeds, check failure refuses) |
| P0-2 | **Rescore without quality categories.** A checklist with only the "is a requirement" check is refused with 422 `no_quality_categories` *before* any model call, and also when the scorer returns no quality category. The item and its last score are unchanged. The panel shows the server's reason instead of a generic failure. A score that is missing for any other reason stays a 502. | 2 |
| P0-3 | **Real-model customer reading failed with 422** (`overlap_unresolved`, part 2, retry). On its retry the model wrote the open section `w0.sec_4` without the prefix the engine gives it (`sec_4`), titled on the 4.6 heading. The prefix is the engine's own namespace, so a bare key now names the one open section that has it (when two open sections share it, it is left for the validator). | 2; captured answers replay to the exact tree |
| P1-4 | "Not needed" (and Attach / Undo) on another row are shown as unavailable while a decision saves, instead of a click being silently dropped. | 1 (fails without the fix) |
| P1-5 | Toasts sit above the docked approve bar at its measured height (`--dock-h`), at every width. | updated |
| P1-6 | **DEFERRED.** The first-frame "Waiting for the model" after a reload is a replay-ordering race. A fix was not safe in the time left. | |
| config | The Helm values comment for `STRUCTURE_ENGINE` named the wrong earlier value. It now says `"candidate_c"`. Comment only. | |

### P0-3: customer-shaped DOCX, real local model, Review → mock write → read-back

Run `real-cust2` at 13:28–13:31: qwen3.6:35b, `CUSTOMER_FAULTS` on, final source, rebuilt orchestrator and frontend. **26 / 26 checks passed.**
- Review matches the truth: 1 Epic, 11 source Features (0 generated), 19 requirements with exact IDs, none missing or duplicated.
- Read-back: the Epic under the subsystem Epic, the 11 Features under it, and every requirement once, with its exact ID, under its Feature. That is **31 items**, with no orphan creations, Requirement Type and Discipline as stated, one area path and the decoy untouched.
- The interrupted write finishes on retry, a duplicate approval creates nothing, and the file was read once.
- The live log shows the new rule at work: `dropped sections re-declared from earlier parts: sec_4`.

### Build and test results (final source)

| Check | Result |
|---|---|
| Orchestrator jest (full) | 3109 / 3109 passed. An earlier run that overlapped the model run had 4 timing failures in one suite; the rerun was clean. |
| Orchestrator `tsc -p tsconfig.build.json` / build to `dist/next2` | clean / built |
| Frontend vitest (full) | 3449 / 3450 passed. The one failure (`Settings` Open WebUI row) passes alone (41 / 41); the file is unchanged today: a timing flake under load. |
| Frontend `tsc --noEmit`, `vite build` | clean / built |
| Ingestion pytest (full) | 4821 passed, 8 skipped, 3 xfailed (after the P0-3 fix) |
| Model-integration contract tests | orchestrator 383 / 383 (16 suites), ingestion 277 passed |
| Prisma migrations | one new migration, `20261214090000_durable_start`, after `20261213110000_add_job_parent_work_item_id`. It only adds things: nullable or defaulted columns, a unique index on (`userId`, `intakeKey`) where `intakeKey` is NULL for old rows, and a new table `JobPhase`. |

### Claude / GPT compatibility (Open WebUI / LiteLLM)

| | Claude | GPT |
|---|---|---|
| Code compatibility | No change today to the endpoint, auth, model discovery or selection, request/response shape, JSON-schema output or streaming. Today's LLM changes (server limiter, call IDs, structure rung timeout ending in 504) are provider-neutral; Qwen appears only in comments. | Same |
| Contract tests | Fake-proxy and Open WebUI contract suites with Claude-family capability fixtures: pass (within the 383 / 277 above) | Same, with GPT-family fixtures: pass |
| Actual endpoint | **Not verified.** No authorized endpoint is configured in this workspace, and calling one was outside today's authorization. | **Not verified**, same reason |
| Regressions | None confirmed. Risk: the server limiter starts at 1 concurrent call per model server and grows by measurement (slow start), so the first minutes of a job are more serial than before on a fast route. Earlier approved design; ceiling 16 when `LLM_SERVER_CONCURRENCY=0`. | Same |

### Deployment (isolated acceptance)

1. Build the orchestrator, ingestion and frontend images from this working tree, from the root `docker-compose.yml` (or the release pipeline once committed). The mcp-ado-server is unchanged.
2. Migrations run before the new orchestrator serves (the existing migrate step). Order: `…_add_job_parent_work_item_id` → `20261214090000_durable_start`.
3. Config to check: `STRUCTURE_ENGINE=sse` (`candidate_c` is still accepted); `STRUCTURE_READING_STORAGE_AUTHORIZED` stays `false` unless preview storage is authorized (since the 13:45 decoupling, SSE jobs read the structure themselves and run with it `false`; only a stored preview reading and its claim are refused); `LLM_SERVER_CONCURRENCY` (0 = measured, ceiling 16; set a number to cap); Redis must be reachable (learned limit, call registry).
4. Smoke test: one small DOCX through Review → write in an isolated area path, then read back; Rescore one item; check `/llm/calls/:id` answers.

**Rollback:** redeploy the previous image tags (Helm rollback to the previous revision). No down-migration is needed: older code ignores the new columns and `JobPhase`. Jobs created by the new version that are still mid-flight should be cancelled first. Engine rollback without a redeploy: `STRUCTURE_ENGINE=legacy` (emergency only).

### Decision at 13:50

- **Isolated acceptance deployment: GO.** Mock-ADO write paths, the real-model readings (large files, customer file, every sample format) and all suites pass on the final source.
- **Production: NO-GO.** Still open: the production model route (Claude / GPT through the proxy) is not verified; there has been no live TFS preflight and isolated write; and the engine rules added today have only one fresh real-model pass each, with no soak.

## DEFERRED

| Finding | Severity | Effort | Note |
|---|---|---|---|
| Production model route (Claude/GPT-class through the proxy) not run | Blocker for release | M | Needs authorization for that route |
| Live TFS preflight + isolated write test | Blocker for release | S | Standing condition |
| Worker killed mid-job (Redis intact) recovers only when BullMQ's 30-min lock expires (`lockDuration` / `stalledInterval` 1 800 000 ms) | Medium | M | Code evidence; runtime test needs over 30 min. A restart that loses the queue is handled by the startup reconciler. |
| Items written by earlier engine jobs whose identity collided now get a new identity | Medium (was silent duplicates) | S | Fixed in FINISHING MODE as a block, not a match: see P0-1 below. Undoing the duplicates needs the user to check the listed items. |
| Job row records the model only in survey mode (`model` empty for these baseline runs; the worker log and calls show qwen3.6:35b) | Low | S | |
| After a reload mid-reading, the first frame can say "Waiting for the model" for about 0.1 s until the replayed progress arrives | Low | S | Seen once under load; passed in the paced run |
| 375 px: the step bar scrolls inside itself (Review / Write off-screen) | Low | S | No page overflow |
| Shared Prisma client from another checkout's store (local only) | Low | S | Images unaffected |
| Dormant setup-reading wizard code | Low | M | Gated; remove after the new flow is accepted |
