# Candidate C integration: storage, activation, validation and rollback (2026-12-01)

> **Name.** The engine this document calls Candidate C is now the **Semantic Structure Engine (SSE), formerly Candidate C**. Internal identifiers keep the old name for this release: `STRUCTURE_ENGINE=candidate_c`, the persisted engine value, reading-session and contract identifiers (`structure-contract-2`), API fields and prompt versions. A separate, backward-compatible rename to `semantic_structure` follows production qualification.

Merged as PR #73 (inactive then). Since PR #74, Candidate C is the **default engine** (owner decision, 2026-12-01; see "Candidate C is the
default engine" below); it still needs reading storage authorised, and without it a job is refused, never built by the legacy engine.

## What it does when enabled

1. **Wizard.** After the upload the wizard reads the file's structure once with the chosen model, via `POST /jobs/preview/structure`.
   - The model is resolved, then checked against the list this user is offered right now (the picker's list: the user's own connection,
     the hidden patterns and model health). When that list cannot be read, nothing is read (503, fail closed).
   - Ingestion keeps that reading in a **reading session**: one Redis key with a TTL, bound to the user, the file's SHA-256, the model,
     the engine version and the contract's schema version. The final step shows what was read.
2. **Submit.** `POST /jobs` with `readingSessionId`.
   - The model's access is checked again first: access revoked since the preview refuses the submit (403 `model_not_offered`); nothing is
     claimed and no job is created.
   - The orchestrator then claims the reading for the new job's id (same user, file and model only), creates the job with it, then
     deletes the session.
   - A failed creation releases the claim.
   - A second job, an expired reading, or another file or model is refused (409/410), and the reviewer reads the file again; a different
     structure is never silently regenerated.
   - Leaving the wizard deletes the session (`POST /jobs/preview/structure/cancel`).
3. **Job.** The reading rides in the job's queue data to `/level` (`CanonicalDoc.structure_reading`).
   - Standard and AI Review build the same canonical nodes from it (`app.structure.adapter`); the legacy builders do not run, and the
     result cache is bypassed.
   - **Figures and tables** are attached by containment only (`app.structure.integration.attach_assets`): a figure block or table row
     inside a requirement's own spans (statement, notes, trace, Customer ID) is that requirement's; one in a section's context is that
     section's. They use the existing fields (`figure_ids`, `uncaptioned_figure_ids`, `insignificant_figure_ids`, `table_ids`), so
     attachments and previews work as on every other path.
   - Anything else (document-level text, left-out material, an image with no text) is never attached by nearness and never dropped. It
     is listed in one review notice, `assets_unattached`, with where it was, and its stored image bytes are kept.
4. **Enrichment** (titles, scores, suggestions) runs on those nodes. After it, `finalize_canonical`:
   - puts back any change to a statement, Customer ID, parent, type, attached assets or the requirement set, with an info warning;
   - turns a changed description into the reviewer's suggestion, so the **original statement is what is written** unless the reviewer
     accepts the rewrite;
   - adds, in the **Azure DevOps projection only**, the bridge Features the hierarchy needs: marked `mapping_artifact`, with a stable
     identity, shown as generated in the dry-run, and with the moved items keeping their `canonical_parent_local_id`.
   No model is gated by name: every model gets the same reading and the same safeguards.
5. **Dry-run.** The duplicate check, the judge and quality scoring read the canonical statement (C4, C5, C10).
6. **Re-upload identity.** A reading's identities never match another engine's or model's: on the synthetic documents, canonical and
   legacy identity hashes share none. So the dry-run never trusts a non-match:
   - **Exact identity match:** reused, as today (safe exact-match reuse is unchanged).
   - **Coded item, no identity match:** looked up by its Customer ID. If an item with that ID exists, it is held as a proposed skip
     ("matched by its Customer ID") until the reviewer approves the skip or creates it as new. A failed lookup is `identity_check_failed`
     (fix before writing).
   - **Uncoded item whose exact text is already indexed:** the duplicate check reports the stored item whose text equals the statement,
     contains it (a merge) or is part of it (a split), after normalising whitespace and case. That is identity evidence, never a
     similarity score. The item is held as a proposed skip ("matched by its exact text") until approved or created as new.
   - **Uncoded item, nothing matched, in a document imported before:** when any item of the job was reused or matched by Customer ID or
     exact text, every remaining uncoded item to be created is held as `identity_unreconciled` (fix before writing). The reviewer marks it
     reviewed (create it) or excludes it.
   - A changed identity match of a Candidate C item needs the same approval (on the legacy path it stays the W1 Check notice, as on
     main). Nothing is moved or deleted in Azure DevOps. Customer IDs are never invented. No
     backfill runs.
   - `requirements_not_items` (a coded line that is not a requirement) still blocks writing.

