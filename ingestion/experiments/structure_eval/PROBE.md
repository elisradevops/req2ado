# Structure experiment: production probe (for the authorised operator)

What it does: reads 6 synthetic documents from `data/` (no real content) and asks the production model, through the normal
ingestion → orchestrator → gateway route, for their structure in two ways. It scores each answer against the expected structure
and prints **metrics only**: numbers, error class names and HTTP status codes. It never prints document text.
- **B:** a label per unit.
- **C:** sections and requirements with references.
- **A** is the engine in the image with no model and no rulebook: a no-model baseline.

The route was checked end to end locally on 2026-11-30, with a small local model and plumbing only.

## Models
Run once per family, using the exact model ids from your model list:
- **Claude Opus family:** for example `claude-opus-…`.
- **GPT-5 reasoning family:** for example `OpenAI/gpt-5.…`.

## Steps
1. Copy the `experiments` folder into a running ingestion pod at `/app/experiments` (your usual copy command).
2. In the pod, from `/app`, run both commands for each model.

   `<user id>` is your app user id: the **bare** id, without any `user:` prefix. Your model connection is used. The id is sent as a
   header only and is never printed.

       # scored runs: 5 independent documents + the TV twin (reported separately), 3 fresh runs each
       python -m experiments.structure_eval.run --docs experiments/structure_eval/data --twin \
           --client orchestrator --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_reader.json

       # diagnostic: the same 5 documents written directly from their content model, bypassing the file reader
       python -m experiments.structure_eval.run --docs experiments/structure_eval/data --clean --candidates B,C \
           --client orchestrator --model <model id> --user-id <user id> --runs 3 --out /tmp/structure_<short>_clean.json

3. Send back the four JSON files, or the printed lines. They contain document names, numbers, failure classes (`transport`,
   `schema:…`) and status codes only.
4. Delete `/app/experiments` and `/tmp/structure_*.json` from the pod.

## Size and time per model
- **Calls:** the scored run makes 36 calls (6 documents × B and C × 3 runs); the diagnostic makes 30 calls (5 × 2 × 3).
- **Tokens:**
  - small documents: about 500 input and up to about 1k output each;
  - TV twin: about 10k input, with up to about 12k output for B and about 5k for C.

  Roughly 70k output tokens per model in total.
- **Time:** on a model with an 8k output-tokens-per-minute quota, expect 429 back-offs and about 15–20 minutes.

If a call fails, its run shows `"failed": "<class>", "status": <code>`. Report it as it is. Do not retry with other settings.
