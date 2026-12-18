# Deployment handoff: customer requirement links, focused review screen, condition parts, grading trace (2026-12-18)

For whoever deploys PR #81 with the Helm chart (`deploy/helm/req2ado`). It covers what changes, what to set, in what order, what to check before
anything is written to a production project, and how to go back.

## Release order

**Deploy PR #80 first, on its own** (`docs/deployment-handoff-2026-12-18.md`: chat ownership, decision-log scope, in-app administrators). Claim the
first administrator and run its smoke test. Then deploy this release.

- #80 closes two security defects and is the smaller change. It should not wait for this release's acceptance (the write test below).
- This release carries a grading prompt that was not tested on the production models, and Azure DevOps writes that were never run live. With
  #80 deployed first, a rollback of this release lands on a revision that still has the security fixes.
- The two do not touch the same files. Before merging this one, update its branch from `main` so CI runs on the combined code.

## What this release changes

| Change | Who notices | Effect |
|---|---|---|
| **Customer requirement links** | Users of follow-up documents | A row that names a customer requirement (in a Status/owner cell, say) gets an **Affects** link to the existing work item holding that code in the project's Customer ID field. The wizard has a new "Customer requirements" section. Several matches block Write until the reviewer picks one. No match is a review warning. A reviewer may fill an existing item's empty Customer ID. |
| **Write confirmation** | Everyone who writes | Rebuilt into labelled sections in two columns, listing every change, including links and Customer ID fills. |
| **Review screen** | Reviewers | After Write is approved, the item tree folds behind a closed disclosure. During review the steps are one closed line. Fewer rows above the tree. |
| **Condition parts (prompt v5)** | Reviewers | A condition that asks for several things shows what is **Missing** and what is **Shown**. A "where needed" condition no longer fails a requirement that states one limit. |
| **Button colours** | Everyone | Reject is red text, a destructive confirm is filled red, blocked "Fix N items" is a neutral outline. |
| **Grading trace** | The operator | With `GRADING_TRACE=true`, ingestion logs one line per graded condition. See below. |
| **Grading retry** | Nobody directly | A batch that answered "no" to everything for an item is asked again for that item alone, and is not cached. |
| **SSE resubmit** | Users | Resubmitting a job built by the structure engine works. |

## Images

All four application images change. Deploy them in **one** release.

| Image | Why it changes | Must ship with |
|---|---|---|
| `req2ado-orchestrator` (also the pipeline worker and the migrate job) | customer links, write plan and gate, review data | ingestion, mcp-ado-server |
| `req2ado-ingestion` | customer-code study (`POST /customer-code/study`), prompt v5, grading trace | orchestrator (it calls the new route) |
| `req2ado-frontend` | wizard section, review screen, write confirmation, Missing/Shown | orchestrator |
| `req2ado-mcp-ado-server` | new operation `ado_set_field_if_empty`; the Affects link type is now `Microsoft.VSTS.Common.Affects` | **orchestrator**: an old mcp-ado-server has no `ado_set_field_if_empty`, so the Customer ID fill fails |

`req2ado-postgres` and `req2ado-valkey` do not change. The branch is `fix/…`, so CI bumps each image a patch version on merge to `main`.

## Database migration

**None.** The release adds no table or column.

## Configuration

| Key | Where | Action |
|---|---|---|
| `GRADING_TRACE` | ingestion (Helm `config:` block, the shared ConfigMap) | **New, optional, off by default.** Set `"true"` for the live test of prompt v5. It contains no personal data. A change restarts the pods through the checksum annotation. |
| everything else | – | Unchanged. |

## Before anything is written to a production project

Two Azure DevOps write paths were never exercised live, not even on the development project: the **Customer ID fill** on an existing item, and
the **Affects link** from a new Feature to existing items. Run this once, in an isolated test area path:

1. Check that the collection knows the link type. A project settings page or the REST call
   `GET <collection>/_apis/wit/workitemrelationtypes/Microsoft.VSTS.Common.Affects-Forward?api-version=5.0` must answer 200.
   If it answers 404, stop. Users must not write follow-up documents with customer codes until it is resolved.
