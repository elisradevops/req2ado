# Hand-off: grading usability fixes + organisation weights (2026-12-15)

> **Superseded (2026-12-15, evening):** the owner dropped weights entirely and asked for grading by every KB condition per category, learned coherently from the whole KB. The revised, approved plan is `~/.claude/plans/groovy-finding-breeze.md` (same file, replaced; copy at `~/.claude/plans/dazzling-dazzling-castle.md`). Everything below about weights, SR ranking, budgets and `quality_weight_source` no longer applies. Step 0 (a read-only study of the organisation KB) comes first.

Approved plan (full detail and research): `~/.claude/plans/groovy-finding-breeze.md`. Explainer: https://claude.ai/artifact/8j6wCGqbTNzrNpnPhFHiXS. Repo `req2ado`, branch `fix/sse-front-matter-assets`. Everything is uncommitted, on top of the uncommitted check-based grading work, which has its own hand-off in `docs/handoff-owner-findings-2026-12-15.md`.

## Problem
In job c06e2753, PWR-010 fails Traceable? but shows 86 and "Clean". The rewrite preview promised 86 → 100 while the assistant said a link was still missing. The score is explained three ways. Seven smaller UI findings remain. The owner wants:
- one approach that works for every category;
- **no default weights**: no total number unless the organisation sets weights;
- a failed category never averaged away.

## Current State
- **Done:** the check-based grading (P1, P3, P4, KB relevance). Its suites were green (ingestion 4,985, orchestrator 3,183, frontend 3,521, MCP 140, shared 5), and the live job c06e2753 ran.
- **Done:** the usability review, the research, the plan approval and the explainer artifact.
- **Not started:** every change below. No code was edited for this plan.
- **Open, still waiting on the user:** the commit question for the grading work, which would leave out `ingestion/uv.lock` and `e2e/acceptance/closure-results.json`. P5 labelled set. Prod pptx reason text.

## Confirmed Root Cause
- **#1 Clean despite a fail:** `frontend/src/utils/diffFlagging.ts` `LOW_QUALITY_THRESHOLD = 50` on the total is the only quality flag. `utils/itemIssues.ts` and `utils/reviewQueue.ts` `tierOf` ignore failed checks.
- **#2 Preview 100:** the org Traceable? has no drafted checks, so `effective_checks` asks the compound pass condition ("source and downstream") as one question. Also, `checks/grading.py` `grade_item` (~line 147) drops an unverified quote but keeps a "yes".
- **Equal weights:** `leveling/score_levels.py` `overall_from_scores` falls back to an equal mean.
- **#3:** `NodeDetailPanel.tsx:959` still renders `ScoreExplanationPanel` when checks exist.
- **#4:** `QualityGauge.tsx` (~line 370) counts the completeness gate as a criterion, while `CheckBreakdown.tsx` treats it as a multiplier.
- **#5:** `KbCitationChips.tsx` uses danger colours for `not_relevant`, even when the file is always included.
- **#7:** `WriteBar.tsx` gets counts only.
- **#8:** `DiffTree.tsx:1310` "Nested …" and `:1345` "Generated"; `WorkItemTypeBadge` is icon-only in rows.
- **#9:** the sticky `WriteBar` and no scroll padding.
- **#10:** the org profile is built only when its documents change (`orchestrator/src/modules/kb/kb-profile.scheduler.ts`). `main.py` `_org_rubric` never builds it, so a `SCHEMA_VERSION`/`build_version` change never reaches it.
- **#6:** the chat put "(derived from …)" inline. This breaks the owner rule of 2026-11-25: trace lines stay in the description, separated by a blank line.
- **Gap:** the catalog fact `trace_link_targets` (`checks/catalog.py`) exists, but nothing fills it.

## Approved Implementation
1. **Flag:** any failed code or judgment check makes its category fail and flags the item (Check group, not approvable as clean), whatever the total. This is the same for every category.
2. **Total:**
   - `quality_score = null` for check-graded items unless every judged quality category has an organisation weight.
   - The weight sources are: KB-stated (existing), admin **ranking** turned into weights by Sum Reciprocal, w_i ∝ 1/i + (N+1−i)/N (ties share the mean of their positions), or an admin **100-point budget**.
   - Categories that were not judged are left out of the item's total; show their share of the weight.
   - The completeness gate is kept. Levels-graded (legacy) items are unchanged.
3. **New fields:** `quality_failed_categories: string[]` and `quality_weight_source: 'kb'|'ranked'|'budget'|null`, carried end to end. A null score stays null, never 0.
4. **Queue order** without a total: by the number of failed categories, then tree order.
5. **Reliability:**
   - A judgment "yes" without a verbatim quote becomes `uncertain`.
   - `draft_category_checks.v2.txt`: one condition per check.
   - `judge_requirement_checks.v2.txt`: all parts of a compound question must hold.
   - Add prompt-eval cases.
6. **Link checks:**
   - Read from ADO relations into `trace_link_targets` for items that already exist (Hierarchy/Affects as source, Tested By as downstream).
   - On a new item a link-based check is "Pending in ADO": outside the grade and not a failure, the same treatment as reviewer.
