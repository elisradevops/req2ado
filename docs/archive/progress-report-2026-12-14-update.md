# req2ado progress report, update (2026-12-14, end of day)

For a reviewer who has not seen this work. It follows the morning report (`docs/progress-report-2026-12-14.md`) and covers the mission
"make New job reliable and easy to use from upload to the start of analysis".

All of it is uncommitted on `main`: 119 tracked files changed (about +5,200 / −1,100 lines) and 21 new files. It is deployed only to the
owner's local Docker stack. Nothing is in production, and nothing was written to Azure DevOps or TFS.

## 1. Verdict

- **Local launch: ready for synthetic intake, with one confirming run.**
  - The morning's two reading failures are fixed. Both are confirmed on the owner's local model (qwen3.6:35b) with the 225-paragraph
    synthetic file.
  - The final run read the whole file: 200 requirements and 25 sections, exactly what it holds.
  - Caveats: only one run has used the final code, and Start → review on the real model was not run (the deployed app needs a real Azure
    DevOps sign-in).
- **Real customer intake: not assessed.** Production uses another model route (LiteLLM/Open WebUI, Claude/GPT-class), and no customer
  document was used. Local results do not transfer to it either way.

## 2. The two reading failures from the morning report

### A. "Overlapping spans" stopped the structure reading: fixed

- **What the real runs showed.** A text-free log of each conflict (unit, character range, item keys, parents) was added first, so the
  conflicts could be seen without printing document text. The cause was neither of the two kinds first suspected:
  - The file is read in parts. Each part is given the sections earlier parts left open, as keys to use for parents.
  - The local model listed those sections again as new ones, in every part, and placed each on text in the new part: one on the part's
    first requirement, one on a heading the part's own new section also claimed.
- **Fix.** A section whose key an earlier part opened is dropped from a later part's answer before it is checked. The key is the
  section's identity, and its title was already placed in the earlier part, so this is certain. Anything naming the key as parent keeps
  the earlier part's section.
- **Also built:**
  - Two narrow overlaps whose owner is certain are resolved in code: the same section or requirement listed twice, and a section
    titled by a requirement's whole text when the unit is not a heading and the requirement's code is in it.
  - Anything else is re-asked once, with the conflict named by unit and character range.
  - A second failure gives a specific message with Read again: "The model placed the same text twice in part N of the file, even when
    asked again. Nothing was kept."
- **Real-model runs, each reported separately:**

| Run | Code | Study | Structure reading |
|---|---|---|---|
| 4 | overlap resolver | finished | failed, part 2, 248 s |
| 5 | overlap resolver | finished | failed, part 2, 264 s |
| 6 | + text-free conflict detail in the log | finished | failed, part 2, 277 s (cause identified from the log) |
| 7 | + re-declared sections dropped | finished | **finished, 632 s: 6 parts, 7 calls, 200 requirements, 25 sections** |

### B. The study's time budget ran out in the queue: fixed

- The budget now starts when the model takes the study's first call, not while it waits behind the structure reading. A call's queue
  state comes from the orchestrator's model-server queue (call id header, `GET /llm/calls/:id`, queue-wait response header).
- A wait past 15 minutes stops the study as "the model was busy". That does not hold Start: the job can run without it.
- The page shows distinct states: waiting for the model ("another reading goes first"), reading (part N of M), stopped, failed.
- On the real model the study finished inside its budget in all four runs. In the morning's runs it had been cut before reading
  anything.

## 3. New job, "Check and start": what changed