2. In the test area, have one existing work item with a known code in the project's Customer ID field, and one with that field empty.
3. Run a job on a small follow-up document that names both codes. In Review, choose the link where asked, and use the fill option on the item
   whose Customer ID is empty.
4. Write. In Azure DevOps check:
   - the new items exist;
   - the Feature has an **Affects** link to the existing item;
   - the empty Customer ID is now filled;
   - an item whose Customer ID already had a value was not changed.
5. Approve again: nothing new is created.

## Prompt v5 and the grading trace

Prompt v5 lets the model mark a part of a condition as not needed. It was not run on the production models before release; the owner accepted
that and tests it live. The known risk: a model marks an **unconditional** part (for example a rationale) as not needed, and a "no" becomes "met".

1. Set `GRADING_TRACE: "true"` for the first jobs after the release.
2. Read the lines (PowerShell):
   ```powershell
   kubectl logs deploy/<fullname>-ingestion | Select-String "grading (check|item|answers)"
   ```
3. Look for:
   - `grading item ... no_to_met=` above 0;
   - `grading check ... rule=passed_on_needed_parts` with a part `"needed": false`, on a condition whose wording has no "where needed",
     "where applicable", "if any" or similar qualifier.
   Look the condition up in the app by its id (the line names the item and the condition).
4. The lines hold ids, verdicts, the deciding rule and true/false flags per part. They hold no item text, quotes or condition text. Still,
   review them before anything leaves production, as for every report.
5. Grades of existing jobs stay as they were until the job is graded again (`CHECKS_PASS_VERSION` 3, so earlier cached answers are not reused).
   The first grading after the release asks the model again; expect those jobs to take longer once.

If the trace shows the risk, the way back is the v4 prompt with the display change kept. That is a code change (a new release), not a setting.

## Order of the release

1. #80 is deployed and accepted (see "Release order").
2. Update this PR's branch from `main`, wait for CI, merge. CI bumps and publishes the four images.
3. Transfer the images to the target registry as usual.
4. Set the four image tags in the override file, and `GRADING_TRACE: "true"`.
5. `helm upgrade <release> deploy/helm/req2ado -f <overrides>`. The migrate hook runs and finds nothing new.
6. Wait for the rollouts: `kubectl rollout status deploy/<fullname>-app` (web, orchestrator, pipeline worker and mcp-ado-server run in that
   pod) and `kubectl rollout status deploy/<fullname>-ingestion`.
7. Run the smoke test, then the write test above.

## Smoke test

1. Sign in. New job: the wizard shows the "Customer requirements" section for a document whose rows name codes.
2. A small job reaches Review.
   - Before approving: the steps are one closed line.
   - A Not met condition that asks for several things shows Missing and Shown.
3. Open Write: the confirmation lists sections in two columns.
4. After approving, the item tree is folded behind "Items being written" and then "Written items".
5. The ingestion log has `grading check` lines for that job.

## Rollback

1. `helm rollback <release> <previous revision>`: the revision with #80. There is no migration, so nothing in the database needs undoing.
2. Links and Customer ID fills already written to Azure DevOps stay there. A rollback does not remove them.
3. Grades computed with v5 stay on the jobs that were graded; a later grading under the previous release recomputes them.
4. Set `GRADING_TRACE` back to `"false"` (or remove it) when the live test is over. An older ingestion ignores it.

## New refusals and warnings

| Code | Where | Meaning | What to do |
|---|---|---|---|
| `customer_link_unchosen` (Write blocked) | Write | A row's code matched several customer items, and the reviewer has not chosen. | Choose the link on the row. |
| Code not found (review warning) | Review | No item in the project carries that code in its Customer ID field. | Check the code, or write without the link. |
| No code (info) | Review | The row names no customer requirement. | None. |

## Verified, and not verified

- **Verified:**
  - all four suites at the branch's last commit: frontend 3,724, orchestrator 3,302, mcp-ado-server 149, ingestion 5,281;
  - on the development project, the customer links in Review: resolved links, exact matching, the picker, "not found" and "no code"
    warnings, existing items recognised, resubmit;
  - the review screen at 1440 px.
- **Not verified:**
  - the Customer ID fill and the Affects link written to Azure DevOps (hence the write test);
  - prompt v5 on any production model;
  - the blocked "Fix N items" button on screen (covered by a test).
