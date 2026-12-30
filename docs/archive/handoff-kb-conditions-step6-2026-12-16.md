# Hand-off: step 6 (chat) and verification of grading by KB conditions (2026-12-16, late)

Repo `req2ado`, branch `fix/sse-front-matter-assets`, **everything uncommitted** (do not commit without asking).
Plan: `~/.claude/plans/groovy-finding-breeze.md` (sections "6.", "Tests", "Verification", "Limits").
Previous hand-offs: `docs/handoff-kb-conditions-step5b-2026-12-16.md` (steps 0 and 5 part 1), `docs/handoff-kb-conditions-step5-2026-12-16.md` (binding owner rules).
Approved mockup: artifact `4Wrxu3sXuyxDEdFxJoe1G1` (`project/KbConditions.dc.html` = KB page).

## Owner rules (binding)
- Every category grade is a percentage: met ÷ judged, all met = 100%. No weights.
- The item's overall = plain average of its graded categories. The tree shows ONLY that overall %; the panel keeps per-category %.
- Any unmet condition → item flagged (Check group).

## Done this session (frontend only, tests first, all green)
Gate: `tsc -b` clean; **full vitest 231 files, 3574 tests passed** (was 3545).

- **`api/kb.ts`**: `RubricCondition {id, text, origin, quotes[{quote, source}], checked}`; `RubricCategory.conditions`; `RubricCheck.conditionId`; organisation categories carry `conditions`; `KbProfile.outdated`, `ungraded`, `conflicts[].variants`; **removed** `weight`, `weightPinned`, `baseWeight`, `RubricInput.pinned[].weight`. New `rebuildProfile()` → `POST /kb/profile/rebuild` (bodiless, with the organisation scope). `api/kb.test.ts` +2 assertions.
- **KB page** (the "Grading rubric" dialog, `RubricPanel`), new `components/RubricConditions.tsx`:
  - `CategoryConditions`: numbered conditions; "Organisation rule" chip for `origin: 'rule'`; quotes `“…” — source` joined by ` · `; the check testing each, matched by `conditionId` ("Tested by code", "Judged by the model (a “yes” quotes the item)", "A reviewer confirms", and "Tested from Azure DevOps · Tested By link; pending until the item is written" for `has_verification_link`).
  - Header "N conditions · from a, b" or "N conditions · M checked"; the 10-check notice names each unchecked condition. Lists longer than 6 fold behind "Show all N conditions".
  - `RubricOutdatedNotice`: shows "Rebuild rubric" only to whoever may rebuild (own scope always; organisation scope only `getKbScopes().isAdmin`). After a click it says "Rebuilding…".
  - `RubricCoverage`: "Coverage: X conditions in Y categories are graded; Z normative sentences are listed below as not graded." **No stability claim.**
  - `RubricContradictions`: only `kind === 'contradiction'` with variants, titled "Contradiction for an administrator · <key>".
  - `RubricNotGraded`: "Not graded (n)".
  - The panel reads the profile best-effort; the rubric still shows if that read fails. The grading sentence: met ÷ judged, overall = plain average.
  - Weight field/validation/pins removed from `RubricChecks`/`RubricPanel`. `MAX_CHECKS` 5 → **10** (matches ingestion `checks/model.py`).
  - Tests: new `RubricPanel.conditions.test.tsx` (13); `RubricChecks.test.tsx` weight cases rewritten.
- **ProposalReview** (#2): `conditionComparison()` gives every category before → after in % ("2 of 3 → 3 of 3 conditions met" / "unchanged") and a "Conditions that changed" list (Now met / No longer met / Not met / Not judged, with "from <source>" and the item's words when met). The grade line and announcement are in % when both texts are check-graded; the old score-move list is hidden then. `api/chat.ts` `RewriteScore` gains `categoryStatus`, `checks`, `failedCategories` (ingestion `_score_view` already sends them; the orchestrator passes them through). Tests +3.
- **EvidenceStrip/QualityRow**: check-graded items show "83%" plus "Fails: Traceable?" or "Meets every condition", with no weakest area and no "/100"; the InfoTip explains the plain average. Tests +3.
- **`warningKinds.ts`**: `review_note_not_written` (review group). `pending_ado` was already present in every union (frontend, orchestrator, shared schema): nothing to change.
- **#5** `KbCitationChips`: a file that is always included, judged not relevant, uses neutral colours (label unchanged).
- **#7** `writeGate.ts` `firstBlockedItem()` + `WriteBar` `nextItem`: "Next: <title> · <blocker kind title>", linked through `aria-describedby`; wired in `JobDetail`. The `JobDetail.test.tsx` helper `openNodeDetails` now clicks the first match, because the bar may name the same item.
- **#8** `DiffTree`: "Nested X" → "X under a/an X"; "Generated" → "Not in the document"; desktop rows show the type word beside the icon (`data-testid="row-type-word"`, aria-hidden because the badge already names it).
- **#9**: the tree height subtracts `var(--dock-h, 0px)` (published by WriteBar); `#main-content` gets `scroll-pb-[calc(var(--dock-h,0px)+0.5rem)]`.

## Next, in order
1. **Step 6, chat** (tests first): `ingestion/app/prompts/chat_refine_item.v3.txt` (from v2; a reference goes on its own trace line after a blank line, never "(derived from …)" inside a sentence). Switch the version where v2 is referenced (`grep -rn chat_refine_item ingestion/app`). In `app/chat/rewrite_check.py`, add a `notice` warning (e.g. `reference_inline`) when a reference sits inside a sentence; reuse `app/leveling/checks/catalog.py` `_REFERENCE`. Add a frontend `WARNING_LABEL` entry in `ProposalReview.tsx` for the new code. Add prompt-eval cases in `ingestion/tests/prompt_evals/`.
2. **Verification** per the plan:
   - Full suites: ingestion, orchestrator, frontend, mcp-ado-server, shared. Then the prompt evals.
   - Rebuild ingestion, orchestrator, pipeline-worker and frontend via the **root** compose (`build` + `up -d --no-deps`).
   - Browser at 1280 and 1440 on job c06e2753:
     - The tree Quality column: no clipping or overlap of Status/Quality/Flags. The new type word is also a layout change, so check the title still keeps its minimum.
     - #9: the last rows are not under the WriteBar.
     - The KB page dialog.
     - PWR-010 in Check, with its meters.
   - **Ask before any local Ollama run.**

## Not verified
- Nothing rebuilt or run live; no browser check of anything in step 5 (meters, Quality column, KB page, #7–#9 layout).
- The KB page against a real profile: the `outdated`/`ungraded`/contradiction data shapes are only checked against the orchestrator types and mocked responses.

Run the session guard before each phase. Never commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`; `docs/kb-study-2026-12-15.md` holds company KB excerpts (never publish). Never write the proxy's product name (say "the proxy").
