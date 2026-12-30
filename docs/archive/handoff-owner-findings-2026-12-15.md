# Hand-off: owner findings 2026-12-15 (impact, parent search, grading redesign, KB relevance)

Repo `req2ado`, branch `fix/sse-front-matter-assets` (PR #78 to main, open). Everything below is UNCOMMITTED in the working tree.
Every Git mutation needs separate owner approval; plain commit titles, no AI attribution, never the proxy's product name (say "the proxy"). Never commit
`ingestion/uv.lock` or `e2e/acceptance/closure-results.json`.

Full plan (approved by the owner 2026-12-15, "include it in the full plan and start the execution"):
`~/.claude/plans/req2ado-owner-findings-2026-12-15.md`. Read its execution order, then the sections it points to.

## Done in this session (tests green, not committed)

1. Business impact lost on the SSE path (High).
   - `ingestion/app/structure/integration.py`: `_split_generated` + `finalize_canonical` lift every `<div data-r2a="...">`
     section off before comparing with the document's text and re-append it to the written description; the rewrite
     suggestion holds wording only.
   - Tests: `tests/test_structure_integration.py` (2 new; 113 structure tests pass).
   - `frontend/src/components/ImpactCard.tsx`: laid out as a field like "Proposed" (LABEL_MICRO heading "Business impact ·
     <field>", AI-drafted chip, Accepted chip, text in `text-read`, Edit opens a textarea with Save edit/Remove/Cancel).
     Tests: `NodeDetailPanel.impact.test.tsx` (6).
   - NOT verified live: needs one With AI review run of a small PDF (e.g. demo-hierarchy.pdf) to see the impact in its own
     field and "Review change" without markup. Ask the owner before a local Ollama run (power), unload qwen3.6:35b and
     bge-m3 afterwards.
2. Parent work item search (owner: "typed the name correctly, not found in production").
   - Cause: collection-wide `[System.Title] CONTAINS` with no project/type/area, no ORDER BY, capped at 25 before filtering;
     typed text matched as one phrase. Reproduced locally ("e" lost Epic #4494).
   - mcp-ado-server: new op `ado_search_work_items` (`searchWorkItems` in types.ts, realAdo.ts `buildSearchQuery`,
     mockAdo.ts mirror, registry.ts). WIQL: TeamProject, WorkItemType IN, AreaPath UNDER, one CONTAINS per word or exact
     title, ORDER BY ChangedDate DESC, `$top`. Tests: realAdo (2), mockAdo (1), restRouter count 20.
   - orchestrator: `McpClient.searchWorkItems`; `searchExternalParentCandidates` runs 3 id-only searches (eligible in area,
     eligible anywhere, any type in area) and fetches ≤25 records. Tests: `test/external-parent.spec.ts` (5, incl. 60 decoys).
   - frontend `ParentWorkItemPicker.tsx`: abort + newest-only answers, sans full-width field, md Find button, area path
     breaks only after `\`, badge only for file-name suggestions, empty result is a plain status naming the rule;
     `DestinationDialog.tsx` max-w 600px. Tests: `ParentWorkItemPicker.test.tsx` (5).
   - Verified live at 1280 and 1440 on local ADO: "requirements   mechanical" finds #4494; "Power" shows the plain no-match
     text. Services rebuilt via `req2ado/docker-compose.yml` (mcp-ado-server, orchestrator, frontend, ingestion).
   - Not touched (out of scope, noted): the generic `queryIds` on realAdo is also collection-wide (mock scopes by project).
3. Grading redesign — started phase P2 only:
   - `ingestion/app/leveling/checks/catalog.py` (+ `__init__.py`): fact checks (has_source_reference, has_identifier,
     has_measured_value, no_placeholder, uses_obligation_word) and wording-candidate detectors (vague terms, escape clauses,
     combinators, negation, pronouns, passive, open-ended lists; English + Hebrew). Not wired into scoring yet.
   - Tests: `tests/test_check_catalog.py` (23).

The full-suite run started at the end of this session wrote to
`/private/tmp/claude-503/s/451061895575/scratchpad/suites-items12.log` (may be gone after a reboot: rerun all five suites).

## Done in session 2 (2026-12-15, tests green, not committed)

- P1 KB: extraction prompt v3 + schema keep per category `good_examples`, `bad_examples` (verbatim only: the client drops an example
  the window does not contain) and `weight` (only a number the window states); carried through `_union`, `_combine_runs` (weight kept
  only when > half the runs agree), `merge_document_profiles`, `consolidate_categories`. SCHEMA_VERSION kb-profile-6.
  New `draft_category_checks` (prompt v1, one call per build, validated by `checks/model.py normalise_checks`; checks of an unchanged
  category are reused from the previous profile; a failed call = degraded build). Built-in rubric has hand-written checks
  (`default-rubric-2`; Consistent = reviewer). Rubric pins carry `checks`/`weight`; view adds checks, weight, examples, catalog.
  UI: `RubricChecks.tsx` in RubricPanel (kind chip, edit question, add/remove, weight, examples disclosure).
- P3 scoring: `checks/grading.py` (plan_item / grade_item / stated_weights). In `OrchestratorLlmClient.score_requirements_for_document`,
  when `client.category_checks` covers the checklist: the levels call judges only completeness; `judge_requirement_checks` (prompt v1,
  CHECK_ANSWERS_SPEC, <=120 questions per call, cached per item) answers yes/no/n.a./uncertain + quote; entry gets categoryScores,
  `checks`, `categoryWeights`, score = `overall_from_scores(scores, weights)` (weights only when every category states one).
  New status `reviewer_confirms` (outside the total). Facts (customer_id, trace_refs) passed as `item_facts` only to a checks client.
  Nodes: `quality_checks`, `quality_category_weights` (shared schema + generated TS updated). Rescore returns them (`ScoredText`).
- P4: orchestrator carries both fields (worker, dry-run, rescore; rescore never keeps the pre-edit checks). `CheckBreakdown.tsx`
  table (Category · Weight · Result · Why, 14 px, formula line), `completeness_as_requirement` shown as "Is a requirement?".
  Assistant: `chat_refine_item.v2` + `fragment_chat_quality_checks`; gets check results, Customer ID, trace refs; asks, never invents.
- 4 KB relevance: `relevance_excerpt` (start + 4 evenly spaced samples, same 1,500 budget), `kb_document_relevance.v2` names
  classification and system/software flow, any language. "Use it anyway": ingestion PUT /kb/relevance-override (stored per scope,
  part of profile_version; forced cache entries re-judged after undo), orchestrator PUT /kb/documents/use-anyway (schedules rebuild,
  returns server `requestedAt`), buttons in KbIngestReport.

## Next (in order)

1. Live check: rubric dialog checked at 1280/1440 on local (no overflow). Found and fixed: the organisation's categories (which grade
   every job) showed no checks -> now read only with checks + weight; undrafted ones say "by its pass condition" once. The stored org
   profile predates checks: it drafts them on its next build (an administrator's model). Not yet seen live: the drafted-check chips,
   the own-category editor, "Use it anyway" (no not-relevant file locally).
   Live run 2026-12-15, job c06e2753 (demo-hierarchy.pdf, qwen3.6:35b, ~4 min): every requirement graded by checks; PWR-010 = 86
   (6 of 7 judged pass, Traceable? fails, Consistent?/Feasible?/Necessary? "Not judged" = uncertain, outside the total). Breakdown
   table + formula checked at 1280/1440, no overflow. Business impact shows as its own field (item 1 verified). Models unloaded.
   Because the org profile still has no drafted checks, Feasible?/Consistent? are "uncertain" rather than "Reviewer confirms": a
   rebuild of the organisation's rubric (administrator's model) drafts them. the check breakdown needs one With AI run of a small PDF with the
   owner's OK (local Ollama, power) -- also verifies item 1 (impact field). Unload the models afterwards.
2. P5: ask the owner for ~60 labelled requirements; eval report (kappa per category, run-to-run stability, per prod family).
3. Ask the owner for the sanitized prod reason text of the Hebrew pptx; requirement classes in the profile = separate approval.
4. Change Understanding summary, ask before any commit (never commit ingestion/uv.lock or e2e/acceptance/closure-results.json).

## Other E2E findings still open (from the run on job d28b4fdd)
- "Changes … put back" heading says 1 change, body 9 (Medium, XS).
- Org KB "Obligation wording" holds a whole requirement sentence (Medium, S).
- KB-conflict warning "Reported as: Needs review" inside "For your information" (Low, XS).
- "Fix 1 item" when the fix is a paragraph (Low, XS); "2 generated Features" vs "4 items" (Low, S); red band stays after
  all handled (Low, XS); doc map "2.4" number column; stacked toasts (Low, XS).