| Before | Now |
|---|---|
| The parent could be chosen, but its effect on the build was not shown above the tree | The parent can be looked up and locked while the file is read (1.8 s after upload in the browser check). "What it will build" names it: "Under #ID · Title", while reading and when ready. |
| Changing the area path did not re-check a locked parent | The locked parent is looked up again by ID: kept if still valid, cleared with "#ID cannot be the parent in this area path (reason)" if not. |
| The engine (Semantic Structure Engine or legacy) is decided per area path, but the page started readings by the deployment's default | The readings follow the destination's engine. While it depends on an area path not yet chosen, only the long structure reading starts. Crossing to the other engine asks only for the missing reading, says why in one line, and keeps the other one; changing back asks nothing. A job never carries a reading made for the other engine. |
| Start's reasons were text only | Each reason has one action that moves focus to its fix: "Choose the project / area path / parent" (focus lands in the field), "Go to the failed reading" (focus lands on that step's Read again). |
| The Start bar stayed pinned at 375 px and covered the parent picker and Read again | Below 640 px the bar is the page's last block. New buttons are 44 px tall on phones. |

Unchanged on purpose: the two-step wizard, the visual language, and the parent picker.

## 4. Verification

| Check | Result |
|---|---|
| Ingestion suite (pytest, no parallel workers) | 4,783 passed |
| Orchestrator suite (jest, with Redis) | 3,073 passed |
| Frontend suite (vitest) | 3,439 passed |
| Isolated stack in a real browser: stub model, mock Azure DevOps behind a recording proxy, activation scope set | 23 of 23 checks passed: standalone intake, parent during a slow reading, area-path changes, engine boundary, 375 px + keyboard. One Start made one job every time, including a double press. No Azure DevOps write calls were recorded. No sideways scroll at 1440 / 768 / 375. No console errors. |
| Screenshots at 1440 / 768 / 375 inspected by eye | No clipping or overlap |
| Scoped UI Delivery Gate (anti-slop v4.1.1) | PASS on every touched rule (`docs/ui-gate-new-job-launch-2026-12-14.md`) |
| Real local model, runs 4-7 | See the table in section 2 |

Earlier fixes (tree, item details, accessibility, scoring, customer IDs) ran inside these suites unchanged.

## 5. Open items

1. **A second confirming run** of the final code on the local model. The mission asked for at least two; four ran, but only one with the
   final fix.
2. **Start → review on the real model.** Not run: it needs the owner's Azure DevOps sign-in. Start → job is verified on the isolated
   stack with the stub model.
3. **Retry wording (follow-up, needs the eval harness).** The retry instructions say "every section you use as a parent must itself be
   listed in 'sections'", which likely invites the re-listing. The code fix makes this harmless, but fixing the wording would save model
   output on every part.
4. **Crossing into the legacy engine also asks the study again** (the legacy study reads tables through the layout rulebook). This is
   expected, but the browser check does not count it.
5. Carried from the morning, unchanged:
   - onnxruntime telemetry in the production ingestion image (High severity, one environment variable).
   - The estimate decision (AI-review time from the requirement count).
   - Intermittent `.doc` conversion failure in one harness.
   - A fresh model server starting at one call at a time.
6. The pre-existing "Read the file again" button (no model connected) is still small on phones. It was outside this change.

## 6. Where to look

- Launch report with each run's evidence: `docs/launch-report-new-job-2026-12-14.md`.
- UI gate: `docs/ui-gate-new-job-launch-2026-12-14.md`.
- Design rules added to DESIGN.md: "A reading is never lost to a destination change", "Each reason Start is closed carries its fix", "A
  structure answer that places text twice", "A part never re-declares an earlier part's section", "The study waits for the model apart
  from its budget".
- Main code:
  - `ingestion/app/structure/engine.py` (`drop_redeclared_sections`, `resolve_overlaps`, `overlap_log_detail`);
  - `ingestion/app/leveling/study_runner.py` (study clock);
  - `orchestrator/src/modules/llm/server-limiter.ts` (call state);
  - `orchestrator/src/modules/pipeline/structure-engine.ts` (`scoped`);
  - `frontend/src/pages/NewJobWizard.tsx`, `components/BuildPreview.tsx`, `components/ReadingProgress.tsx`.

## 7. Questions for the reviewer

1. Is one confirming run enough to commit, or should a second run of the final code come first?
2. Should the retry-wording change go through the eval harness now, or wait until after this work is committed?
3. What is the order for the commits: the reading fixes and the wizard changes as one change, or two?