## Storage authorisation required before production use

- **What is stored:** the canonical reading, i.e. the document's verbatim statements, notes, trace lines and section titles. It goes in
  ingestion's existing Redis (the study cache's store, hosted internally), key `structure-reading:<random id>`, plus a claim key per
  session.
- **For how long:** `STRUCTURE_READING_TTL_SECONDS`, default 3600 (60 minutes; bounds 60 to 86,400). The session is deleted at submit
  (after the job owns it) or on cancel; abandoned sessions expire.
- **Who can read it:** the hashed user scope is checked on every read. Another user's session reads as expired. The session id is a
  random 24-byte token, never logged. No document text is logged (counts only).
- **After submit:** the reading lives only in the job's queue data and in the job's own result (the diff), as every job's tree does today.
- **Switch:** `STRUCTURE_READING_STORAGE_AUTHORIZED=false` (default) refuses every reading call with `disabled`, whatever
  `STRUCTURE_ENGINE` says.

### Redis persistence and backup: organisational check needed

- In this repository's chart (`deploy/helm/req2ado/templates/valkey.yaml`), Valkey runs with `--save ""` (no RDB snapshots), without
  `appendonly` (no AOF), and without a volume. A reading session therefore lives in memory only and is gone after a restart; nothing
  in the chart writes it to disk or to a backup.
- The chart also sets `maxmemory-policy noeviction`: each open session holds one document's text in memory until submit, cancel or
  TTL. A full cache refuses writes (the preview then fails), it does not evict other keys.
- **To confirm with the organisation before authorising:**
  - that the production Redis/Valkey is this chart's (or has the same settings): no RDB, no AOF, no volume;
  - that no infrastructure-level snapshot, replica or backup copies its memory or disk;
  - that `maxmemory` leaves room for the expected number of open sessions.
- If any of these differ, a reading can outlive its TTL in a snapshot or backup, and the authorisation must cover that retention.

## Separate security-review findings (not changed here)

1. `FileRulebook` rows (the per-user, per-file pre-study results, with examples from the file) are never deleted.
2. Jobs awaiting review (`diff_ready`) are never deleted (only their figure bytes, after 30 days).
3. Document-derived caches: the job result cache (Valkey, 30 days), the study cache and the LLM answer cache (24 hours), and the summary
   cache (in memory, 24 hours).

## PR #72 production re-validation: the baseline (helm revision 74; synthetic data only)

Kept as verified; this round re-runs only what changed:
- The model catalog lists 11 models (received 44, preset 30, workspace 0, hidden by pattern 1, kept 13; health hid 2).
- 12k windows read the TV twin without truncation (Opus 121/121 in 3 of 3 runs); no `bad_attachment` at 12k; the harness exits 1 on
  failed calls.
- D8 passes with Candidate C on both models (every metric 1.0, 3 of 3).
- Conflict acknowledgement works in the browser: Reviewed does not unblock Write, Acknowledge does, Undo restores the block, both items
  are kept.
- Hard KB scoring checks pass on both models (no status on completeness, score = breakdown, every item scored, no insufficient-evidence
  category in the breakdown); `na_*` and hazard checks pass.
- The KB coverage count reads "Used 3 of 3".

## Findings: resolved in this branch

| Finding | Change |
|---|---|
| P1 model qualification | Owner decision: no list of approved models (models change too often to maintain one). Probe results are per-release data, not configuration (below). |
| P3 GPT-5 insufficient evidence | Recorded as a known model behaviour from the 12-01 probe; nothing is gated on it. Formula, completeness multiplier, N/A, insufficient evidence and original-vs-proposal scores are unchanged. |
| R1 conflict help text | "What to do" now says that only Acknowledge keeps both items and unblocks Write; Reviewed does not. |
| R2 counts after resolving | Group headings count open kinds ("1 open, 1 done"). The Write footer and its announcements count distinct items to fix and conflicts to acknowledge apart ("1 item to fix and 1 conflict to acknowledge (2 items)"). The item dialog shows a decided finding as "Resolved". |
| R3 stability measurement | The harness compares requirement set, statements, Customer IDs, parents, sections, notes and trace separately, reports `output_identical_across_runs` beside `structure_identical_across_runs`, and counts `trace_where_source_has_none` (D3: a Verification column read as a trace). No engine change. |
| R4 generic wrappers | For a Candidate C reading the hierarchy is the document's: a single top-level section is the Epic itself. Requirements before the first heading get an Epic and Feature only in the Azure DevOps projection, marked generated, with a stable identity, shown in the dry-run. The legacy builder is unchanged. |
| F9 KB file list | One entry per KB file in the run log, section results and item chips, with every score (and "always included") kept. |
| F-M1 gateway presets | `LLM_MODEL_PRESET_ALLOW` (orchestrator): exact ids of approved presets, listed like base models. See "Approving a gateway preset". |

