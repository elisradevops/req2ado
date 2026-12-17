# Hand-off: quality panel redesign + colour review (2026-12-16, after step 6 and verification)

Repo `req2ado`, branch `fix/sse-front-matter-assets`, **everything uncommitted** (do not commit without asking; never commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`).
Previous: `docs/handoff-kb-conditions-step6-2026-12-16.md` (binding owner rules: category grade = met ÷ judged in %, overall = plain average, no weights, tree shows only the overall %, any unmet condition → Check).

## Done this session (all tests first, all green)
- **Step 6 chat:** `ingestion/app/prompts/chat_refine_item.v3.txt` (reference on its own trace line after a blank line; latest version loads automatically). `app/chat/rewrite_check.py` notice `reference_inline` (reuses `catalog._REFERENCE`, reads HTML descriptions by lines). Frontend label "Reference inside a sentence" (`ProposalReview.tsx` `WARNING_LABEL`). Prompt-eval cases `chat_refine_item/reference_on_its_own_trace_line`, `/no_reference_invented` (`tests/prompt_evals/cases.py`, end of file).
- **Older check-graded items** (graded before `qualityFailedCategories` was stored) now fail every category below 100 % (completeness aside): frontend `utils/diffFlagging.ts` `isCheckGraded` / `failedCategoriesOf` (used by TreeQualityCell, EvidenceStrip, itemIssues, reviewQueue); orchestrator `pipeline/diff-summary.ts` mirror (and the below-50 rule no longer applies to check-graded items there, as in the frontend).
- **Rubric dialog could not scroll** (owner report): `components/RubricDialog.tsx` wraps the panel in `shrink-0` (the Dialog body is the scroller; the card used to shrink and clip itself).
- Suites: ingestion 5138 passed; orchestrator 3218 passed; frontend 3582 passed (a combined run had load timeouts that pass alone); mcp 140; shared 5; tsc clean both.
- Rebuilt and recreated (repo `req2ado/docker-compose.yml`): ingestion, orchestrator, pipeline-worker, frontend.
- Live: the owner's KB re-ingest rebuilt the **organisation** rubric (10 categories, 30 conditions, 52 not graded, 0 conflicts; one document only). Job c06e2753: all 6 Requirements re-scored (PWR-010 46 %, Check, 4 failing categories). Prompt evals on local `qwen3.6:35b`: 32/44; both chat cases pass; vs baseline `eval-dev-qwen3.6-35b-1f150b2f.json` 3 `judge_duplicate_pair` cases regressed (prompt untouched by this branch, single repeat: likely variance; re-run with `--repeat 2` to confirm). Model unloaded.

## Owner feedback (open)
Owner, on the item panel's category breakdown (`components/ConditionMeter.tsx`, `CheckBreakdown`): "looks so bad and unappealing to use". Also asked for a visual-appeal review with **informative colour**.

Proposed redesign (local mockup, real PWR-010 data, NOT the app): `/private/tmp/claude-503/-Users-EdenZviSchwartz-Repos-Projects-elisradevops/1f9308bf-d4c8-454e-a4c6-34f51fe807c5/scratchpad/mock/index.html` (served at http://127.0.0.1:4791 while that server runs). Waiting for owner approval before any code change.

Colour findings (see the session's final message for detail): Quality cell is binary red/green (33 % and 55 % look alike); Check is red in the tree cell but amber on the flag and the "Check · N" pill; "impact to review" (pending) is grey while "impact accepted" is accent (attention inverted); structural notes ("Feature under a Feature", "Not in the document") share the grey of the impact chip; rubric dialog check-method labels have no colour tie to the panel's meter legend. All text pairs pass WCAG AA (computed from `src/index.css`); neutral chip border is 1.52:1 (allowed by WCAG 1.4.11 since text identifies the chip).

## Not verified
- 1280 re-check with grades filled (the Chrome window stopped resizing; at 1280 earlier the Quality column measured a fixed 56 px with a 46 px cell, so filled cells should not change it).
- Contradictions section of the rubric dialog (the rubric has none); "conditions from more than one document" (one document in the org KB).
- #7 "Next:" line (this job's only blocker names no item).

## STOPPED by the owner mid-redesign (binding new rule, 2026-12-16)
"The grading is only by the definition of the KB files, and again it should be RAG [...] in prod I got 3 PPTX files. It must be the decision from the KB definition and conditions + the AI model grading. I do not want any review or extra input for the USER!"
- So: no `kind: reviewer` checks, no "A reviewer confirms" / `reviewer_confirms` status, no reviewer pills or rows in any UI. Every condition is judged by the model (or by code). Conditions come from every KB file by retrieval; nothing may assume one document.
- Where reviewer comes from: `ingestion/app/prompts/draft_category_checks.v2.txt` (allows `kind: reviewer`), `app/leveling/checks/model.py` (CheckKind), `app/leveling/checks/grading.py` (REVIEWER, REVIEWER_CONFIRMS).
- Open question to the owner: conditions only Azure DevOps can show (Tested By link, "Pending in Azure DevOps").

## Redesign state when stopped (uncommitted, frontend)
Done test-first: `ConditionMeter.tsx` scorecard (groups, solid bars, status pills, source once), `TreeQualityCell.tsx` (colour by grade + fill bar, amber border for Check), `QualityRow.tsx` (Fails line amber), `DiffTree.tsx` chip tones (review amber / done green / info blue), `RubricConditions.tsx` method pills. Frontend rebuilt with it.
Full frontend suite: 3590 passed, 2 design guards FAIL and must be fixed before anything is committed:
- `src/design/terminology.test.ts`: "Pending in ADO" pill label → say "Azure DevOps".
- `src/design/tokens.test.ts`: new arbitrary values (`text-[11px]`, `text-[13.5px]`, `text-[11.5px]`, `h-[18px]`, `w-[18px]`, `pl-[38px]`, `tracking-[0.06em]`, `border-[1.5px]`, `h-[3px]`, ...) → use the scale (`text-meta` 11px, `text-xs`, `text-sm`, spacing scale).
The reviewer row/pill/legend entry in `ConditionMeter.tsx` and the reviewer method pill in `RubricConditions.tsx` go once the new rule is built.

## Owner's rule, final wording (2026-12-16) — supersedes the open question above
1. Ingest the KB files. 2. Use them as the base context for grading. 3. The AI model does all the heavy lifting: it grades each item from the item and its parents/children. No reviewer, no Azure DevOps, no code rules — purely the AI model. Keep it simple.
Smallest change that makes it true:
- Every KB condition becomes a question the model answers (drop `reviewer`, `pending_ado` and code checks from drafting and grading; old rubrics: treat them as model questions).
- `judge_requirement_checks` today sends only `{text, questions}` per item: send the item's parents and children with it, so the model judges in context.
- UI: no reviewer / pending-in-Azure-DevOps / "tested by code" anywhere; then finish the redesign (fix the 2 design guards).
