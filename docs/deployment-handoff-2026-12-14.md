# Deployment handoff: intake to write hardening (2026-12-14)

For whoever deploys this release with the Helm chart (`deploy/helm/req2ado`). It says what changes in the cluster, what to set,
in what order, how to check it, and how to go back.

## Decision

- **Isolated acceptance deployment: GO.**
- **Production: NO-GO** until these three are done:
  1. The production model route (Claude and GPT through Open WebUI / LiteLLM) runs one job end to end. Every real-model result so
     far is from the local model.
  2. A live TFS preflight and one isolated write test pass, including the parent picker's title search (WIQL `CONTAINS`).
  3. The engine rules added on 2026-12-14 get a soak run.

Evidence for every claim below: `docs/readiness-report-intake-processing-review-2026-12-14.md`.

## Images

All four application images change. Build them from the merge commit and deploy them in **one** release.

| Image | Why it changes | Must ship with |
|---|---|---|
| `req2ado-orchestrator` (also runs the pipeline worker and the migrate job) | write safety, durable start, model-call limits, submit rule | mcp-ado-server |
| `req2ado-ingestion` | structure engine rules, in-job reading gate, Discipline / Requirement Type | – |
| `req2ado-frontend` | Processing screen, write dialog, toasts | orchestrator (it reads the new job fields) |
| `req2ado-mcp-ado-server` | the parent picker's title search becomes WIQL `CONTAINS` | **orchestrator**: an old mcp-ado-server turns the new title search into an invalid WIQL query |

`req2ado-postgres` and `req2ado-valkey` do not change.

The image tags in `values.yaml` (`0.1.x` / `0.2.x`) are out of date. Set the tags the CI version bump produces on merge to `main`.
The branch is `feature/…`, so each bumped image gets a minor version.

## Database migration

- One new migration: `orchestrator/prisma/migrations/20261214090000_durable_start`.
- It runs from the existing Helm hook `templates/migrate-job.yaml` (pre-install, pre-upgrade, weight −5). The hook finishes before
  the new pods start. Order: `20261213110000_add_job_parent_work_item_id`, then `20261214090000_durable_start`.
- It only adds things:
  - new `Job` columns, nullable or with a default: `intakeKey`, `enqueuedAt`, `attempt`, `destinationVersion`, `requestedModel`;
  - a unique index on (`userId`, `intakeKey`) that NULLs never break;
  - a new table `JobPhase`.
  It sets `enqueuedAt = createdAt` on existing rows.
- **Backward compatible:** the previous orchestrator runs on the new schema unchanged. No down-migration is needed.

## Configuration (`values.yaml` → the shared ConfigMap)

No new value is required. Check these:

| Key | Chart value | What it does now | Action |
|---|---|---|---|
| `STRUCTURE_ENGINE` | `"sse"` | The Semantic Structure Engine builds every new job. `"candidate_c"` (its earlier name) is still accepted. `"legacy"` is the emergency rollback. | Keep. |
| `STRUCTURE_READING_STORAGE_AUTHORIZED` | `"false"` | **Changed meaning.** It now covers only *stored* readings: a reading made in the wizard before Start, kept in Valkey, and its claim at submit. A job reads the structure itself and keeps nothing, so **SSE jobs run with this `false`**. Previews and claims are refused while it is `false`. | Keep `"false"` unless the organisation authorises Valkey preview storage (document text, at most `STRUCTURE_READING_TTL_SECONDS`, no disk). The current UI never makes a stored preview. |
| `STRUCTURE_READING_TTL_SECONDS` | `"3600"` | How long a stored preview lives (60–86 400 s). Only used when storage is authorised. | Keep. |
| `STRUCTURE_ENGINE_SCOPE` | `"[]"` | Area-path prefixes where SSE applies (empty = everywhere). | Keep, or limit to a test area for a staged start. |
| `LLM_SERVER_CONCURRENCY` | not set (0) | 0 = the per-model-server limit is learned: it starts at 1 call at a time and grows to at most 16 as calls succeed. The learned value is kept in Valkey. A number sets a ceiling. | Optional. With 0, the first minutes of a job are more one-at-a-time than before. |
| Open WebUI / LiteLLM keys, model names, base URLs | unchanged | No provider setting changed in this release. | None. |

