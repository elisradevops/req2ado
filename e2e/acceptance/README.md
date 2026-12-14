# Acceptance harness (isolated stack, stub model)

Runs the whole product on this machine, on its own ports, and drives it in a browser: upload, setup, Start, the job page while it reads,
failure and Retry, review, and the write to a mock Azure DevOps behind a recording proxy. Synthetic documents only.

**What it proves:** the product's flow and recovery (durable Start, background processing, reload, failure, Retry, review, write),
the loaders and the tree builder for every format, and the page at 1440 / 768 / 375.
**What it does not prove:** how a real model reads a document. The model is a deterministic stub (`ado-proxy-and-stub.mjs`) that reads
documents the way a competent model would for these fixtures. Real-model readiness needs a run against the real model route.

## Run

```
cd e2e && npm install && npx playwright install chromium   # once
cd acceptance
ACCEPT_OUT=/tmp/req2ado-accept ONLY=jobLifecycle,wizardFormats STUB_MS_PER_KCHAR=200 ./run-closure-suite.sh
```

Before a run: build `orchestrator/dist` (`npx nest build`) and `frontend/dist` (`npx vite build`); the stack runs those builds.

- Output (logs, screenshots, `closure-results.json`) goes to `ACCEPT_OUT` (default: a new temp dir), never into the repo.
- Ports: Postgres 15436, Redis 16386, mock ADO 14108 behind the proxy on 14107, stub model 14109, ingestion 18116, orchestrator 13106,
  web 14183. Docker is used for Postgres and Redis only (or for ingestion with `INGESTION_DOCKER=1`).
- `ONLY` picks scenarios: `roundTrip`, `idSearch`, `operatorProxy`, `keyboardAx`, `reviewToWrite`, `verifyFixes`, `jobLifecycle`,
  `wizardFormats`, `launch` (the 2026-12-14 setup-time reading flow, superseded by plan S5).
- `FORMATS=Sample_Word.docx,...` limits the format matrix. `.doc` / `.xls` need LibreOffice (`soffice`) where ingestion runs; without it
  they are reported as conditional. Give legacy samples with `LEGACY_XLS=` / `LEGACY_DOC=`.
- `SELF_TEST=1 node run-closure.mjs` checks the verdict logic only. Never `import()` the file to check it: importing runs the harness
  against whatever stack holds the base ports. Use `node --check run-closure.mjs`.
- Several stacks at once: `ACCEPT_PORT_OFFSET=1000 ACCEPT_INSTANCE=-b` (container names and every port shift).
- Builds other than `dist`: `ACCEPT_ORCH_DIST=dist/next ACCEPT_FRONTEND_DIST=dist/next`.
- `.doc` / `.xls` without installing anything: `INGESTION_DOCKER=1 INGESTION_DOCKER_SOURCE=1` runs the `req2ado-ingestion:latest` image
  with the checkout's `ingestion/app` mounted (refused when `pyproject.toml` differs). A `.doc` fixture must go docx → odt → doc:
  LibreOffice's direct docx → doc export flattens a python-docx table into one paragraph.
- Real model: `ACCEPT_MODEL_UPSTREAM=http://127.0.0.1:11434 ACCEPT_MODEL_UPSTREAM_ID=<model> ACCEPT_MODEL_OPTION='<regex>'
  ACCEPT_REASONING_EFFORT=true LLM_SERVER_CONCURRENCY=1 SURVEY_STUDY_CONCURRENCY=1 ONLY=realModel REAL_CASES=<file>,<file>`. The stub
  forwards chat calls to that server and writes each request and answer to `$ACCEPT_OUT/logs/model-calls`. A case with a known truth
  (the large fixtures, `Sample_*`, or a `<name>.truth.json` beside the file) is checked item by item, each requirement's Feature and
  Epic included.
- `customerShaped`: the customer-shaped DOCX (`generate-customer-shaped-fixture.py`, synthetic) against seeded subsystem, sibling,
  decoy and same-title Epics; parent changed while running; the write interrupted twice, then read back. `CUSTOMER_FAULTS=0` writes
  without the interruptions (to compare); `KEEP_MOCKDB=1` keeps the mock Azure DevOps database after the run.

## Scenarios added for plan S7

- `jobLifecycle`: a large Word document read in about six parts. Part 3 gets two unusable answers (`/__control/unusable-structure-calls`),
  so the job fails there and says so; Retry runs the same job as attempt 2 and reaches review (12 Epics, 240 Requirements). The page is
  reloaded while the retry reads. A Start repeated with the same intake key returns the same job.
- `wizardFormats`: one sample of every supported format with the same content (two chapters, four coded requirements). Start, follow the
  job to review, and check the proposed tree: the four requirement sentences, under the two chapters, no code in a title.
