# req2ado: handoff

For whoever continues the work, including GitHub Copilot. As of 2026-12-30.

## What it is

req2ado turns a customer requirements document (Word, PDF, Excel or CSV, PowerPoint) into an Azure DevOps work item tree (Epic, Feature, Requirement). An AI model reads the file and grades each item against the organisation knowledge base; a person reviews the result and writes it to Azure DevOps.

## Layout

- `ingestion/`: Python 3.12, document parsing and OCR.
- `orchestrator/`: NestJS, Prisma and Postgres; runs the pipeline jobs.
- `mcp-ado-server/`: Azure DevOps access.
- `frontend/`: React and Vite.
- `shared/`, `deploy/helm/req2ado`, `e2e/`, `docs/` (dated handoffs; treat them as history).

## State

- Versions: ingestion 0.3.59, orchestrator 0.3.54, frontend 0.3.52, mcp-ado-server 0.1.7.
- Work branch: `security/token-identity`. Release the orchestrator and ingestion together.
- `feat/ado-extension` is an unmerged start of an Azure DevOps extension. Do not merge it unless asked.
- The chart here may differ from the one deployed. Compare them before any upgrade, and back up the secrets and database first.
- Measure model behaviour in the target environment; development results do not transfer.
- Call the structure engine the Semantic Structure Engine (SSE) in code, tests and UI.

## Product rules

1. The file's own work item tree is the output tree exactly: same items, nesting and order. Each type may nest under itself; only Epics are roots.
2. A type or parent stated in the file is final.
3. Items must be useful to a project manager: clean titles, descriptions without IDs or page furniture, no generic Features such as "General".
4. Grading uses only the knowledge base and the model, judging each item with its parents and children.
5. A category grade is met divided by judged, as a percentage; an item's grade is the plain average of its graded categories.
6. Every prompt change passes the prompt evaluation tests in `ingestion/tests/prompt_evals/`.

## Rules for working on this code

- The owner decides scope, product rules and releases. Build a stated rule exactly as stated; ask one clear question only when blocked.
- Before editing: read the code, name the smallest change that does the job, say how you will verify it, and wait for approval.
- Stay in scope: no unrelated cleanup, renames or refactors. Report other problems with a severity and an effort; don't fix them.
- Fix root causes. Write tests first for behaviour changes, and run every package's tests before asking to commit.
- After a bulk or scripted edit, compare the test names before and after.
- Every Git change (commit, push, branch, merge, tag) needs the owner's approval. Commit messages: `#<Workitem ID> - <Title>`; never invent an ID. No AI attribution.
- Branch names and commit words set the version bump: `feature/...` or "feat" is minor, "major" or "BREAKING CHANGE" is major, anything else is patch.
- Check layout changes in a browser at 1280 and 1440 px.
- Never put secrets or internal host names in code, logs or documents.
- Report only what you verified.

## First steps after the import

1. Merge the work branch named under State into `main`, if there is one.
2. Follow the pipeline section of `.github/copilot-instructions.md`. The pipeline files are drafts that have never run on a TFS server.
3. Release with a dry run before any real release. Deployment changes are planned and approved separately.

## Prompt for Copilot

Open this repository, then paste into Copilot Chat in Agent mode:

> Read `docs/COPILOT-HANDOFF.md`, `.github/copilot-instructions.md`, `README.md` and any `CLAUDE.md`. Do not edit anything yet.
> 1. Summarise what this repository does and how its parts fit together.
> 2. Run the build and every test suite and report the results.
> 3. Read our existing pipelines and deployment files, and list what is missing before the draft pipelines here can run.
> 4. Review the code against our deployment for security concerns before the first upgrade.
> Then propose the next step and wait for my approval.