7. **ADO write:** one Discussion (`System.History`) review note per written item. Reuse the "To be discussed" path (`jobs.service.ts` ~3946, `description-html.ts` `composeAdoDiscussionHtml`, its refusal handling). No custom fields, no tags, no Triage/State changes.
8. **UI fixes:** #3 #4 #5 #7 #8 #9 #10, a ProposalReview list of changed checks with their quotes, and a weights editor in RubricPanel (admin: rank or budget, live preview, formula shown; read-only for others).
9. **#6:** `chat_refine_item.v3.txt` puts a reference on its own trace line. `app/chat/rewrite_check.py` warns when a reference is inside a sentence, reusing `_REFERENCE`. No catalog change.
10. **#10:**
    - `GET /kb/profile` returns `outdated` when the stored version ≠ `profile_version(...)`.
    - `POST kb/profile/rebuild` is admin-only for the org scope and calls `KbProfileScheduler.schedule` with the admin as the actor.
    - The KB page shows a notice and a Rebuild button.

## Files and Symbols
- **Ingestion:**
  - `app/leveling/score_levels.py` (`overall_from_scores`)
  - `app/leveling/checks/grading.py` (`grade_item`, `ItemGrade`)
  - `app/leveling/checks/catalog.py` (`_REFERENCE`, `trace_link_targets`)
  - `app/leveling/scoring.py` (ScoredText, `_apply_quality_scores`)
  - `app/workitem/model.py`
  - `app/kb/rubric.py` (`RubricPin`, `validate_overrides`, `rubric_view`, new `weights_from_ranks` and `weights_from_budget`)
  - `app/kb/profile.py` (`profile_version`)
  - `app/main.py` (score-item, `/rewrite/compare` `_score_view`, `GET /kb/profile`, RubricPinBody)
  - `app/chat/rewrite_check.py`
  - `app/survey/orchestrator_llm_client.py` (prompt versions)
  - new prompts `draft_category_checks.v2`, `judge_requirement_checks.v2`, `chat_refine_item.v3`
  - `tests/prompt_evals/`
  - `shared/schemas/work-item-tree.schema.json`, then regenerate `shared/ts/src/generated/WorkItemTree.ts`
- **Orchestrator** (`src/modules/`):
  - `pipeline/ingestion-http.client.ts`, `pipeline/pipeline.worker.ts`, `pipeline/jobs.service.ts`, `pipeline/diff-summary.ts`, `pipeline/description-html.ts`
  - `writeback/dry-run.service.ts`
  - `batch/batch.service.ts`
  - `kb/kb.controller.ts`, `kb/kb.service.ts`, `kb/kb-profile.scheduler.ts`
- **Frontend** (`src/`):
  - `utils/itemIssues.ts`, `utils/diffFlagging.ts`, `utils/reviewQueue.ts`
  - `components/DiffTree.tsx`, `components/CheckBreakdown.tsx`, `components/QualityGauge.tsx`, `components/NodeDetailPanel.tsx`, `components/ProposalReview.tsx`, `components/RubricPanel.tsx`, `components/RubricChecks.tsx`, `components/KbCitationChips.tsx`, `components/WriteBar.tsx`, `components/WorkItemTypeBadge.tsx`
  - `pages/JobDetail.tsx`, `pages/KnowledgeBase.tsx`
  - `api/kb.ts`
  - the rest of the ~11 `qualityScore` consumers, found with `grep -rl qualityScore frontend/src`

## Required Behavior
- **PWR-010 with no weights:** no number; "Fails 1 of N judged categories: Traceable? …"; in Check.
- **With weights:** a total plus its source and formula, and still flagged while a category fails.
- **SR for N=4:** weights 44/27/18/11%. PWR-010 example: 69 before, 100 after once a source trace line is added; the Test Case is pending in ADO.
- **Invariants:**
  - The legacy levels path is unchanged.
  - Nothing new is written to ADO except the Discussion note.
  - Reviewer and pending checks stay outside the grade.
  - The owner's description/trace-line rules and tag rules are respected.

## Verification
- **Write tests first:**
  - SR and budget against hand-computed values.
  - `overall_from_scores` returns None without a complete weight set.
  - Failed categories.
  - The verbatim-quote rule.
  - The rewrite_check warning.
  - Compare with no total.
  - The `outdated` flag and the rebuild endpoint.
  - A null score passes through the orchestrator unchanged.
  - The review note.
  - The frontend issues, queue tier, quality column, breakdown sentence (with and without weights), weights editor, chips, WriteBar and labels.
- **Then:**
  - The full suites of all packages and the prompt eval harness.
  - Rebuild via the root compose (`build` + `up -d --no-deps` for ingestion, orchestrator, pipeline-worker and frontend).
  - Browser check at 1280 and 1440 on job c06e2753.
  - The assistant check on local Ollama: ask first, AC power, unload qwen3.6:35b and bge-m3 afterwards.

## Constraints
- Every Git mutation needs separate approval. Commit format `#<Workitem ID> - <Title>`. No AI attribution or Co-Authored-By. Never commit `ingestion/uv.lock` or `e2e/acceptance/closure-results.json`. Never write the proxy's product name (say "the proxy").
- Deploy only via the root compose. Never publish host port 8080.
- Desktop UI checks only. No unrelated cleanup; scope ruff fixes to touched files.
- Run session guard A before reviewer rounds and commits, and hand off at the thresholds.
- Never call the "Semantic Structure Engine" "Candidate C".

## Unverified / Risks
- **The contract change** (a null score) touches about 22 consumers. Audit each one for 0/NaN/sort assumptions.
- **Target TFS/ADO Server:** unconfirmed that `System.History` on create and the Tested By link type are allowed (the existing preflight item).
- **Check accuracy** is unmeasured until P5. Prompt behaviour on the prod model route needs a prod probe.
- **Relation fetch:** how existing items' relations reach the grading (orchestrator relation fetch → `item_facts`) has not been traced. Locate the existing dedup/existing-item fetch before adding a call.

Start by re-opening only the listed implementation/test areas. Do not redo the investigation unless source contradicts this handoff.
