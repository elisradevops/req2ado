# req2ado

Turns a customer requirements document into an Azure DevOps work item tree (Epic → Feature → Requirement). An AI model reads the file, the app grades each item against your organisation's knowledge base, and a person reviews the result before anything is written to Azure DevOps Server.

Accepted files: Word, PDF (including scans), Excel and CSV, PowerPoint, RTF, text and Markdown.

How a job works inside: [docs/how-it-works.md](docs/how-it-works.md). User guidance is in `docs/user-guide.md`, which the app shows as its Wiki.

## Services

| Folder | Role | Stack | Image |
|---|---|---|---|
| `frontend/` | upload, progress, review wizard, settings, wiki | React, Vite, TypeScript, nginx | `req2ado-frontend` |
| `orchestrator/` | API, sign-in, job queue and worker, review and write, LLM proxy with redaction | NestJS, Prisma | `req2ado-orchestrator` (`-builder` runs migrations) |
| `ingestion/` | file parsing, OCR, structure reading, leveling, grading, duplicates, knowledge base | Python, FastAPI | `req2ado-ingestion` |
| `mcp-ado-server/` | Azure DevOps reads and writes (REST), with a mock backend | Node, TypeScript | `req2ado-mcp-ado-server` |
| `shared/` | JSON Schema contracts and the generated TypeScript types | | |
| `postgres-initializer/`, `valkey-initializer/` | database and cache images | | `req2ado-postgres`, `req2ado-valkey` |

(The name `mcp-ado-server` is historical: it is a plain REST API, `POST /api/ado/:operation`.)

Data stores: PostgreSQL (jobs, review, audit), Redis/Valkey (queue), Chroma (embeddings).

## Run it locally

With containers: copy `.env.template` to `.env`, fill it in, then `docker compose up -d`. The app is on port 4082, the API on 3001, ingestion on 8010, mcp-ado-server on 4100.

Without containers you need Node 22 with pnpm 9, Python 3.12, Tesseract (with Hebrew), Poppler, LibreOffice, PostgreSQL, Redis and a Chroma server (version pinned in `ingestion/pyproject.toml`).

```bash
pnpm install
pnpm build
pnpm --filter ./mcp-ado-server start:dev
pnpm --filter ./orchestrator start:dev     # after applying orchestrator/prisma/migrations
pnpm --filter ./frontend dev

cd ingestion
pip install -e ".[dev]"
uvicorn app.main:app --port 8010
```

The mock Azure DevOps backend lets you develop without a real server.

## Test

```bash
pnpm test                          # frontend, orchestrator, mcp-ado-server
cd ingestion && pytest             # parsing, leveling, grading
bash scripts/run-golden-e2e.sh --baseline-only
```

Browser tests are in `e2e/`. Accuracy runs are in `ingestion/tests/accuracy/`; prompt evaluations in `ingestion/tests/prompt_evals/`. Run the prompt evaluations for every prompt change.

## Settings

Names only; see `.env.template` for development and `deploy/helm/req2ado/values.yaml` for deployment.

| Group | Variables |
|---|---|
| Models | `LLM_BASE_URL`, `LLM_CHAT_MODEL`, `EMBED_MODEL`, `EMBED_TRANSPORT`, `LLM_REQUEST_TIMEOUT_MS`, `LLM_MODEL_HIDE_PATTERNS`, `LLM_SEND_SEED`, `LLM_SEND_REASONING_EFFORT` |
| Azure DevOps | `ADO_BACKEND`, `ADO_CA_CERT`, `ADO_INITIAL_STATE`, `ADO_API_VERSION_LADDER`, `ADO_CONCURRENCY`, `CUSTOMER_ID_FIELD_CANDIDATES` |
| Secrets | `CREDENTIAL_ENC_KEY` (encrypts stored access tokens), `DATABASE_URL`, `REDIS_URL`, `MCP_BEARER`, `LLM_PROXY_BEARER` |
| Structure engine | `STRUCTURE_ENGINE`, `STRUCTURE_ENGINE_SCOPE`, `STRUCTURE_READING_STORAGE_AUTHORIZED` |
| Limits | `MAX_UPLOAD_SIZE_MB`, `MAX_BATCH_FILES`, `*_CONCURRENCY`, `JOB_RETENTION_MAX_AGE_MS` |
| Diagnostics | `LOG_LEVEL`, `GRADING_TRACE`, `OTEL_SDK_DISABLED` |

## Release

Versions live in each package (`package.json`, `ingestion/pyproject.toml`).

Today (GitHub Actions): after CI passes on `main`, `release.yml` finds the packages changed since their own last version bump and publishes them in order (ingestion, orchestrator with its `-builder` image, mcp-ado-server, frontend), each through `.github/scripts/bump-version.sh`. Postgres and Valkey images have their own workflows.

After the move to Azure DevOps Server, the pipelines there must keep that behaviour and push `linux/amd64` images to the JFrog Docker repository with exact version tags. npm, PyPI, Debian packages and base images must also come through JFrog.

## Deploying

The Helm chart is in `deploy/helm/req2ado`; read its README. Before an upgrade:

- Compare the chart with the installed release.
- Back up the database and the secret holding `CREDENTIAL_ENC_KEY`; without it stored access tokens can't be decrypted.
- Database migrations run from the chart's migrate job before the new services start.

## Product rules

1. The file's own work item tree is the output tree: same items, same nesting, same order. Only Epics are roots; a type may nest under itself. Code never invents a level, regroups or renames.
2. A type or parent stated in the file is final.
3. Items must be useful to a project manager: clean titles without section numbers, no page furniture in descriptions, no catch-all Features.
4. Grading uses only the knowledge base and the model. A category grade is met ÷ judged; the overall grade is the plain average of the graded categories.
5. Nothing is written to Azure DevOps without the reviewer's approval.
6. The structure engine is called the Semantic Structure Engine (SSE); `candidate_c` is its internal identifier only.

## Other documents

`DESIGN.md` is the design system. Dated hand-offs, plans and reports are history, not current specification; most are in `docs/archive/`. `docs/architecture.md` is the original planning document.

## Allowed Azure DevOps servers

Set `ADO_ALLOWED_ORG_URLS` (Helm: `config.ADO_ALLOWED_ORG_URLS`) before deploying. The server named at sign-in decides who the person is, so only listed collections are accepted, and with the value empty nobody can sign in. When upgrading from a release without this check, also end existing sessions (empty the `Session` table) so that everyone signs in again.

## The ingestion service key

`LLM_PROXY_BEARER` is shared by the orchestrator and ingestion, and each now requires it from the other. Ingestion does not start while it is empty; its `/health` and `/ready` probes need no key. Release the orchestrator and ingestion together.
