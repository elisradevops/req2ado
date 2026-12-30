# How req2ado works

## The path of a job

```mermaid
flowchart LR
  UP[Upload] --> PA[Parse] --> ST[Structure] --> LV[Level] --> DD[Duplicate check] --> RV[Review] --> WR[Write to Azure DevOps]
  KB[(Knowledge base)] --> LV
  KB --> RV
```

| Step | What happens | Code |
|---|---|---|
| Upload | the file and the job options are stored; the job is queued in Redis | `orchestrator/src/modules/pipeline/jobs.controller.ts`, `jobs.service.ts` |
| Parse | the file becomes blocks, tables and figures; scans are read with OCR | `ingestion/app/loaders/` |
| Structure | the file's own rules and structure are read | `ingestion/app/study/`, `ingestion/app/structure/` |
| Level | items are placed as Epic, Feature and Requirement, and graded | `ingestion/app/leveling/`, `ingestion/app/survey/` |
| Duplicate check | items are compared with what already exists | `ingestion/app/dedup/`, `dedup-upsert.ts` |
| Review | the reviewer goes through a wizard: warnings, fixes, then final review | `frontend/src/pages/JobDetail.tsx`, `review-decisions.service.ts`, `review-edits.service.ts` |
| Write | approved items are written by the worker, once, with recovery after a failure | `write.processor.ts`, `write-plan.ts`, `write-recovery.ts`, `mcp-ado-server/` |

The pipeline itself is `orchestrator/src/modules/pipeline/pipeline.worker.ts`; progress reaches the browser through server-sent events.

## Job status

`pending` → `running` → `diff_ready` (in review) → `writing` → `succeeded`. Other ends: `failed`, `rejected`, `cancelled`. A write that fails returns the job to `diff_ready`; items already written are remembered and not written twice. Status changes are guarded in the database (a conditional update), so two actions can't both take a job.

## Models

The orchestrator is the only service that calls the model endpoint. Ingestion sends its model requests through the orchestrator's proxy, which redacts them first and limits how many run at once per server (`orchestrator/src/modules/llm/`). The endpoint is OpenAI-compatible (for example Open WebUI).

- Models differ in what they accept: capabilities are looked up per model family (`model-capabilities.ts`). Don't rely on one model's special flags.
- A call has to finish within the endpoint's time limit, so long work is split into parts and a part that times out is split again, not resent.
- Measure model behaviour on the models you actually deploy.

## Structure engine (SSE)

The Semantic Structure Engine is selected with `STRUCTURE_ENGINE` (`sse`, or its internal identifier `candidate_c`); the other engine is the fallback. It reads requirements, sections and context with a reference to the exact source text of each; its output contract is `ingestion/app/structure/CONTRACT.md`. It needs `STRUCTURE_READING_STORAGE_AUTHORIZED=true`, because it stores readings for a limited time. Judge it on accuracy, not on whether a job finished.

## Knowledge base and grading

Knowledge base files are ingested per user and for the organisation. Conditions are taken from them in their own words, and the model grades every item against them with the item's parents and children as context. `GRADING_TRACE=true` logs one line per graded condition, without item text.

## Security

- Users sign in with an Azure DevOps access token. Stored tokens are encrypted with `CREDENTIAL_ENC_KEY`.
- A job, its chat and its decisions belong to their owner; administrators are chosen inside the app (the first one claims the role with a code from the log).
- Never log tokens or document text.

## Contracts between services

Shared shapes are defined once in `shared/schemas/` and generated into TypeScript (`shared/ts`) and Python. Change the schema, regenerate, and update both sides.
