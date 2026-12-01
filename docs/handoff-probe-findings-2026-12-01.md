# Validation findings of 2026-12-01: fixes and updated operator commands

Branch `fix/probe-findings-2026-12-01`. It answers the production validation of PR #70 (Candidate C, inactive) and PR #71 (dedup/KB
scoring integrity). Candidate C stays inactive. No production weight, threshold, embedding model, vector index, hide list or preset rule
changes.

## What changed

| Finding | Change |
| --- | --- |
| F-M1 model list empty | **Diagnostics:** every model listing logs `model catalog: received= preset= workspace_model= hidden_by_pattern= kept=`, and `model health filter: catalog= listed= unrated= hidden= [id:class/reason, ...]`. Both warn when nothing is left. **Probe classes:** a probe failure is now `transport`, `rate_limit`, `truncation`, `authorization` or `incompatible`, and only `incompatible` hides a model. An answer cut off by its output budget is `truncation`; a 401/403 is one user's access, not the model (verdicts are deployment-wide). **Probe budget:** from the capability table, a reasoning family gets 2,000/4,000 answer tokens instead of 200/400. **Logging:** a model that keeps failing is logged on every re-check. The preset/workspace-model rule and the hide list are unchanged. |
| F-S1 | New synthetic `d8_heading_coded` (the reported shape). Candidate C reads it exactly. The current engine's fault is pinned by a strict expected-failure test; it is not repaired. |
| F-C1/F-C2 | Engine default window is 12,000 characters, never larger than the model's answer budget (`output_token_budget`). The answer budget is the model's own. A cut-off window is split in half and its halves read in order with the open hierarchy, at most twice over; no unbounded retry, no other model. The harness exits 1 on any failed call. `bad_attachment`: see below. |
| F-C3 | Offline: the missed TV-twin requirement is the twin's only uncoded obligation, in the middle of a window (unit 191, window 1), kept by the reader as its own paragraph, right after `men_6`'s trace line. The cause is the model's reading, not the reader, a window boundary or assembly. New synthetic `d9_uncoded_after_trace` measures that shape. No heuristic was added. |
| F-D1 | The synthetic set grew to 60 pairs: 24 duplicates and 36 non-duplicates in English, Hebrew and mixed. It covers paraphrases, same title with a different obligation, negation, numeric contradictions, different functional contexts and the two conflict cases. `--sweep` reports thresholds 0.70–0.95 per weight on one embedding pass, with per-language ranking. It measures candidate retrieval only (the judge is not run). |
| F-K1 | Tests separate the conflict detector's candidate selection from its judge: same title → selected and reported; different titles → never selected (the 50/50 title share keeps the pair under the 0.85 gate); selected but the judge finds it unrelated → not reported. Both items are always kept. |
| KB scoring | `scoring_status_probe.py` adds `interlock_ref`. Hazard coverage applies to it, but the text defers to another document, so insufficient evidence is checked apart from not-applicable, and the score must leave that category out. |
| F-U1 | The item dialog lists the item's own integrity findings as "Structure: …", apart from quality issues. The clean state reads "No quality or structure issues flagged." |
| F9 | The step note counts distinct KB files, not citations. |
| Probe procedure | The BusyBox-incompatible `grep --include` is replaced (below). |

`bad_attachment` only appeared together with cut-off answers at 40k. A cut-off answer can list an attachment whose owning requirement
was cut. Investigate it separately only if it appears in a 12k run without `cut_off`.

## F-M1: read-only diagnostic (no configuration change)

Each step answers one question on its own. Report ids and short codes only: never a user, token or host.

1. **Are the Claude/GPT entries workspace or preset models?** (Open WebUI admin UI, no command.) Open **Workspace → Models**. For each
   model the app should offer, note whether it appears there as a workspace model built on a base model. Then open **Admin settings →
   Connections**, note the base model ids, and report the two lists. Policy note: req2ado drops presets and workspace models from its
   pickers, because a preset can carry its own system prompt that silently overrides req2ado's (a live incident). Changing that rule
   needs a separate decision.
