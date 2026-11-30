# Dedup and KB scoring integrity: probes, limits and Candidate C contract (2026-11-30)

Branch `fix/dedup-scoring-integrity`. Approved and implemented: C1, C2, C3, C6, C7, C8, C9. Deferred until explicit integration approval:
C4, C5, C10. No production call was made. Every probe below uses synthetic text only and needs the owner's approval for its deployment
cycle. The production embedding weight (0.5) and the dedup threshold (0.90) are unchanged.

## What changed in behaviour

- **Cache (C9).** Scoring votes and author_content answers are cached per user (`user_scope`), and not at all without a user. Entries
  written under the old, unscoped keys are never read again (tests seed one and assert the model is asked); they expire with the cache
  TTL (24 h). No flush, no migration.
- **Scoring (C7, C8).** A category can be judged not applicable (`-1` on the wire) or not judgeable from the text (`-2`). Both are left out
  of the score and shown (`quality_category_status`); insufficient evidence marks the score "Partial assessment". Completeness always gets a
  level. The score is computed in code from exactly the category scores the breakdown shows, again after any repair; a required category
  still missing after the repair withholds the score. A category outside a fixed list never counts. The completeness multiplier is
  unchanged. Prompts: `fragment_scoring_levels_checklist.v4`, `_builtin.v6`, `_derived.v4`.
- **Dedup review (C1, C2).** The compare panel shows meaning similarity and word overlap separately, says which check found the pair,
  shows titles (the existing item's title is "not recorded with the match"), and labels the underlining. A `dedup_skip` holds only once
  approved: per item, or all at once with the exact count confirmed (`POST /jobs/:id/skip-approvals`, `expectedCount`). The server write
  gate refuses an unapproved skip (`duplicate_skip_unapproved`). Marking the item reviewed does not approve it; leaving it out of the write
  decides it.
- **Conflicts (C3).** A confirmed `near_duplicate_conflict` blocks the write until each finding is explicitly acknowledged ("keep both
  items as they are", `PATCH /jobs/:id/warnings/acknowledged`, on the audit trail) or one of its items is left out of the write. The
  generic reviewed mark never clears it (server: `ACKNOWLEDGE_ONLY_KINDS`; browser: `ackPolicy: 'acknowledge'`; a test keeps the two
  lists equal). An unsure judgment (`conflict_judgment_skipped`) does not block. Both items are always kept; nothing is resolved
  automatically.
- **Evaluation (C6).** `scripts/dedup_score_pairs.py --title-weight ...` embeds once and reports each weight.

## Existing jobs after deployment

- A job already in review with `dedup_skip` entries is blocked at Write until each skip is approved, created anyway or left out.
- A job already in review with a confirmed conflict is blocked at Write until each conflict is acknowledged or one item is left out,
  even if its items were marked reviewed before.
- Stored scores are not recomputed. A rescore of an item uses the new rules (its not-applicable categories stay in its list).
- Skips found before this release carry no matched text: the review card says the existing item's text was not stored with the match.

## Security limitation: model access revoked within the cache TTL

A cached scoring or author_content answer is served without a call to the model route. It is served only to the same user, for the same
model id and the exact same request, within 24 h; so a user whose access to a model is revoked can still receive answers that model
produced for them earlier, for up to 24 h. No other user can. This needs an explicit release decision.

Proposed small change (not implemented, needs approval): before serving a cached answer, check the model against the user's own model list
through the existing `GET /llm/models` route (`x-req2ado-user-id`, read through the user's own Open WebUI connection), memoized per user for
a short time (for example 60 s); if the model is not in the list, or the list cannot be read, treat it as a cache miss, so the model route
itself decides. No new authorization framework; one listing call per user per minute at most.

## Activation and write-back safety requirement (deferred, not changed here)

An identity match whose text changed since it was written (`reuse` with `changedSinceWritten`) still leaves the item uncreated without an
explicit approval. Identity matching is not changed in this PR. Before Candidate C structure is activated for write-back, the Azure DevOps
reconciliation stage must require an explicit reviewer decision for every such item (approve the reuse, create as new, or leave out),
enforced by the server write gate like `duplicate_skip_unapproved`.

## Synthetic production probes (next approved deployment cycle)

Both scripts ship in the ingestion image (`/app/scripts`). In a running ingestion pod, from `/app`. `<user id>` is your app user id, the
**bare** id without any `user:` prefix; your model connection is used, and the id is sent as a header only and never printed.

1. **Title weight (embedding only; no chat model).** Uses the same `/llm/embed` route and embedding model as the real duplicate check.

       python scripts/dedup_score_pairs.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --via-orchestrator --user-id <user id> \
           --threshold 0.90 --title-weight 0.5 --title-weight 0.25 --title-weight 0 --save /tmp/dedup_weights_0.5.jsonl

   Send back the printed lines: per weight, average precision, F0.5 at 0.90, wrongly skipped and missed counts, and the per-language rows.
   Decide a weight or threshold change only from these (18 pairs: extend the set before deciding).

2. **Scoring statuses (one run per visible chat model family).**

       python scripts/scoring_status_probe.py --user-id <user id> --model <model id> --runs 3 --out /tmp/scoring_status_<short>.json

   Exit 0 when every check holds: the inapplicable category comes back not applicable for the three items it cannot concern in most runs;
   completeness never gets a status; the hazard item gets a level for it; every score equals the one its breakdown gives; every item is
   scored. Send back the printed PASS/FAIL lines (and the JSON on request; it holds only the fictional items).

3. **Browser checks (no production data).** On a test project and area path, with a tiny synthetic file:
   - one requirement restating an item already in the area path: the item shows "Proposed skip"; Write is blocked with "Skips to approve";
     "Approve all N skips" shows the right count; after approving, Write succeeds and the item is not created; "Take back approval" blocks
     Write again;
   - two requirements stating different values for one parameter: Write is blocked by "Near-duplicates with conflicting values"; marking
     both reviewed does not unblock it; "Acknowledge 1 conflict, keeping both items as they are" does, and both are created;
   - a scored item with a not-applicable criterion: the gauge lists it as not part of the score; one with insufficient evidence shows
     "Partial assessment" and its coverage line;
   - the live compare panel shows "Meaning similarity" and "Word overlap" as two figures, the check type, and both titles.

## Candidate C integration contract (C4, C5, C10; awaiting explicit approval)

Candidate C is merged to main (PR #70: `app/structure/`, its prompt, experiments and tests). It does not change `WorkItemNode` or the
shared LLM client, and it does not overlap with this branch. Both subsystems read; neither writes a structural field of the canonical tree.

| Needed per node | Used by | Rule |
| --- | --- | --- |
| `statement`: the original canonical text | dedup embedding and judge, scoring | Never the AI rewrite. A rewrite is scored separately as a proposal (`score_texts_together`, before/after), shown beside the original score. |
| `trace_refs`: traceability references, separate from the text | none of the similarity or quality inputs | Never embedded, never scored, never part of the numeric veto. |
| `customer_id` | dedup | Different known Customer IDs prevent an automatic skip (the item is not suppressed; the match is still shown). Not treated as proof of different meaning. |
| `parent_path` / functional context | dedup judge | Sent to the judge as context; unknown stays explicitly unknown. |
| `title` | dedup | Part of the embedding (weight as decided by probe 1) and sent to the judge. |
| job model | dedup judge, scoring | The job's resolved model, passed explicitly; no fallback to another model. |

Existing vector-store entries have no stored title, Customer ID or parent: they read as unknown until written again. No backfill or vector
migration without approval.
