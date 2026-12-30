# Deployment handoff: front-matter table fix (ingestion 0.3.53)

Follow-up to `deployment-handoff-2026-12-14.md`. This patch fixes the defect found after that release and adds three small owner-approved
changes. **It carries one database migration** (a nullable column, run by the existing migrate hook). No chart or value changes.

## What ships

| Image | From | To | Why |
| --- | --- | --- | --- |
| ingestion | 0.3.52 | 0.3.53 (CI patch bump) | Front-matter table crash; cover-figure pairing |
| orchestrator (+ migrate) | 0.3.45 | next patch (CI bump) | `internal_error` class; AI label on written items; `Job.readsStructure` |
| frontend | 0.3.42 | next patch (CI bump) | Plain message for `internal_error`; AI-label line in the write dialog; steady phase rail |
| mcp-ado-server | 0.1.4 | unchanged | |

Ship all three changed images together. The frontend copy keys on the class the orchestrator now stores. An older frontend shows the generic "The run stopped with an error." line, which is safe.

## Defects fixed

1. **`KeyError: 't1'` in `attach_assets`** (AI Review with `STRUCTURE_ENGINE=sse`):
   - AI Review leaves the front matter (cover, revision history, …) out of the job's document. The structure reading, though, was made on the whole file.
   - A reading that referred to a front-matter table failed the job.
   - Such a table is now skipped there, the same guard as the one already in `_table_row_items`. It is still listed once for the reviewer, as on Standard.
   - This is the two-line guard proposed in production, reviewed and adopted unchanged.
2. **Figures shifted one item down when the cover has a picture** (both engines, Standard and AI Review):
   - Figures pair with their blocks by position.
   - Leaving out the front matter removed the cover logo's block but kept the logo, so each body figure was attached to the item before its own.
   - The front matter now leaves with its figures, the same rule the residual builder already uses.
   - **This affected the legacy engine too, so it affected production's current workaround.** See "Re-check" below.
3. **Raw exception text shown to the user:**
   - An unexpected error inside ingestion (HTTP 5xx) is now stored as `failureClass = internal_error`.
   - The job page and Jobs list say: "The run stopped because of an unexpected error in req2ado, not in your file. Retry; if it fails again, report this job to your administrator."
   - The raw text is still in `Job.failureMessage`, the audit trail and the logs.

4. **AI label on every written item** (owner decision 2026-12-14): every description req2ado writes ends with the line
   "AI-generated content may be incorrect" (English only). It is last in the description, so the "changed since written" check still works, and
   it is taken off before an item's text is used for duplicate matching. The write dialog says so before writing.
5. **SharePoint status logging**: a failed SharePoint status check now logs one warning with the result, the kind (`tls`, `dns`, `timeout`,
   `network`, `http`) and the status. Never the token. Look for `SharePoint status check failed` in the ingestion log.
6. **Steady phase rail**: the job page drew the legacy steps ("Parse") until the structure reading began, then switched to "File read" and
   "Sections". The engine decision is now stored on the job (`Job.readsStructure`, nullable): at submit, then confirmed by the worker when the run
   starts. Jobs from before the migration keep the old inference.

## Migration

`20261214120000_add_job_reads_structure`: `ALTER TABLE "Job" ADD COLUMN "readsStructure" BOOLEAN;`. Nullable, no backfill, no lock beyond the
ALTER itself. Runs in the migrate hook (pre-upgrade) like every earlier migration. Rollback of the images is safe with the column in place (an
older orchestrator ignores it).

## Release order

1. Deploy the three images (Helm upgrade with the new tags only).
2. Smoke test on the legacy engine (current setting):
   - Run one AI Review job on a document whose front matter holds a table and whose cover has a picture.
   - The job finishes, and each body figure sits on its own item.
3. Set `STRUCTURE_ENGINE=sse`, upgrade, and run the same document again in AI Review and in Standard.
   - Both finish.
   - The revision-history table appears once under "Not attached" for the reviewer.
   - No raw exception text appears anywhere on the page.
4. Rollback stays `STRUCTURE_ENGINE=legacy`. The figure fix applies to both engines.

## Re-check of earlier output

Jobs run on 0.3.52 or earlier, from a document with a picture on its cover or in other front matter, may have the wrong figure on items. This applies on legacy and on AI Review with SSE.

- Jobs not yet written: retry them after the upgrade.
- Jobs already written: compare the attached figures with the document.

Only documents with a front-matter picture are affected.

## Known differences (unchanged behaviour, recorded)

- The wizard preview and a Standard job list the cover logo as "not attached" (left out). An AI Review job does not, because the logo leaves with the front matter.
- Both modes list the revision-history table.

## Verified before release

- Live run, local stack, AI Review with the local model on a synthetic file with a cover logo and a revision-history table: the run stopped
  in the structure reading (`structure_overlap_unresolved`: the local model placed one 4.1 requirement row twice, the same on retry), before
  the asset step. The front-matter path itself is proven by the tests below and must still be confirmed on the production model route.

- Regression tests in `ingestion/tests/test_structure_integration.py`: each fails without the fix and passes with it.
- Classification and copy tests in `orchestrator/test/failure-reason.spec.ts` and `frontend/src/utils/failureCause.test.ts`.
- Full suites of all four packages.