2. **Do valid models carry a failed health verdict?** In the Valkey pod (the password stays in the pod's own environment):

       kubectl -n <namespace> get pods | grep -i valkey
       kubectl -n <namespace> exec <valkey pod> -- sh -c 'valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning --scan --pattern "model-health:*"'
       kubectl -n <namespace> exec <valkey pod> -- sh -c 'valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning GET "model-health:<model id>"'

   Report each model id with `status` and `reason`. A key exists only for a model that reached the health filter.
3. **What did one listing do?** This needs the orchestrator image from this branch. Open **New job → AI review → Model** once, then:

       kubectl -n <namespace> logs deploy/req2ado-api -c orchestrator --since=10m | grep -E "model catalog:|model health filter:|model health:"

   `preset` and `workspace_model` count what step 1 is about; `hidden=[…]` lists what step 2 is about. Both can be non-zero at once.

**How to read the results:**
- `kept=0` with `workspace_model > 0` means the preset rule alone empties the list.
- `kept > 0` with `listed=0` means the health verdicts alone do it.
- Both non-zero means both mechanisms contribute.

## Release check (replaces the BusyBox `grep --include`)

    kubectl -n <namespace> exec deploy/req2ado-api -c orchestrator -- sh -c \
      'find /app -name "*.js" -not -path "*/node_modules/*" -exec grep -l "duplicate_skip_unapproved" {} + | wc -l'      # ≥ 1
    kubectl -n <namespace> exec deploy/req2ado-ingestion -c req2ado-ingestion -- sh -c \
      'find /app/app -name "*.py" -not -path "/app/app/structure/*" -exec grep -lE "from app\.structure|import app\.structure" {} + | wc -l'   # 0: C inactive

## Probes (in an ingestion pod, from /app; `<user id>` is the bare app user id)

1. **Structure** (`experiments/structure_eval/PROBE.md`): commands 1–3 as there. The window default is now 12k, so `--window-chars`
   is not needed. D8 and D9 are part of commands 1 and 2.
   - Calls per model: 27 + 24 + about 9, plus re-asks.
   - Pass: exit code 0; C recall and precision 1.0 on every independent document, including D8 and D9; `invented_codes` and
     `text_not_in_source` 0.
   - The A baseline's D8 result is expected to stay wrong (F-S1).
2. **Dedup retrieval sweep** (about 5 embedding calls, no chat model):

       python scripts/dedup_score_pairs.py scripts/samples/dedup_pairs_synthetic_titled.jsonl --via-orchestrator --user-id <user id> \
           --threshold 0.90 --sweep --title-weight 0.5 --title-weight 0.25 --title-weight 0

   Report the printed lines. They measure candidate retrieval only. Data, not a gate: weight and threshold stay unchanged.
3. **Scoring statuses**, per chat model, 3–6 calls:

       python scripts/scoring_status_probe.py --user-id <user id> --model <model id> --runs 3 --out /tmp/scoring_status_<short>.json

   - **Hard requirements:** completeness never gets a status; every score equals its breakdown; every item is scored; a category without
     sufficient evidence is never in the breakdown.
   - **Model qualification:** the `na_*` checks, the hazard level, and `interlock_ref` insufficient evidence. Record these per model.

## UI probes still open

- **9a, conflict acknowledgement:**
  - use D8's text as a `.md` file;
  - the current engine merges headings with requirements (F-S1), so expect no conflict finding; that's recorded, not a UI failure;
  - the gate itself is covered by tests.
  - A Write check on a conflict needs a file the current engine splits into separate requirements. Try both statements under one
    heading, as two paragraphs. That this splits them is not verified; if it doesn't, record "not raised".
- **9b, partial and not applicable:** no change. The scoring probe is the controlled check.
- **9c, skip approval:** still needs a synthetic item already indexed in a test area path. Creating one is an Azure DevOps write, which
  needs your decision.
- **9d, live compare:** run 9a on a larger synthetic file (the TV twin) so the job runs long enough to watch.
- **Health and smoke:** run the pods check twice, 5 minutes apart, and report the 90% threshold in Settings.
