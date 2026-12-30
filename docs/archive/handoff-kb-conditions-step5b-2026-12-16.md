# Hand-off: grade categories by KB conditions, rest of step 5, step 6 and verification (2026-12-16, evening)

Repo `req2ado`, branch `fix/sse-front-matter-assets`, **everything uncommitted** (do not commit without asking).
Plan: `~/.claude/plans/groovy-finding-breeze.md` (sections "5.", "6.", "Tests", "Verification", "Limits").
Previous hand-off: `docs/handoff-kb-conditions-step5-2026-12-16.md` (binding owner rules, step 4 detail).
Approved mockup: artifact `4Wrxu3sXuyxDEdFxJoe1G1` (files `project/Main.dc.html` item panel, `project/Strip.dc.html` tree, `project/KbConditions.dc.html` KB page). Live version is `1797396640-3bf4` (approved `1797372544-bee4`); its content matches the owner rules below.
Approved fixes #5 #7 #8 #9 are defined in `docs/handoff-grading-fixes-org-weights-2026-12-15.md` ("Confirmed Root Cause").

## Owner rules (binding)
- Every category grade is a percentage: met ÷ judged, all met = 100%. No weights.
- The item's overall = plain average of its graded categories. The tree shows ONLY that overall %; the panel keeps per-category %.
- Any unmet condition → item flagged (Check group).

## Done this session (tests first, all green)
**Step 0, profile `outdated` (ingestion + orchestrator).**
- `app/kb/profile.py`: `_profile_inputs` (shared by `ensure_profile`) + `profile_is_outdated(user_id, kb, store, profile)`: compares the stored version with `profile_version(texts, profile.built_with, use_anyway)`.
- `app/main.py`: `_profile_response(profile, *, outdated)`; `GET /kb/profile` computes it; `POST` returns `outdated = profile.degraded`.
- Tests: 4 new in `tests/test_kb_profile_endpoint.py` (fresh / doc added, changed, removed / use-anyway / rebuild). Profile tests 64 passed.
- Orchestrator: `StoredKbProfile.outdated?`, `ungraded?`, typed conflict variants; `KbProfileView` gains `outdated`, `ungraded: {quote, source, reason}[]` and `conflicts[].variants: {text, sources}[]` (the KB page's contradictions and not-graded list). `test/kb.service.spec.ts` +3 tests; kb/ingestion-client suites 189 passed; `tsc -p tsconfig.build.json` clean.

**Step 5, frontend (part).**
- New `components/ConditionMeter.tsx` (+ test, 10): `QualityCheckResult` (now with `conditionId/condition/source`, verdict `pending_ado`), `QualityCategoryStatus` (+`pending_ado`), `categoryGrades`, `SegmentBar`, `ConditionMeters` (header "Meets every condition in X of Y categories", per category % + "n of m conditions met" / "· n pending in Azure DevOps", segmented bar, expandable rows with verdict label + icon, condition, "from <source> · rests on “quote”"; failed categories open by default; legend).
- `NodeDetailPanel.tsx`: check-graded items (`qualityChecks` non-empty) render `ConditionMeters` instead of QualityGauge and "Why this score?", also when the overall is null; the proposal line says "grades N%". Test `NodeDetailPanel.conditions.test.tsx` (2).
- `QualityGauge.tsx`: back to legacy only (checks/weights props removed; `pending_ado` status text). `CheckBreakdown.tsx` + its test **deleted** (the weights table from the earlier session; replaced by the meters).
- `DiffTree.tsx` `DryRunDiffEntry`: `qualityFailedCategories`, `proposedQualityChecks`, `proposedQualityFailedCategories`; status union from ConditionMeter. **New Quality column** (56px track before Flags, wide layout only) → new `components/TreeQualityCell.tsx` (+ test, 6): overall %, red border when failed, "—" when nothing graded, `title`/aria-label names the failing categories, dimmed when stale; nothing for Epic/Feature or legacy items.
- `utils/diffFlagging.ts`: `failedCategoriesOf`; failed categories flag; reason "Unmet condition(s): …"; `isLowQualityEntry` (below 50) now legacy only. `utils/reviewQueue.ts`: failed → `low_score` tier (Check); order by failed-category count, then tree order. `utils/itemIssues.ts`: one askable review issue per failed category ("Traceable? 67%: 2 of 3 conditions met.", Why = unmet conditions with sources); no `quality-low` for check-graded items.
- Frontend: `tsc -b` clean; full vitest 3545 tests, only 3 design ratchets failed and were then fixed ("ADO" → "Azure DevOps", `text-title`, `rounded-sm`); ratchet + touched files re-run green (97). **Re-run the full suite first thing.**

## Next, in order
1. **Rest of step 5** (tests first):
   - `api/kb.ts`: `KbProfile` gains `outdated`, `ungraded`, `conflicts[].variants`; `rebuildProfile()` → `POST kb/profile/rebuild` (with `scopeArgs()`); `RubricCategory.conditions` (`{id, text, origin, quotes: {quote, source}[], checked}`), `RubricCheck.conditionId`; drop `weight`, `weightPinned`, `baseWeight` and `RubricInput.weight`.
   - KB page (`RubricPanel.tsx` / `RubricChecks.tsx` / `pages/KnowledgeBase.tsx` / `KbIngestReport.tsx`), per `KbConditions.dc.html`: outdated notice + "Rebuild rubric" button; per category its conditions with quotes + sources, the check testing each (via `conditionId`), "Organisation rule" badge for `origin: rule`, the 10-check notice for `checked: false`; contradictions (`kind === 'contradiction'` variants); "Not graded (n)" list from `ungraded`; coverage line = conditions count + ungraded count. **No stability claim** ("same in the last 3 builds"): no data source exists. Remove the weight field / `weightPinned` UI.
   - `ProposalReview.tsx` (#2): before → after per category (use `categoryGrades` on `qualityChecks` vs `proposedQualityChecks`), the conditions that changed with their quotes.
   - `EvidenceStrip.tsx` / `QualityRow`: the item dialog still shows "Weakest area … of 100" and "Quality N/100" for check-graded items: switch to the overall % / failed categories (not yet touched).
   - `utils/warningKinds.ts`: register `review_note_not_written`.
   - `pending_ado` in any remaining frontend status/verdict unions (grep `insufficient_evidence'`).
   - #5 `KbCitationChips.tsx` (no danger colours for `not_relevant` when the file is always included), #7 `WriteBar.tsx` blocker names the item, #8 `DiffTree.tsx` "Nested …"/"Generated" labels + type word beside `WorkItemTypeBadge`, #9 scroll padding / `scrollIntoView` under the sticky WriteBar.
2. **Step 6, chat**: `chat_refine_item.v3.txt` (a reference on its own trace line after a blank line); `app/chat/rewrite_check.py` warns when a reference sits inside a sentence (reuse `catalog._REFERENCE`); prompt-eval cases.
3. **Verification** per the plan: full suites (ingestion, orchestrator, frontend, mcp-ado-server, shared), prompt evals; rebuild ingestion, orchestrator, pipeline-worker, frontend via the root compose (`build` + `up -d --no-deps`); browser at 1280 and 1440 on job c06e2753 (the new Quality column is a layout change: check clipping/overlap of Status/Quality/Flags at both widths). **Ask before any local Ollama run.**

## Not verified
- Nothing rebuilt or run live; no browser check of the meters or the new column; review note never sent to a real ADO/TFS.

Run the session guard before each phase. Never commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`; `docs/kb-study-2026-12-15.md` holds company KB excerpts (never publish). Never write the proxy's product name (say "the proxy").