**D1 is unchanged.** No reading is checkpointed in Postgres. `JobPhase` holds only phase, attempt, status and time.

### What used to happen with `STRUCTURE_READING_STORAGE_AUTHORIZED: "false"`

Before this release every SSE job was refused (`reading_storage_not_authorized`) unless it was `"true"`. Deployments that set it to
`"true"` only to make SSE run can set it back to `"false"`; jobs keep working. Leaving it `"true"` changes nothing for jobs.

## Order of the release

1. Merge to `main`. CI bumps and publishes the four images.
2. Transfer the images to the target registry as usual.
3. Set the four image tags in the values (or the release's override file). Check the table above.
4. `helm upgrade <release> deploy/helm/req2ado -f <overrides>`. The migrate hook runs first; check it completed:
   `kubectl logs -l app=<fullname>-migrate --tail=20` should end with "All migrations have been successfully applied"
   (`<fullname>` is the chart's `req2ado.fullname`; the label is on the migrate pod).
5. Wait for all four deployments to roll out (`kubectl rollout status deploy/<name>` for each).
6. Run the smoke test.

## Smoke test (after every upgrade)

1. The migrate job succeeded. `JobPhase` exists, and `Job` has the new columns.
2. Ingestion reports the engine through the orchestrator:
   - from the orchestrator pod: `GET <ingestion>/structure/status`;
   - expect `engine: sse` and `storage_authorized` as configured.
3. Sign in. The model list shows the Claude and GPT models.
4. New job: one small DOCX in an isolated test area path, with a parent chosen by **typing its title** (this exercises `CONTAINS`).
5. While it runs, the job page shows the phase rail and one detail panel ("File read", then "Sections" with part counts), and no
   separate card.
6. It reaches Review. Open Write.
   - The dialog says "Write N items to Azure DevOps?" and shows Area Path and Parent as rows.
   - Tick the acknowledgement and write.
7. Read back in Azure DevOps: the count, the parents and the IDs. Approve again: nothing new is created (409).
8. Rescore one item. A checklist with no quality category is refused with a clear message (422 `no_quality_categories`), and the
   item is unchanged.
9. `GET /llm/calls/:id` answers for one call. Check the logs for 429, 504 and no-body 400 errors.

## Rollback

1. Cancel jobs that are still running (the Jobs page, or `POST /jobs/:id/cancel`).
2. `helm rollback <release> <previous revision>`. The migrate hook does not run on rollback, and the previous images run on the new
   schema.
3. Turning off SSE alone, without a redeploy: `STRUCTURE_ENGINE: "legacy"`, then restart ingestion.
   **`STRUCTURE_READING_STORAGE_AUTHORIZED: "false"` no longer stops SSE jobs.**
4. A later upgrade again is safe: the migration is recorded as applied and is not run twice.

## New refusals the operators may see

| Code | Where | Meaning | What the user does |
|---|---|---|---|
| `ambiguous_earlier_write` (409) | Write | Some items may already be in Azure DevOps from an earlier write of the same file, and which one cannot be told apart. Nothing is written. The message lists the items and the work items. | Check those work items, exclude the ones already there, write again. |
| `earlier_write_unchecked` (409) | Write | The earlier-write check itself failed (Azure DevOps or the database did not answer). Nothing is written. | Try again. |
| `no_quality_categories` (422) | Rescore | The job's checklist has no quality category to score against. | Nothing to fix in the item; the score stays as it was. |
| `reading_storage_not_authorized` (409) | Submit with a stored preview, preview, claim | A stored reading was asked for while storage is not authorised. | Start the job without a preview reading (the normal flow). |

## Known limits in this release

- **Local model only:** real-model accuracy was measured on the local model (qwen3.6:35b) only.
- **Throughput at scale:** thousands of requirements read in sequence; see "Scale" in the readiness report.
- **A killed worker:** a worker killed mid-job (with Valkey intact) resumes only when its queue lock expires (30 min).
- **Acceptance harness:** the scenario `jobLifecycle` in `e2e/acceptance/run-closure.mjs` still reads the earlier running card. It
  will fail against the new layout until it is updated. It is not part of CI.
