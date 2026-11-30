# Structure engine: production probe (for the authorised operator)

What it does: reads 7 synthetic documents from `data/` (no real content) and asks a production model for their structure through the
new engine (`app.structure.engine`, isolated and inactive), over the normal ingestion → orchestrator → gateway route. It scores
each run against the expected structure and prints **metrics only**: numbers, failure classes, HTTP status codes, and the
identifiers of missed or extra synthetic requirements. It never prints document text.
- **C** is the new engine.
- **A** is the engine in the image with no model and no rulebook: a no-model baseline.

## Models
1. List the models your connection shows in the app's model dropdown. Report the ids; this is the qualification scope.
2. Run the commands below once per model. At least run them for the Claude Opus family and the GPT-5 reasoning family. Then run
   them for any other model users can select that the owner wants qualified.

## Commands (in an ingestion pod, from /app)
`<user id>` is your app user id: the **bare** id, without any `user:` prefix. Your model connection is used. The id is sent as a
header only and is never printed.

    # 1. scored runs: 6 independent documents + the TV twin (reported separately), 3 fresh runs each
    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --twin \
        --client orchestrator --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_reader.json

    # 2. diagnostic: the 6 documents written directly from their content model, bypassing the file reader
    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --clean --candidates C \
        --client orchestrator --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_clean.json

    # 3. multi-window reading and cross-window hierarchy: the TV twin (121 requirements) and the larger document (400 requirements,
    #    240 of them nested under another requirement), each read in several windows
    python -m experiments.structure_eval.run --docs experiments/structure_eval/data --twin --large \
        --only tv_twin,d7_large_nested --candidates C --client orchestrator --model <model id> --user-id <user id> \
        --runs 1 --window-chars 12000 --out /tmp/structure_<short>_windows.json

Send back the three JSON files per model, or the printed lines. Then delete `/tmp/structure_*.json` from the pod. The experiment
itself is part of the image.

## Size and time per model
- **Calls:**
  - command 1: 21 (7 documents × 3 runs);
  - command 2: 18 (6 × 3);
  - command 3: 3 windows (twin) + 6 windows (larger document).

  An invalid answer is asked once more, so a window can take 2 calls.
- **Tokens:**
  - small documents: about 0.5–1.6k input and up to about 1k output each;
  - the TV twin in one window: about 11–16k input and 8–12k output;
  - the larger document: about 46k characters (601 units), read in 6 windows of up to 12k characters.
- **Time:** about 10–15 minutes per model, longer on a model with an 8k output-tokens-per-minute quota.

## Reading the output
- A failed run shows `"failed": "transport"` with an HTTP status, or `"failed": "schema:<problems>"` when the model's answer stayed
  invalid after one more ask.
- **Report every failure as it is. Do not retry with other settings.**
- `missed` and `extra` list the identifiers of synthetic requirements, or unit numbers.
- `vs_first_run` counts what changed between fresh runs: requirement set, sections, parents, statement bounds, trace.