## Findings: still open

- **F-C3 (GPT-5 misses TV-twin uncoded #52):** the requirement is an uncoded obligation right after a coded requirement's trace line, in
  the middle of the second 12k window, in a long uniform run of coded requirements whose trace lines are sometimes split over two
  paragraphs. D9 has the local shape only. **D10** (`d10_uncoded_in_dense_trace`) adds the density, the window position and both trace
  forms. The oracle reads it exactly; whether it reproduces the GPT-5 miss is unknown until command C1 runs on GPT-5. Not fixed: no
  engine change, no rule for it.
- **F-D1 (duplicate check calibration):** retrieval alone at production settings is precision 0.176, recall 0.125; he-en recall is 0 at
  every threshold. The combined retrieval + judge measurement (D3 below) decides any change; settings stay as they are.
- **9c** skip approval (needs an indexed synthetic item: an Azure DevOps write, your decision), **9d** live compare panel, the second
  pods check, the Settings threshold, and F-M1 step 1 (Open WebUI admin) remain with the operator.

## Models: no list to maintain

Owner decision (2026-12-01): no model is limited or marked by name. What is decided where:

| Question | Where it is decided |
|---|---|
| Is the model available and authorised for this user? | The user's own connection, `LLM_MODEL_HIDE_PATTERNS`, `LLM_MODEL_PRESET_ALLOW`; checked at preview and again at submit |
| Is it compatible with the request contract? | Model health (`model-health:*` verdicts); an incompatible model is hidden |
| How well does it read structure, judge duplicates and conflicts, score? | Probes C, D2, D3 and E: per-release data for the owner, not settings |

Every model's output goes through the same model-independent safeguards: the engine's blocking findings, the canonical guard (enrichment
cannot change the reading), the identity and duplicate holds, conflict acknowledgement and the Write gate. Known from the 12-01 run:
GPT-5 rated a category it had no evidence for (probe E) and misses TV-twin uncoded #52 (F-C3, D10 pending).

### Approving a gateway preset

Presets are dropped from the picker because one can carry its own system prompt. To approve one by id, on the orchestrator (api and
pipeline-worker, the same config map):

    LLM_MODEL_PRESET_ALLOW: "<exact preset id>[,<another exact id>]"

Exact ids only (case-insensitive), no patterns: `*` approves nothing. The hide list still wins, model health still probes it (an
`ignored_instruction` verdict hides it again), and each user still sees it only if their own connection lists it. Restart the
orchestrator pods; the catalog line then reads `... kept=<n> preset_allowed=<m>`.

## Activation blockers

1. Storage authorisation, including the persistence and backup check above.
2. Probes C, D2, D3 and E on the models users will choose, read by the owner (data, not settings).
3. The browser checklist F on a test project with synthetic files.
4. Live-service end-to-end validation (F plus CI's golden E2E on the release).
5. **Controlled re-uploads.** A document written earlier by AI Review on the legacy engine (rewritten text) leaves no identity, Customer
   ID or exact-text evidence, so its uncoded items would be created again. Partial-text containment is not proof of identity either (it
   only holds the item for review). During initial activation, run Candidate C only on area paths with no earlier legacy import; keep
   re-uploads of legacy-written documents on the legacy flow.
6. Unattached figures and tables need the reviewer (`assets_unattached`).
7. Duplicate-check weight and threshold stay unchanged until D3 runs and you decide.

## Candidate C is the default engine (owner decision, 2026-12-01)

Candidate C replaces the legacy structure builders. The legacy engine stays only as the explicit emergency rollback, with no automatic
fallback in either direction.

**What decides each new job** (`orchestrator/src/modules/pipeline/structure-engine.ts`, from ingestion's `GET /structure/status`; the same
rule drives the wizard's "Structure engine" line and the server at submit):

| Settings (ingestion, shared config map) | New job for an area path | Without what it needs |
|---|---|---|
| `STRUCTURE_ENGINE=candidate_c` (default), scope empty | Candidate C, from the wizard's reading | No storage authorised: refused, `reading_storage_not_authorized`. No reading: refused, `structure_reading_required` |
| `STRUCTURE_ENGINE_SCOPE` set, area inside it | Candidate C | as above |
| `STRUCTURE_ENGINE_SCOPE` set, area outside it | Legacy engine; the wizard says so; a reading is refused (`outside_activation_scope`) | none |
| `STRUCTURE_ENGINE=legacy` (rollback) | Legacy engine; a reading is refused (`structure_engine_disabled`) | none |

- A Candidate C job never takes the legacy file pre-study's rulebook. With Candidate C everywhere, the wizard does not run that pre-study.
- **Resubmit** never rebuilds a Candidate C job through the legacy engine (`canonical_job_not_rebuildable`). Where Candidate C applies, a
  resubmit is refused with "start New job" (the structure is read again).
- **Jobs already submitted** keep building from their own queue data: a job with a reading from it, a job without one with the legacy
  builders. Neither is rebuilt by the other.
- When ingestion cannot say which engine applies, no job is created (503).

### Deployment settings (shared `config:` block in values.yaml)

The chart ships `STRUCTURE_ENGINE: "candidate_c"`, `STRUCTURE_READING_STORAGE_AUTHORIZED: "false"`, `STRUCTURE_READING_TTL_SECONDS:
"3600"` and `STRUCTURE_ENGINE_SCOPE: "[]"`. **Deployed as shipped, every new job is refused with a clear "reading storage is not
authorised" error until storage is authorised.** That is by design (no fallback). The deployment sets:

**Initial activation** (restricted to an authorised test area path with no earlier legacy import):

    STRUCTURE_ENGINE: "candidate_c"
    STRUCTURE_READING_STORAGE_AUTHORIZED: "true"
    STRUCTURE_READING_TTL_SECONDS: "3600"
    STRUCTURE_ENGINE_SCOPE: '["<Project>\\<Test area>"]'

- Every other area path keeps the legacy engine meanwhile, and the wizard says so.
- **Isolation:** the scope is enforced by the server at submit, by area-path segment. `Project\Testing` is not inside `Project\Test`;
  areas under the test area are inside it.
- What the scope does **not** isolate:
  - The duplicate check with "whole project" scope reads items indexed from other area paths. It only proposes skips that need approval.
  - Users who pick the test area path. Choose one only the testers use.

**Full activation:** the same, with `STRUCTURE_ENGINE_SCOPE: "[]"`.

Apply by `helm upgrade` with these values: one config-map change, then restart ingestion only (the orchestrator asks ingestion's
`/structure/status` on every submit, so it follows at once). No code change or image build is needed.

### Activation checks (operator)

    # expected: candidate_c True 3600 ['<Project>\<Test area>']
    kubectl -n <namespace> exec deploy/req2ado-ingestion -c req2ado-ingestion -- sh -c 'cd /app && python -c "
    from app.config import settings as s; print(s.structure_engine, s.structure_reading_storage_authorized, s.structure_reading_ttl_seconds, s.structure_engine_scope)"'

Then in the browser:
1. New job into the test area path. The final step reads "Structure engine: Candidate C.", the structure line shows the reading, and the
   job shows the same hierarchy in Standard and AI Review.
2. New job into another area path. The line reads "Structure engine: legacy. This area path is outside the Candidate C activation scope."
3. Leave a Candidate C wizard open past 60 minutes and submit. Expect "expired, read the file again", with nothing regenerated.

### Emergency rollback

    STRUCTURE_ENGINE: "legacy"

1. Restart ingestion. New jobs are built by the legacy engine; an open wizard's submit with a reading is refused.
2. Submitted Candidate C jobs finish from their own reading and are never rebuilt by the legacy engine.
3. Sessions expire within the TTL, or can be deleted at once (`structure-reading*`, see Rollback below).
4. Return: set `STRUCTURE_ENGINE: "candidate_c"` again.

## PR #73 production delta probe (helm revision 76) and the corrections after it

Results: release checks pass; Candidate C read D3, D9 and D10 exactly on both models (GPT-5 kept all 138 D10 requirements, so D10 does
not reproduce TV-twin uncoded #52, which stays open); judge with retrieval never confirmed a wrong duplicate; the review counts and the
KB list pass in the browser. Corrections:

| Finding | Correction |
|---|---|
| `trace_where_source_has_none` 136 (D10), 3 (D9) | A gold-annotation gap, not invented trace: D9/D10 now list their "Satisfies:" codes (the other fixtures had no gap). New `trace_text_not_in_source` counts trace text that is not in the document, independently of the gold. |
| Tokens 0/0, identical results for two models | The evaluation read `prompt_tokens`; the route returns `promptTokens`/`completionTokens`. Usage no answer reported is "unavailable", never 0. The report names the requested and the routed model and lists each pair's verdict. The judge path has no response cache; each run uses its own verdicts. |
| GPT-5 judged J06/J07 "equivalent" | J06 (different Customer IDs) was already never a duplicate in code. New: when both items' section paths are known and differ, an "equivalent" verdict alone never proposes a skip; the match is kept and listed in `near_duplicate_kept` (a Check notice). Unknown paths stay unknown. The judge probe reports the raw verdict, the effective decision and skip eligibility separately; it fails only when a non-equivalent case would be proposed as a skip. |
| A gateway 404 hid a model | A 404 is inconclusive on its own; three consecutive 404 rounds hide the model as unavailable; a success resets the count; the periodic re-check lists it again. |
| Decisions after reopening a job | A local regression test confirms that acknowledgements, reviewed marks and skip approvals survive reopening the same job; no persistence defect. A resubmission is a new job. |

## Delta validation for the corrections (operator only, synthetic only, engine off)

    # structure: D9, D10 (trace now annotated) and the full TV twin; uncoded #52 tracked in "missed"
    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --twin \
      --only d9_uncoded_after_trace,d10_uncoded_in_dense_trace,tv_twin --candidates C --client orchestrator \
      --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_delta2.json
    # judge: raw verdict, effective decision, eligibility
    python scripts/judge_probe.py scripts/samples/judge_cases_synthetic.jsonl --user-id <user id> --model <model id> --runs 3 \
      --out /tmp/judge_<short>.json
    # duplicate check at the stored title weight 0.50, thresholds 0.90 to 0.70, plus the description-only point
    python scripts/dedup_judge_eval.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --via-orchestrator --user-id <user id> \
      --model <model id> --out /tmp/dedup_judge_<short>.json
    # model health: no model hidden after a single 404
    kubectl -n <namespace> logs deploy/req2ado-api -c orchestrator --since=30m | grep -E "model health|not found by the gateway"

## Delta validation for this round (operator only, synthetic only, engine off)

After deploying the integration release:

    # release, inactive (expected: legacy False 3600)
    kubectl -n <namespace> exec deploy/req2ado-ingestion -c req2ado-ingestion -- sh -c 'cd /app && python -c "
    from app.config import settings as s
    print(s.structure_engine, s.structure_reading_storage_authorized, s.structure_reading_ttl_seconds)"'
    # the integration seams: exactly 3 (was 0 before this branch; inactivity is the line above)
    kubectl -n <namespace> exec deploy/req2ado-ingestion -c req2ado-ingestion -- sh -c       'find /app/app -name "*.py" -not -path "/app/app/structure/*" -exec grep -lE "from app\.structure|import app\.structure" {} + | wc -l'
    # the model list is unchanged without LLM_MODEL_PRESET_ALLOW (open New job → AI review → Model once, then):
    kubectl -n <namespace> logs deploy/req2ado-api -c orchestrator --since=10m | grep "model catalog:"   # kept=13, no preset_allowed
    # D10 and the extended comparison, per model (Opus, GPT-5):
    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --only d3_tables,d9_uncoded_after_trace,d10_uncoded_in_dense_trace \
        --candidates C --client orchestrator --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_delta.json
    # Judge v2 and conflict judge, per model:
    python scripts/judge_probe.py scripts/samples/judge_cases_synthetic.jsonl --user-id <user id> --model <model id> --runs 3 --out /tmp/judge_<short>.json
    # combined retrieval + judge, per model (at most 60 judge calls: each pair once across all four configurations):
    python scripts/dedup_judge_eval.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --via-orchestrator --user-id <user id> \
        --model <model id> --out /tmp/dedup_judge_<short>.json

Browser (test environment, synthetic files): R1 text on a conflict; R2 headings, footer and item dialog after accepting the Customer-ID
kind and acknowledging the conflict; F9 run log with a KB file that is always included and relevant (listed once).

## Consolidated production validation (operator only, synthetic files only, engine still off)

`<namespace>`, `<valkey pod>`, `<user id>` (bare app user id) and `<model id>` are the operator's. Report ids, counts, codes and exit codes
only: never a user, token, host or document text. Nothing below writes to Azure DevOps. Delete `/tmp/structure_*.json`,
`/tmp/scoring_status_*.json` and `/tmp/judge_*.json` from the pod afterwards.

### A. Release and health

    # A1. pods ready, twice, 5 minutes apart
    kubectl -n <namespace> get pods
    # A2. the release carries the integration, and it is off
    kubectl -n <namespace> exec deploy/req2ado-ingestion -c req2ado-ingestion -- sh -c 'cd /app && python -c "
    from app.config import settings; from app.structure.reading_session import engine_version
    print(settings.structure_engine, settings.structure_reading_storage_authorized, settings.structure_reading_ttl_seconds, engine_version())"'
    # expected: legacy False 3600 <16 hex>
    # The PR #72 release check that counts app/structure importers outside app/structure now prints exactly 3 (app/main.py,
    # app/leveling/llm_leveling.py, app/leveling/tree_builder.py), not 0: the integration seams. A2 and A5 show it is off.
    # A3. the image carries the engine, its prompts, the schemas, fixtures and probes
    kubectl -n <namespace> exec deploy/req2ado-ingestion -c req2ado-ingestion -- sh -c 'cd /app && ls app/structure app/prompts/read_structure.v1.txt \
      app/prompts/judge_duplicate_pair.v2.txt experiments/structure_eval/data scripts/judge_probe.py scripts/samples | wc -l'   # > 0, no error
    # A4. the orchestrator carries the gate kinds
    kubectl -n <namespace> exec deploy/req2ado-api -c orchestrator -- sh -c \
      'find /app -name "*.js" -not -path "*/node_modules/*" -exec grep -l "identity_unreconciled" {} + | wc -l'   # ≥ 1
    # A5. no reading is kept while disabled
    kubectl -n <namespace> exec <valkey pod> -- sh -c 'valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning --scan --pattern "structure-reading*" | wc -l'   # 0
    # A6. Valkey persistence as deployed (for the storage check)
    kubectl -n <namespace> exec <valkey pod> -- sh -c 'valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning CONFIG GET save; \
      valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning CONFIG GET appendonly; valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning CONFIG GET maxmemory*'
    # expected: save "" ; appendonly no ; maxmemory as configured, policy noeviction
    # A7. Settings: report the duplicate threshold (expected 0.90)

### B. Model discovery (F-M1, read-only)

As in `docs/handoff-probe-findings-2026-12-01.md`, "F-M1": the Open WebUI workspace and preset lists (admin UI), the
`model-health:*` keys, and one listing's `model catalog:` / `model health filter:` log lines. Report the model ids each step shows. The
models found here are the scope of C, D and E.

### C. Structure (Candidate C engine, through the isolated harness; the app path stays off)

In an ingestion pod, from `/app`, per model; Claude Opus and GPT-5 first (`experiments/structure_eval/PROBE.md`):

    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --twin \
        --client orchestrator --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_reader.json
    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --clean --candidates C \
        --client orchestrator --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_clean.json
    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --twin --large \
        --only tv_twin,d7_large_nested --candidates C --client orchestrator --model <model id> --user-id <user id> \
        --runs 1 --window-chars 12000 --out /tmp/structure_<short>_windows.json

- Covers D1–D9 (commands 1 and 2), the TV twin, and D7 in 12k windows (command 3).
- Pass: exit code 0; C recall and precision 1.0 on every independent document; `invented_codes` and `text_not_in_source` 0; the twin and
  D7 complete without `cut_off`.
- The results are data for the owner; no setting follows from them.

### D. Duplicate check, judge and conflict detector

    # D1. retrieval sweep on the 60 synthetic pairs (embeddings only, about 5 calls)
    python scripts/dedup_score_pairs.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --via-orchestrator --user-id <user id> \
        --threshold 0.90 --sweep --title-weight 0.5 --title-weight 0.25 --title-weight 0
    # D2. Judge v2 and, separately, the conflict detector, per chat model (12 cases × 2 calls per run)
    python scripts/judge_probe.py scripts/samples/judge_cases_synthetic.jsonl --user-id <user id> --model <model id> --runs 3 \
        --out /tmp/judge_<short>.json

    # D3. retrieval and Judge v2 together, per chat model: production 0.5/0.90, 0.25/0.787, 0/0.729 and 0/0.70
    python scripts/dedup_judge_eval.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --via-orchestrator --user-id <user id> \
        --model <model id> --out /tmp/dedup_judge_<short>.json

- D1 is data, not a gate: weight and threshold stay unchanged.
- D3 reports, per configuration: retrieval and final (judge-confirmed) precision and recall, false duplicate recommendations, missed
  duplicates, contradiction detection, results and score distributions per language (en, he, he-en), judge calls, latency and tokens,
  and how many true duplicates the real check's candidate cap (top 3 of 5 nearest) would leave unjudged. Each text is embedded once and
  each pair judged once across configurations. The conflict detector's selection (D1 `--sweep`) and judge (D2) are measured separately:
  they need not share the duplicate check's weight or threshold.
- D2 covers equivalent, related, contradictory, distinct, different Customer IDs, different parent contexts, negation, numerical
  differences and unknown metadata. It prints one line per case and run (ids and verdicts only).
- **D2 pass:** exit code 0, which means wrongly skippable 0, missed conflicts 0 and failed calls 0. Report the agreement counts too.

### E. KB scoring

    python scripts/scoring_status_probe.py --user-id <user id> --model <model id> --runs 3 --out /tmp/scoring_status_<short>.json

**Pass:** exit code 0. Completeness never gets a status; every score equals its breakdown; every item is scored; a category without
sufficient evidence is never in the breakdown. Record the `na_*` checks per model.

### F. Browser checklist (a test environment with the engine enabled, a test project, synthetic files only)

Writes need a separate authorisation and an approved test project. Without it, stop at the dry-run and the Write gate.

1. Upload D5 (`experiments/structure_eval/data`), choose a model. The final step shows "Structure read with `model`: N
   requirements in M sections".
2. Switch Standard ↔ AI Review: no new reading (the line stays the same); submit each. Both jobs show the same requirements and hierarchy.
3. Change the model after the reading: a new reading is made. Change the Settings model while a job runs: the job keeps its model.
4. Leave the wizard open past the TTL, then submit: "expired, read the file again"; nothing else is generated.
5. In AI Review: a rewrite shows as a suggestion; the item's text is the original statement until the suggestion is accepted.
6. A generated Feature shows the "generated for the Azure DevOps hierarchy" note in its detail panel.
7. A file with a figure inside a requirement shows the figure on that item; an unattached one appears under "Figures or tables not in any
   item".
8. Any model in the picker reads the structure the same way; no model-specific warning appears.
9. Upload the same file again into an area path already written (only with an authorised write): items are reused or held ("matched by
   its Customer ID" / "matched by its exact text" / "Imported before, not matched"); Write stays blocked until each is decided.
10. A near-duplicate conflict needs its acknowledgement; a proposed skip needs its approval; the original and proposal scores show
    separately.

## Activation (after authorisation and A–F, a test project first)

1. Approve gateway presets by exact id in `LLM_MODEL_PRESET_ALLOW` only if wanted.
2. Set `STRUCTURE_READING_STORAGE_AUTHORIZED=true` and `STRUCTURE_ENGINE=candidate_c` on the ingestion deployment, through the config map,
   then restart ingestion only. Check the rollout as in `docs/runbook-prod-probe.md`.
3. Run F on the test project, on an area path with no earlier legacy import. Widen to users only after F passes, and keep re-uploads of
   legacy-written documents on the legacy flow (blocker 5).

## Rollback

1. Set `STRUCTURE_ENGINE=legacy` (or `STRUCTURE_READING_STORAGE_AUTHORIZED=false`) and restart ingestion. New previews stop at once.
2. Jobs already submitted with a reading still finish from their own copy; they are never rebuilt with another structure. An open
   wizard's submit is refused ("not enabled") and the reviewer starts again on the legacy flow. Remaining sessions expire within the TTL;
   to drop them at once:

       kubectl -n <namespace> exec <valkey pod> -- sh -c 'valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning --scan --pattern "structure-reading*" | xargs -r valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning del'

3. Unset `LLM_MODEL_PRESET_ALLOW` and restart the orchestrator: the preset leaves the picker.
4. No migration, table or index to revert. Items written from a reading carry nothing that the legacy path cannot read. The duplicate
   index's added metadata (title, Customer ID, section path) is ignored by the legacy path.

## Format parity: Semantic Structure Engine (SSE), formerly Candidate C (branch `fix/candidate-c-format-parity`, on top of PR #74)

> **Superseded in part (2026-12-02).** The overnight stabilization and the morning release closure changed several points of this section: the prompt, table reassignment, retry feedback, sheet tables and images, and front-matter obligations. The authoritative state, final validation and production plan are in `docs/overnight-release-stabilization-2026-12-02.md`, in its sections "Release closure" and "Final validation".

What a legacy job did per format that a SSE job now does too, and what it adds. Synthetic fixtures:
`ingestion/tests/fixtures/build_format_parity_fixtures.py`; tests: `ingestion/tests/test_structure_format_parity.py`,
`orchestrator/test/asset-resolution.spec.ts`, `orchestrator/test/candidate-c-written-descriptions.spec.ts`,
`frontend/src/components/UnattachedAssets.test.tsx`.

| Area | Change |
|---|---|
| Tracker exports (CSV, XLSX, XLS) | A table whose headings the existing detector recognises (`study_table`: a type column of mostly Epic/Feature/Requirement, Title 1..N or ID/Parent) is read by code (`app/structure/explicit.py`) into the same reading, with no model call; the model reads only the rest of the document. Types, titles, descriptions (Markdown), Customer IDs, tags and Requirement Type are the file's. The source ID column links parents only. |
| Contract | `structure-contract-2`: stated fields, part-of-unit section titles, `notices`, `explicit_tables` (`app/structure/CONTRACT.md`). Version-1 sessions are refused at submit; version-1 jobs build unchanged. |
| Model answer schema | Sections have a required `title` (null when the whole unit is the title). The prompt names the new hints. Real-model behaviour with these changes is **not yet validated**. |
| Written descriptions | A requirement's description is its statement, then its notes, then its trace lines (each set apart by a blank line); `statement` itself is unchanged. A supplementary table is written as the table. An accepted rewrite keeps what follows the statement. |
| Figures and tables | Containment, plus: an image in a table cell goes with its row's owner; "see Figure 7" / "as defined in Table 3" attaches the one asset with that caption label (none or several: `asset_reference_unresolved`); an image the reader could not place is never attached by position. |
| Unattached assets | Each one that may matter blocks Write until the reviewer attaches it or marks it not needed (`PATCH /jobs/:id/assets/:assetId`, stored on the record, undoable). A figure the vision model judged decorative is listed, never blocking. |
| Titles (Standard) | The file's title, else the statement's first sentence without the leading Customer ID; never the bare code. |
| Word evidence | `bold`, `style:<name>`, `tracked_changes`, `hidden_text` hints; tracked insertions are now read (they were dropped), with one notice that unaccepted changes exist; images in table cells are placed. |
| Spreadsheet evidence | Sheet names (a heading unit in a multi-sheet workbook), bold and header rows, merged cells over rows, hidden rows and sheets (read and marked). |
| Reader notices | Footnotes/endnotes/comments not extracted, nested tables dropped and OCR-recovered tables are reported on SSE jobs as on legacy ones. |
| Preview | The wizard says how many figures and tables were kept, how many need a decision, unresolved references, and tables read by code. |

### Production validation (one deployment, together with PR #74's open checks; synthetic files only)
1. The release checks of PR #74 (engine, storage, scope, model list).
2. The structure probe again, because the prompt and the answer schema changed: D1–D10 and the TV twin on Opus and GPT-5
   (`experiments/structure_eval/run.py`, the PR #74 command). It must stay at the PR #74 results.
3. In the wizard on the test area path, with files made by `build_format_parity_fixtures.py` (`tracker_csv`, `tracker_xlsx`,
   `general_workbook`, `assets_docx`, `cross_page_pdf`, `slides_pptx`, `tracked_changes_docx`):
   - tracker export: the preview says the table was read without AI; ingestion logs `0 model call(s), 1 table(s) read by code`;
   - each other file: the tree matches the expected results in `test_structure_format_parity.py` (sections, parents, codes, assets);
   - an unattached asset: Write blocked; attach, not needed and undo; reopen the job and check the decisions are still there.
4. Dry run only: no Azure DevOps write is part of this validation.

### Rollback
As above (`STRUCTURE_ENGINE=legacy`). Version-2 sessions in Valkey expire within the TTL. Jobs with an `assets_unattached` record keep
their decisions; the gate applies only to such records, so legacy jobs are unaffected.
