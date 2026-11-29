# Production probe: wave 2, spreadsheets (2026-11-29)

For the production operator (or the Copilot agent working with them). Run it after the release that contains branch
`feat/study-every-file-sheets`. Report numbers only. The rules of the earlier probes apply: the operator runs every `kubectl` and `helm`
command; production is read-only apart from one test job; no secrets, user ids, hostnames, IPs, namespaces, file names or document text in
the report; no requests to internal hosts; evals use synthetic fixtures only.

## What changed

**The file's own work-item tree is the output hierarchy, exactly.** A spreadsheet now builds its own tree in both modes:

- **An Azure DevOps export** keeps its stated titles, types and places; its Tags become the items' tags and its Requirement Type wins.
- **A plain sheet** (sections as columns, a code, a text, a trace) is read by the model once (`study_spreadsheet` v2), and code builds every
  level the sheet states. In Standard it used to become a single requirement.

## Part 1: the prompt on each production model family

Inside a production ingestion container, once per model family (`claude-opus-5-5` and `OpenAI/gpt-5.4`):

    python -m tests.prompt_evals.run --user-id <a user with a model connection> --model <model> \
      --family study_spreadsheet --repeat 3 --out /tmp/sheets-<model>.json

Passes when `study_spreadsheet/names_every_level_of_the_sheets_tree` passes every repeat: a list of requirements, every section column
`[0, 1, 2, 3]` outermost first (the product column included), the code in column 4, the text among the text columns. Report passed / failed
and each call's wall time (min / median / max).

## Part 2: two Standard jobs with the fictional TV twin as sheets

The files are made by `ingestion/tests/fixtures/tv_twin/build_tv_twin_sheets.py` (fictional; never a real document):
`tv_twin_export.xlsx` and `tv_twin_plain.xlsx`.

1. New job, upload the file, **Standard**, a test area path. Do not write to Azure DevOps.
2. At **Diff ready**, record items per type. Expected for both: **9 Epics, 25 Features, 121 Requirements**, the top Epic
   "Vireo Television Set (VTS)", and `men_3.a` under `men_3`.
3. For the export only: a requirement coded `saf_1` shows the tags "Safety" and "Certification" and the Requirement Type "Safety".
4. Reject the job (nothing is written).

## If something fails

Do not change prompts or settings in production. Report the part and step, the model where it applies, and the message.
