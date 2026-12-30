# Hand-off: grade categories by KB conditions, step 5 (frontend) onward (2026-12-16, later)

Repo `req2ado`, branch `fix/sse-front-matter-assets`, **everything uncommitted** (do not commit without asking).
Plan: `~/.claude/plans/groovy-finding-breeze.md` (read sections "5." and "6.", "Tests", "Verification", "Limits").
Previous hand-off (binding owner rules, steps 1–3): `docs/handoff-kb-conditions-step4-2026-12-16.md`.

## Owner rules (unchanged, binding)
- Every category grade is a percentage: met ÷ judged, all met = 100%, 2 of 3 = 67%. No weights.
- The review tree shows ONLY the item's overall grade = plain average of its graded category percentages (pending in ADO / reviewer / not judged left out). The panel keeps per-category %.
- Any unmet condition → item flagged (Check group).

## Done this session (all tests first)
**Overall-grade fix (ingestion)** — ingestion full suite 5122 passed, 9 skipped, 0 failed.
- `score_levels.overall_of_graded_categories(scores)`: None when no category other than completeness is graded, else `overall_from_scores(scores)` with no weights. **The completeness gate is kept** (overall × completeness / 100, as before): with completeness 100 it is the plain average. Owner may overrule.
- Client `_grade_by_checks`: `entry["score"]` = that average.
- `scoring.py`: the check path keeps the client's score (never recomputed by `_score_from_breakdown`, not in the repair recompute either); `score_texts_together` and the proposal path likewise. A check-graded text that left out a required category still has no score (unchanged rule).
- `/rewrite/compare`: `delta` = after − before again (null only when a side has no score).
- Tests: 4 new in `test_condition_grading.py`, assertions updated in it, `test_check_grading.py`, `test_rewrite_compare.py`. Comments + schema descriptions updated; `shared/ts` regenerated.

**Step 4, orchestrator** — full jest 126 suites / 3211 tests passed; `tsc -p tsconfig.build.json` clean.
- Pass-through: `qualityFailedCategories`, `proposedQualityChecks`, `proposedQualityFailedCategories` (worker → dry-run entry, all three mapping sites + `canonicalFieldsOf`); a proposal with null score but checks still travels. `QualityCheckResult` gains `conditionId?`, `condition?`, `source?`, verdict `pending_ado`; category status gains `pending_ado`. `scoreItem` returns `qualityFailedCategories`; `RewriteScore` types `checks` / `failedCategories`.
- Null audit fixes: `isFlaggedDiffEntry` flags any failed category; "stale after edit / enhancement" uses `wasGraded` (score OR checks); rescore accepts null score when checks are present and stores failed categories; the undo snapshot now keeps `qualityChecks` + `qualityFailedCategories`.
- Discussion note: `composeAdoReviewNoteHtml` (`description-html.ts`) → "req2ado review — Traceable? 67% (2 of 3): missing '…' (from X.pptx)", one line per failed category, escaped; **written only when some condition is unmet and the grade is not stale**; appended after "To be discussed" in `System.History`. No field/tag/state change. If ADO rejects History on create and the item carries only the note (no reviewer discussion), the create is retried once without it and a warning `review_note_not_written` is recorded (the error must name "History"; nothing is created on that rejection). With reviewer discussion present the old refusal message stands.
- `POST /kb/profile/rebuild` (202, `?scope=organisation` needs admin via `owner(..., 'write')`) → `KbService.rebuildProfile` → `KbProfileScheduler.schedule` (admin as actor). Note: the scheduler's 20 s debounce applies; 503 when no scheduler.

## Next, in order
0. **Step-4 leftover, the profile's `outdated` flag (ingestion, tests first):** `GET /kb/profile` must say when the stored profile no longer matches the KB (a document added, changed or removed, or a use-anyway choice made since it was built), so the KB page can show the outdated notice beside Rebuild. Verified 2026-12-16: no "outdated" exists in ingestion, the orchestrator or the frontend yet. Pass it through the orchestrator's `KbProfileView`.
1. **Step 5, frontend**, from the approved mockup (artifact `4Wrxu3sXuyxDEdFxJoe1G1`, version `1797372544-bee4`): item panel per-category % with bar and "2 of 3 conditions met"; tree Quality column ONLY the overall % (red border when any condition unmet, "—" when nothing graded, tooltip names the failing category); KB page conditions list (quotes/sources, 10-check notice, contradictions, not-graded list, coverage line, outdated + Rebuild → `POST kb/profile/rebuild`).
   Also: register warning kind `review_note_not_written` in `frontend/src/utils/warningKinds.ts`; mirror the flag rule (failed categories → flagged) in `diffFlagging.ts` / `reviewQueue.ts`; `pending_ado` in frontend status/verdict unions; `api/kb.ts` gets `rebuildProfile`.
2. Step 6, chat; then verification per the plan (rebuild services via root compose, browser at 1280 and 1440 on job c06e2753).

## Not verified
- Nothing rebuilt or run live; no browser check; review note never sent to a real ADO/TFS (target TFS preflight for System.History still open).

Run the session guard before each phase. Never commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`; `docs/kb-study-2026-12-15.md` holds company KB excerpts (never publish). Never write the proxy's product name (say "the proxy").
