#!/usr/bin/env bash
#
# Golden end-to-end script for req2ado (Phase 7.5, Task 7).
#
# Runs the REAL full pipeline (ingestion service, mcp-ado-server with
# ADO_BACKEND=mock, orchestrator HTTP API, orchestrator pipeline worker) as
# LOCAL PROCESSES rather than docker-compose. Drives: upload -> dry-run diff
# -> confirm -> re-run with the identical fixture and asserts the second
# run's diff is 100% reuse (proving idempotent re-run, the actual golden-path
# assertion).
#
# All processes/containers this script itself starts are torn down in the
# EXIT trap, on both success and failure.
#
# Note (Phase 8, Task 6): `ingestion` now has a Dockerfile and `pipeline-worker`
# is now a docker-compose service too (see docker-compose.yml) — the exact
# same upload -> diff -> confirm -> re-run -> 100%-reuse assertions have been
# verified to hold when the stack is driven entirely through
# `docker compose up -d --build` instead of local processes. This script is
# intentionally left targeting local processes: it's faster for local dev
# iteration (no image rebuilds) and doesn't need Docker running at all; use
# `docker compose up -d --build` directly for full-stack/production parity
# checks. Both paths are proven-equivalent — pick whichever fits the task.

set -euo pipefail

# --baseline-only: runs steps 1-9 (jobs #1/#2, BASELINE mode) and skips job
# #3 (SURVEY, needs a real chat-capable Ollama model) and job #4 (dedup
# near-duplicate, needs a real embedding model) entirely. Jobs #1/#2's own
# dedup check still runs the SAME code path as always, but with LLM_BASE_URL
# pointed at a deliberately-unreachable placeholder -- the existing fail-open
# dedup design (see dry-run.service.ts's diff()) means a failed embed lookup
# degrades to 'create', which job #1's own assertion already tolerates, and
# job #2's 100%-reuse assertion is satisfied by the exact-hash idempotency
# lookup alone (Postgres, no embed call needed for an identical re-run) --
# so this subset genuinely needs no LLM/Ollama backend at all, making it the
# one part of this script that's viable on a hosted CI runner with no GPU/
# model-pulling step. See docs/architecture.md's CI section.
BASELINE_ONLY=0
if [ "${1:-}" = "--baseline-only" ]; then
  BASELINE_ONLY=1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE="$ROOT_DIR/docs/golden-e2e-fixture.txt"

# Every port can be moved with GOLDEN_* so the script can run beside a developer's own stack (docker compose holds 5432 and 6379, other
# local services hold the rest) without touching it. The defaults are unchanged, so CI is unaffected. The temp containers are named after
# their port, so a run on other ports never reuses or removes the default ones.
PG_PORT="${GOLDEN_PG_PORT:-5432}"
REDIS_PORT="${GOLDEN_REDIS_PORT:-6379}"
PG_CONTAINER="req2ado-temp-pg-${PG_PORT}"
REDIS_CONTAINER="req2ado-temp-redis-${REDIS_PORT}"
STARTED_PG=0
STARTED_REDIS=0

# 8000 is intentionally avoided: on this dev machine it's already bound by
# an unrelated project's Docker container (elisradevops-python-download-service),
# which answers with its own 404 and silently masks a real ingestion-boot
# failure as a false "healthy" if reused.
INGESTION_PORT="${GOLDEN_INGESTION_PORT:-8010}"
MCP_PORT="${GOLDEN_MCP_PORT:-4100}"
ORCH_PORT="${GOLDEN_ORCH_PORT:-3001}"
# Fake ADO identity endpoint, see step 4b below.
FAKE_ADO_PORT="${GOLDEN_FAKE_ADO_PORT:-4102}"

MOCK_DB_DIR="$(mktemp -d /tmp/req2ado-mock-ado.XXXXXX)"
LOG_DIR="$(mktemp -d /tmp/req2ado-e2e-logs.XXXXXX)"

PIDS=()

log() { printf '\n[golden-e2e] %s\n' "$1"; }

cleanup() {
  local exit_code=$?
  log "Cleaning up (exit code $exit_code)..."

  for pid in "${PIDS[@]:-}"; do
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done

  if [ "$STARTED_PG" -eq 1 ]; then
    docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [ "$STARTED_REDIS" -eq 1 ]; then
    docker rm -f "$REDIS_CONTAINER" >/dev/null 2>&1 || true
  fi

  rm -rf "$MOCK_DB_DIR"

  if [ "$exit_code" -ne 0 ]; then
    log "FAILED. Logs preserved at: $LOG_DIR"
  else
    rm -rf "$LOG_DIR"
  fi

  exit "$exit_code"
}
trap cleanup EXIT

wait_for_http() {
  local url="$1"
  local name="$2"
  local tries=60
  for ((i = 0; i < tries; i++)); do
    if curl -sf "$url" >/dev/null 2>&1; then
      log "$name is up ($url)"
      return 0
    fi
    sleep 1
  done
  log "TIMED OUT waiting for $name ($url)"
  return 1
}

# ---------------------------------------------------------------------------
# 1. Postgres + Redis
# ---------------------------------------------------------------------------
if docker ps --format '{{.Names}}' | grep -qx "$PG_CONTAINER"; then
  log "Reusing existing postgres container: $PG_CONTAINER"
else
  log "Starting fresh postgres container on port $PG_PORT"
  docker run -d --name "$PG_CONTAINER" \
    -e POSTGRES_USER=req2ado -e POSTGRES_PASSWORD=req2ado -e POSTGRES_DB=req2ado \
    -p "$PG_PORT:5432" postgres:16-alpine >/dev/null
  STARTED_PG=1
fi

if docker ps --format '{{.Names}}' | grep -qx "$REDIS_CONTAINER"; then
  log "Reusing existing redis container: $REDIS_CONTAINER"
else
  log "Starting fresh redis container on port $REDIS_PORT"
  docker run -d --name "$REDIS_CONTAINER" -p "$REDIS_PORT:6379" redis:7-alpine >/dev/null
  STARTED_REDIS=1
fi

log "Waiting for postgres to accept connections..."
for ((i = 0; i < 30; i++)); do
  if docker exec "$PG_CONTAINER" pg_isready -U req2ado >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

export DATABASE_URL="postgresql://req2ado:req2ado@localhost:${PG_PORT}/req2ado"
export REDIS_URL="redis://localhost:${REDIS_PORT}"
# Required by config.schema.ts (encrypts ExternalCredential rows -- ADO PAT/
# SharePoint token/LLM key) for BOTH the orchestrator app and pipeline-worker
# process below; the latter validates the whole schema eagerly at startup
# (configSchema.parse(process.env) in pipeline.processor.ts) and crashes
# immediately without this. Any non-empty string works -- scrypt derives a
# real key from it (see credential-crypto.ts's deriveKey), no length
# requirement. Shared across both processes like DATABASE_URL/REDIS_URL
# above, so exported once here rather than duplicated per subshell.
export CREDENTIAL_ENC_KEY=dev-only-credential-enc-key

# ---------------------------------------------------------------------------
# 2. Orchestrator: build, migrate
# ---------------------------------------------------------------------------
log "Building orchestrator (prisma generate + nest build)..."
(cd "$ROOT_DIR/orchestrator" && npx prisma generate >"$LOG_DIR/prisma-generate.log" 2>&1)
(cd "$ROOT_DIR/orchestrator" && npx prisma migrate deploy >"$LOG_DIR/prisma-migrate.log" 2>&1)
(cd "$ROOT_DIR/orchestrator" && npx nest build >"$LOG_DIR/nest-build.log" 2>&1)

# No user seed step: the User table was dropped in the login-simplification
# round (CR4 of the corrected work plan) — Job no longer has a userId column
# at all, since the ADO org URL + PAT ARE the identity (DocGen pattern), not
# an app-level session/user row.

# ---------------------------------------------------------------------------
# 3. Ingestion service (Python/FastAPI)
# ---------------------------------------------------------------------------
log "Starting ingestion service on :$INGESTION_PORT"
(
  cd "$ROOT_DIR/ingestion"
  # ORCHESTRATOR_URL/LLM_PROXY_BEARER: SURVEY mode (job #3, added for the
  # SURVEY golden scenario) calls back into the orchestrator's /llm/chat
  # proxy — LLM_PROXY_BEARER here must match the value the orchestrator
  # process below checks incoming requests against.
  export ORCHESTRATOR_URL="http://localhost:${ORCH_PORT}"
  export LLM_PROXY_BEARER=dev-only-llm-proxy-bearer
  # CHROMA_PERSIST_PATH: isolate this run's vector store under LOG_DIR (which
  # the EXIT trap removes) rather than ingestion's default ./.req2ado/vectors
  # — otherwise job #1's items persist across script runs and can produce
  # spurious dedup_skip matches on what should be a clean-state job #1.
  export CHROMA_PERSIST_PATH="$LOG_DIR/vectors"
  # The explicit emergency rollback (STRUCTURE_ENGINE=legacy): this script drives the legacy builders through the API with a mock ADO
  # and no model, which cannot make a Candidate C reading. Candidate C, the default engine, is covered by tests/test_structure_integration.py
  # (preview -> claim -> both modes) and the controller's submit tests; this run proves the rollback path end to end.
  export STRUCTURE_ENGINE=legacy
  # shellcheck disable=SC1091
  source .venv/bin/activate
  exec uvicorn app.main:app --port "$INGESTION_PORT" --host 127.0.0.1
) >"$LOG_DIR/ingestion.log" 2>&1 &
PIDS+=($!)

# ---------------------------------------------------------------------------
# 4. mcp-ado-server (mock ADO backend)
# ---------------------------------------------------------------------------
log "Starting mcp-ado-server on :$MCP_PORT (ADO_BACKEND=mock)"
(
  cd "$ROOT_DIR/mcp-ado-server"
  export PORT="$MCP_PORT"
  export ADO_BACKEND=mock
  export MCP_BEARER=dev-local-only
  export MOCK_DB_PATH="$MOCK_DB_DIR/mock_ado.sqlite"
  exec npx tsx src/index.ts
) >"$LOG_DIR/mcp-ado-server.log" 2>&1 &
PIDS+=($!)

# ---------------------------------------------------------------------------
# 4b. Fake ADO identity endpoint -- POST /auth/login (see AuthGuard, the
#     global session guard every non-@Public() route now requires) validates
#     a PAT by calling the REAL ADO connectionData REST endpoint directly
#     (AdoPatProvider.validateAndIdentify), NOT through mcp-ado-server's mock
#     backend -- mcp-ado-server only speaks its own MCP tool protocol, it
#     doesn't serve a raw ADO REST API shape. This tiny stub exists purely so
#     login has something real to validate against; it accepts any PAT
#     (Basic auth header is read by AdoPatProvider but never checked here --
#     matching mcp-ado-server's own mock-backend "accept anything" spirit)
#     and always answers with the same fake identity.
# ---------------------------------------------------------------------------
log "Starting fake ADO identity endpoint on :$FAKE_ADO_PORT (for /auth/login only)"
cat >"$MOCK_DB_DIR/fake-ado-identity.js" <<JS
const http = require('http');
http
  .createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ authenticatedUser: { descriptor: 'mock-user-descriptor', providerDisplayName: 'Golden E2E Mock User' } }));
  })
  .listen(${FAKE_ADO_PORT});
JS
(exec node "$MOCK_DB_DIR/fake-ado-identity.js") >"$LOG_DIR/fake-ado-identity.log" 2>&1 &
PIDS+=($!)

# ---------------------------------------------------------------------------
# 5. Orchestrator main HTTP app
# ---------------------------------------------------------------------------
log "Starting orchestrator HTTP app on :$ORCH_PORT"
(
  cd "$ROOT_DIR/orchestrator"
  export PORT="$ORCH_PORT"
  export DATABASE_URL
  export REDIS_URL
  export MCP_URL="http://localhost:${MCP_PORT}"
  export MCP_BEARER=dev-local-only
  if [ "$BASELINE_ONLY" -eq 1 ]; then
    # No job in this subset needs a real chat or embedding model to reach
    # its assertions (see the --baseline-only comment above) -- point at a
    # deliberately-unreachable placeholder so this script never depends on
    # a local Ollama being installed/running, the one thing that would make
    # it unusable on a hosted CI runner.
    export LLM_BASE_URL="http://localhost:19999/v1"
    export LLM_CHAT_MODEL=unreachable-in-baseline-only-mode
    export EMBED_MODEL=unreachable-in-baseline-only-mode
  else
    # LLM_BASE_URL/LLM_CHAT_MODEL: point at a real local Ollama so the SURVEY
    # scenario (job #3) below can genuinely generate hierarchy + requirement
    # text, not a fake/unreachable placeholder. BASELINE jobs #1/#2 never call
    # the LLM proxy, so this has no effect on them. llama3.2:1b was tried first
    # and is NOT reliable enough for infer_hierarchy on real (non-trivial)
    # text — observed wrapping the JSON array in a {"nodes": [...]} object and
    # hallucinating node types/ids outside the real outline. gemma4:12b follows
    # the prompt correctly (clean array, valid enum types, no invented ids) —
    # confirmed by direct testing against this exact fixture's outline before
    # wiring it in here. Slower (~7 min cold-start on this CPU-only box; see
    # poll_job_status's tries below), but correct.
    export LLM_BASE_URL="http://localhost:11434/v1"
    export LLM_CHAT_MODEL=gemma4:12b
    # EMBED_MODEL: real, locally-pulled Ollama embedding model — the dedup
    # scenario (job #4, Task 9) calls this via the /llm/embed proxy. A
    # placeholder name here 404s against a real Ollama instance.
    export EMBED_MODEL=all-minilm
  fi
  export LLM_PROXY_BEARER=dev-only-llm-proxy-bearer
  export EMBED_TRANSPORT=ollama
  export EMBED_PATH=/api/embed
  export INGESTION_BASE_URL="http://localhost:${INGESTION_PORT}"
  exec node dist/main.js
) >"$LOG_DIR/orchestrator.log" 2>&1 &
PIDS+=($!)

# ---------------------------------------------------------------------------
# 6. Orchestrator pipeline worker (separate BullMQ worker process)
# ---------------------------------------------------------------------------
log "Starting orchestrator pipeline worker (separate process)"
(
  cd "$ROOT_DIR/orchestrator"
  export DATABASE_URL
  export REDIS_URL
  export MCP_URL="http://localhost:${MCP_PORT}"
  export MCP_BEARER=dev-local-only
  export LLM_BASE_URL="http://localhost:9999"
  export LLM_CHAT_MODEL=dev-unused-chat-model
  export LLM_PROXY_BEARER=dev-only-llm-proxy-bearer
  export EMBED_MODEL=all-minilm
  export EMBED_TRANSPORT=ollama
  export EMBED_PATH=/api/embed
  export INGESTION_BASE_URL="http://localhost:${INGESTION_PORT}"
  exec node dist/modules/pipeline/pipeline-worker.main.js
) >"$LOG_DIR/pipeline-worker.log" 2>&1 &
PIDS+=($!)

# ---------------------------------------------------------------------------
# 7. Wait for readiness
# ---------------------------------------------------------------------------
wait_for_http "http://localhost:${INGESTION_PORT}/health" "ingestion"
wait_for_http "http://localhost:${MCP_PORT}/health" "mcp-ado-server"
wait_for_http "http://localhost:${FAKE_ADO_PORT}/_apis/connectionData" "fake ADO identity endpoint"
wait_for_http "http://localhost:${ORCH_PORT}/health" "orchestrator"

# The pipeline worker has no HTTP health endpoint (it's a BullMQ consumer,
# not a server) — give it a moment to connect to Redis and log its startup
# banner before we enqueue anything.
sleep 2
if ! grep -q "listening for jobs" "$LOG_DIR/pipeline-worker.log" 2>/dev/null; then
  log "Pipeline worker did not print its startup banner yet — log so far:"
  cat "$LOG_DIR/pipeline-worker.log" || true
fi

AREA_PATH="Project\\GoldenE2E"
# jobs.controller.ts requires adoProject explicitly since commit fce89dc
# (ADO project moved from a server-wide default to an explicit per-job
# column) -- the real UI (NewJobWizard.tsx/BatchJobWizard.tsx) already
# sends it; this script fell behind. Must match AREA_PATH's own first
# `\`-delimited segment, same validation jobs.controller.ts applies.
ADO_PROJECT="Project"

# ---------------------------------------------------------------------------
# 7b. Log in -- every route below is behind the global session AuthGuard.
#     adoOrgUrl points at the fake identity stub from step 4b; any non-empty
#     PAT is accepted (the stub never checks the Authorization header).
# ---------------------------------------------------------------------------
log "Logging in (session cookie for all subsequent requests)"
COOKIE_JAR="$MOCK_DB_DIR/cookies.txt"
LOGIN_RESPONSE="$(curl -sf -c "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"adoOrgUrl\":\"http://localhost:${FAKE_ADO_PORT}\",\"pat\":\"dev-only-golden-e2e-pat\"}")"
log "Logged in as: $LOGIN_RESPONSE"

# ---------------------------------------------------------------------------
# 8. First job: submit -> poll diff_ready -> confirm -> assert createdCount
# ---------------------------------------------------------------------------
poll_job_status() {
  local job_id="$1"
  # 3900 tries * 1s = 65 min. BASELINE jobs (#1/#2) finish in well under
  # this; the SURVEY job (#3) needs the headroom — gemma4:12b's two
  # sequential LLM calls (infer_hierarchy + generate_requirements_for_document)
  # took anywhere from ~7 min to 10+ min per call cold-start during
  # verification on GPU/CPU-contended local hardware. --baseline-only never
  # runs job #3, so a much shorter ceiling gives faster CI feedback on a
  # genuine hang instead of waiting out the full 65 minutes.
  local tries=3900
  if [ "$BASELINE_ONLY" -eq 1 ]; then
    tries=120
  fi
  for ((i = 0; i < tries; i++)); do
    local body http_status
    # Status and body are read explicitly so a failed poll says why in the log (curl -f only gives exit code 22).
    body="$(curl -sS -w '\n%{http_code}' -b "$COOKIE_JAR" "http://localhost:${ORCH_PORT}/jobs/${job_id}")"
    http_status="${body##*$'\n'}"
    body="${body%$'\n'*}"
    if [ "$http_status" -ge 400 ]; then
      log "Polling job $job_id failed: HTTP $http_status: $body" >&2
      return 1
    fi
    local status
    status="$(echo "$body" | jq -r '.status')"
    if [ "$status" = "diff_ready" ] || [ "$status" = "failed" ]; then
      echo "$body"
      return 0
    fi
    sleep 1
  done
  log "TIMED OUT waiting for job $job_id to reach diff_ready"
  return 1
}

log "Submitting job #1 (baseline fixture)"
JOB1_RESPONSE="$(curl -sf -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs" \
  -F "file=@${FIXTURE}" \
  -F "areaPath=${AREA_PATH}" \
  -F "adoProject=${ADO_PROJECT}")"
JOB1_ID="$(echo "$JOB1_RESPONSE" | jq -r '.jobId')"
log "Job #1 id: $JOB1_ID"

JOB1_BODY="$(poll_job_status "$JOB1_ID")"
JOB1_STATUS="$(echo "$JOB1_BODY" | jq -r '.status')"
log "Job #1 status: $JOB1_STATUS"
if [ "$JOB1_STATUS" != "diff_ready" ]; then
  log "Job #1 did not reach diff_ready. Body: $JOB1_BODY"
  log "--- orchestrator.log ---"; tail -n 80 "$LOG_DIR/orchestrator.log" || true
  log "--- pipeline-worker.log ---"; tail -n 80 "$LOG_DIR/pipeline-worker.log" || true
  log "--- ingestion.log ---"; tail -n 80 "$LOG_DIR/ingestion.log" || true
  exit 1
fi

JOB1_DIFF_ACTIONS="$(echo "$JOB1_BODY" | jq -r '.dryRunDiff[].action')"
log "Job #1 dry-run diff actions: $(echo "$JOB1_DIFF_ACTIONS" | tr '\n' ' ')"
if ! echo "$JOB1_DIFF_ACTIONS" | grep -q "create"; then
  log "ASSERTION FAILED: expected job #1's dry-run diff to contain at least one 'create' action"
  exit 1
fi

# Plan S2: a write names the versions of the summary it approves, as the review page does (confirm without them is 409
# review_version_required). They come from the write preview the reviewer saw.
review_versions() { # <job id> -> the confirm body {"diffVersion":N,"destinationVersion":M}
  curl -sS -b "$COOKIE_JAR" "http://localhost:${ORCH_PORT}/jobs/$1/write-preview" | jq -c '{diffVersion, destinationVersion}'
}
# BE-016: confirm answers once the Write is queued ({"status":"writing","queued":true,"createdCount":0}); the write worker then runs it and
# the job ends 'succeeded', or back on 'diff_ready' when the write failed (safe to retry). Follow it to the end, as the review page does.
wait_for_write() { # <job id> -> the written job; fails unless the write succeeded
  local id="$1" body status
  for ((i = 0; i < 120; i++)); do
    body="$(curl -sS -b "$COOKIE_JAR" "http://localhost:${ORCH_PORT}/jobs/${id}")" || { log "Polling job $id after its write failed" >&2; return 1; }
    status="$(echo "$body" | jq -r '.status')"
    if [ "$status" = "succeeded" ]; then
      echo "$body"
      return 0
    fi
    if [ "$status" != "writing" ]; then
      log "The write of job $id ended on '$status', not 'succeeded'" >&2
      log "--- pipeline-worker.log ---" >&2; tail -n 80 "$LOG_DIR/pipeline-worker.log" >&2 || true
      return 1
    fi
    sleep 1
  done
  log "TIMED OUT waiting for the write of job $id" >&2
  return 1
}
log "Confirming job #1"
# The fixture's "1 Perimeter Intrusion Detection" is a heading (a numbered title on a line of its own): its statement has no code, so no
# Customer ID, and the write gate (409 fix_before_writing) wants that counted notice accepted first, as a reviewer does (see write_job).
curl -sS -b "$COOKIE_JAR" -X PATCH "http://localhost:${ORCH_PORT}/jobs/${JOB1_ID}/warnings/acknowledged" \
  -H 'Content-Type: application/json' -d '{"kind":"missing_source_reference","acknowledged":true}' >/dev/null || true
CONFIRM1_RESPONSE="$(curl -sf -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs/${JOB1_ID}/confirm" \
  -H 'Content-Type: application/json' -d "$(review_versions "$JOB1_ID")")"
log "Job #1 confirm response: $CONFIRM1_RESPONSE"
JOB1_WRITTEN="$(wait_for_write "$JOB1_ID")" || exit 1
CONFIRM1_CREATED_COUNT="$(echo "$JOB1_WRITTEN" | jq -r '.createdItemCount')"
log "Job #1 written: $CONFIRM1_CREATED_COUNT item(s) created"
if [ "$CONFIRM1_CREATED_COUNT" -lt 1 ]; then
  log "ASSERTION FAILED: expected createdCount >= 1, got $CONFIRM1_CREATED_COUNT"
  exit 1
fi

# ---------------------------------------------------------------------------
# 9. Second job: identical fixture -> expect ALL entries to be 'reuse'
# ---------------------------------------------------------------------------
log "Submitting job #2 (identical fixture, same areaPath, no customerId — idempotency re-run check)"
JOB2_RESPONSE="$(curl -sf -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs" \
  -F "file=@${FIXTURE}" \
  -F "areaPath=${AREA_PATH}" \
  -F "adoProject=${ADO_PROJECT}")"
JOB2_ID="$(echo "$JOB2_RESPONSE" | jq -r '.jobId')"
log "Job #2 id: $JOB2_ID"

JOB2_BODY="$(poll_job_status "$JOB2_ID")"
JOB2_STATUS="$(echo "$JOB2_BODY" | jq -r '.status')"
log "Job #2 status: $JOB2_STATUS"
if [ "$JOB2_STATUS" != "diff_ready" ]; then
  log "Job #2 did not reach diff_ready. Body: $JOB2_BODY"
  exit 1
fi

JOB2_DIFF="$(echo "$JOB2_BODY" | jq -c '.dryRunDiff')"
JOB2_NON_REUSE_COUNT="$(echo "$JOB2_BODY" | jq '[.dryRunDiff[] | select(.action != "reuse")] | length')"
JOB2_ENTRY_COUNT="$(echo "$JOB2_BODY" | jq '.dryRunDiff | length')"
log "Job #2 dry-run diff: $JOB2_DIFF"

if [ "$JOB2_ENTRY_COUNT" -lt 1 ]; then
  log "ASSERTION FAILED: expected job #2's dry-run diff to have at least one entry"
  exit 1
fi
if [ "$JOB2_NON_REUSE_COUNT" -ne 0 ]; then
  log "ASSERTION FAILED: expected ALL of job #2's diff entries to be 'reuse' (idempotent re-run), found $JOB2_NON_REUSE_COUNT non-reuse entr(y/ies)"
  exit 1
fi

log "GOLDEN E2E PASSED: job #1 created $CONFIRM1_CREATED_COUNT work item(s); job #2's re-run diff was 100% reuse ($JOB2_ENTRY_COUNT/$JOB2_ENTRY_COUNT entries)."

# ---------------------------------------------------------------------------
# 9b. Follow-up files (content-aware identity). A later version of a customer file must be matched by what its items SAY, not where they sit:
#     an unchanged requirement is reused (even in a renamed file with a longer intro), an edited one is reused AND flagged changedSinceWritten
#     (nothing is updated in Azure DevOps), a new one is created, and the reviewer can still create a flagged one as a new item.
#     BASELINE only, so it needs no model: the exact identity match runs before the similarity check.
# ---------------------------------------------------------------------------
req_field() { # <job body> <title> <jq field>
  echo "$1" | jq -r --arg t "$2" --arg f "$3" '[.dryRunDiff[] | select(.type=="Requirement" and .title==$t)][0] | .[$f] // empty'
}
written_ado_id() { # <job body after confirm> <title>
  local local_id
  local_id="$(echo "$1" | jq -r --arg t "$2" '[.dryRunDiff[] | select(.type=="Requirement" and .title==$t)][0].localId')"
  echo "$1" | jq -r --arg id "$local_id" '[.writtenItems[] | select(.localId==$id)][0].adoId // empty'
}
assert_eq() { # <label> <actual> <expected>
  if [ "$2" != "$3" ]; then
    log "ASSERTION FAILED: $1: expected '$3', got '$2'"
    exit 1
  fi
}
write_job() { # <job id>: accept the counted "no Customer ID" warning the way a reviewer does, write, and say why a refusal happened
  local id="$1" body status
  # A Markdown file has no Customer IDs: the write gate (409 fix_before_writing) wants that one counted notice accepted first.
  curl -sS -b "$COOKIE_JAR" -X PATCH "http://localhost:${ORCH_PORT}/jobs/${id}/warnings/acknowledged" \
    -H 'Content-Type: application/json' -d '{"kind":"missing_source_reference","acknowledged":true}' >/dev/null || true
  body="$(curl -sS -w '\n%{http_code}' -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs/${id}/confirm" \
    -H 'Content-Type: application/json' -d "$(review_versions "$id")")"
  status="${body##*$'\n'}"
  body="${body%$'\n'*}"
  if [ "$status" -ge 400 ]; then
    log "Writing job $id was refused: HTTP $status: $body" >&2
    return 1
  fi
  wait_for_write "$id" >/dev/null || return 1
  echo "$body"
}
submit_md() { # <file> <upload name>
  # The status and body are read explicitly so a rejected submit says WHY in the log, not only curl's exit code 22.
  local response status body
  response="$(curl -q -sS -w '\n%{http_code}' -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs" \
    -F "file=@$1;filename=$2" -F "areaPath=${AREA_PATH}" -F "adoProject=${ADO_PROJECT}")"
  status="${response##*$'\n'}"
  body="${response%$'\n'*}"
  if [ "$status" -ge 400 ]; then
    log "Submitting $2 was rejected: HTTP $status: $body" >&2
    return 1
  fi
  echo "$body" | jq -r '.jobId'
}

log "Submitting job #5 (follow-up v1) and writing it"
JOB5_ID="$(submit_md "$ROOT_DIR/docs/golden-e2e-follow-up-v1.md" follow-up-v1.md)"
JOB5_BODY="$(poll_job_status "$JOB5_ID")"
assert_eq "job #5 status" "$(echo "$JOB5_BODY" | jq -r '.status')" "diff_ready"
write_job "$JOB5_ID" >/dev/null
JOB5_WRITTEN="$(curl -sf -b "$COOKIE_JAR" "http://localhost:${ORCH_PORT}/jobs/${JOB5_ID}")"
POWER_ADO_ID="$(written_ado_id "$JOB5_WRITTEN" Power)"
LOGGING_ADO_ID="$(written_ado_id "$JOB5_WRITTEN" Logging)"
if [ -z "$POWER_ADO_ID" ] || [ -z "$LOGGING_ADO_ID" ]; then
  log "ASSERTION FAILED: job #5 wrote no Power/Logging requirement (Power=$POWER_ADO_ID Logging=$LOGGING_ADO_ID)"
  exit 1
fi

log "Submitting job #6 (follow-up v2: renamed file, longer intro, Power edited, Safety added)"
JOB6_ID="$(submit_md "$ROOT_DIR/docs/golden-e2e-follow-up-v2.md" renamed-follow-up-v2.md)"
JOB6_BODY="$(poll_job_status "$JOB6_ID")"
assert_eq "job #6 status" "$(echo "$JOB6_BODY" | jq -r '.status')" "diff_ready"
assert_eq "unchanged requirement (Logging) is reused despite the renamed file and the longer intro" "$(req_field "$JOB6_BODY" Logging action)" "reuse"
assert_eq "Logging reuses the item job #5 wrote" "$(req_field "$JOB6_BODY" Logging existingAdoId)" "$LOGGING_ADO_ID"
assert_eq "an unchanged requirement is not flagged" "$(req_field "$JOB6_BODY" Logging changedSinceWritten)" ""
assert_eq "edited requirement (Power) is reused, not hidden" "$(req_field "$JOB6_BODY" Power action)" "reuse"
assert_eq "Power matches the item job #5 wrote" "$(req_field "$JOB6_BODY" Power existingAdoId)" "$POWER_ADO_ID"
assert_eq "the edited requirement is flagged as changed since it was written" "$(req_field "$JOB6_BODY" Power changedSinceWritten)" "true"
assert_eq "a new requirement (Safety) is created" "$(req_field "$JOB6_BODY" Safety action)" "create"
assert_eq "the changed_since_written warning names the item" "$(echo "$JOB6_BODY" | jq -r '[.warnings[] | select(.kind=="changed_since_written")] | length')" "1"

log "Creating the flagged Power requirement as a new item (the reviewer's escape), then writing job #6"
POWER_LOCAL_ID="$(echo "$JOB6_BODY" | jq -r '[.dryRunDiff[] | select(.type=="Requirement" and .title=="Power")][0].localId')"
curl -sf -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs/${JOB6_ID}/diff/${POWER_LOCAL_ID}/duplicate-override" \
  -H 'Content-Type: application/json' -d '{"linkTree":true,"relateToExisting":false}' >/dev/null
CONFIRM6_RESPONSE="$(write_job "$JOB6_ID")"
JOB6_WRITTEN="$(curl -sf -b "$COOKIE_JAR" "http://localhost:${ORCH_PORT}/jobs/${JOB6_ID}")"
NEW_POWER_ADO_ID="$(written_ado_id "$JOB6_WRITTEN" Power)"
if [ -z "$NEW_POWER_ADO_ID" ] || [ "$NEW_POWER_ADO_ID" = "$POWER_ADO_ID" ]; then
  log "ASSERTION FAILED: the 'create as new item' choice should have written a NEW Power item (old=$POWER_ADO_ID new=$NEW_POWER_ADO_ID)"
  exit 1
fi
log "GOLDEN E2E PASSED (follow-up): renamed file reused unchanged items, flagged the edited one, created the new one, and 'create as new item' wrote a separate item ($(echo "$CONFIRM6_RESPONSE" | jq -c .))."

if [ "$BASELINE_ONLY" -eq 1 ]; then
  log "GOLDEN E2E (BASELINE-ONLY) PASSED: skipping job #3 (SURVEY) and job #4 (dedup near-duplicate) -- both need a real Ollama backend, see --baseline-only's own comment."
  exit 0
fi

# ---------------------------------------------------------------------------
# 10. Third job: SURVEY mode against an informal, unstructured fixture —
#     proves Tasks 1-4 (LLM hierarchy inference + batched requirement
#     formalization + mode threading) compose end-to-end against the real
#     mock ADO backend and a real local LLM.
# ---------------------------------------------------------------------------
log "Submitting job #3 (SURVEY mode, informal fixture)"
JOB3_RESPONSE=$(curl -sf -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs" \
  -F "file=@${ROOT_DIR}/docs/golden-e2e-survey-fixture.txt" \
  -F "areaPath=${AREA_PATH}" \
  -F "adoProject=${ADO_PROJECT}" \
  -F "mode=survey")
JOB3_ID="$(echo "$JOB3_RESPONSE" | jq -r '.jobId')"
log "Job #3 id: $JOB3_ID"

JOB3_BODY="$(poll_job_status "$JOB3_ID")"
JOB3_STATUS="$(echo "$JOB3_BODY" | jq -r '.status')"
if [ "$JOB3_STATUS" != "diff_ready" ]; then
  log "Job #3 (SURVEY) did not reach diff_ready. Body: $JOB3_BODY"
  exit 1
fi

JOB3_TITLES="$(echo "$JOB3_BODY" | jq -r '.dryRunDiff[].title')"
log "Job #3 (SURVEY) generated titles: $JOB3_TITLES"
if [ -z "$JOB3_TITLES" ]; then
  log "ASSERTION FAILED: SURVEY job produced no titled nodes at all"
  exit 1
fi

# ---------------------------------------------------------------------------
# 11. Fourth job: BASELINE mode, a NEAR-duplicate (not identical) of job #1's
#     fixture against the same areaPath — proves Tasks 6-8 (embedding dedup
#     check wired into the dry-run diff, real vector-store upsert on confirm)
#     compose end-to-end. A near-duplicate misses the exact-hash idempotency
#     lookup (different bytes, different sourceHash) but should still match
#     job #1's already-upserted embedding above the 0.90 similarity threshold.
# ---------------------------------------------------------------------------
log "Submitting job #4 (BASELINE mode, near-duplicate of job #1's fixture — dedup check)"
JOB4_RESPONSE="$(curl -sf -b "$COOKIE_JAR" -X POST "http://localhost:${ORCH_PORT}/jobs" \
  -F "file=@${ROOT_DIR}/docs/golden-e2e-near-duplicate-fixture.txt" \
  -F "areaPath=${AREA_PATH}" \
  -F "adoProject=${ADO_PROJECT}")"
JOB4_ID="$(echo "$JOB4_RESPONSE" | jq -r '.jobId')"
log "Job #4 id: $JOB4_ID"

JOB4_BODY="$(poll_job_status "$JOB4_ID")"
JOB4_STATUS="$(echo "$JOB4_BODY" | jq -r '.status')"
if [ "$JOB4_STATUS" != "diff_ready" ]; then
  log "Job #4 (dedup) did not reach diff_ready. Body: $JOB4_BODY"
  exit 1
fi

JOB4_DIFF="$(echo "$JOB4_BODY" | jq -c '.dryRunDiff')"
JOB4_DEDUP_SKIP_COUNT="$(echo "$JOB4_BODY" | jq '[.dryRunDiff[] | select(.action == "dedup_skip")] | length')"
log "Job #4 dry-run diff: $JOB4_DIFF"
if [ "$JOB4_DEDUP_SKIP_COUNT" -lt 1 ]; then
  log "ASSERTION FAILED: expected job #4's near-duplicate diff to contain at least one 'dedup_skip' action"
  exit 1
fi

log "GOLDEN E2E PASSED (dedup): job #4's near-duplicate diff flagged $JOB4_DEDUP_SKIP_COUNT node(s) as dedup_skip."

log "GOLDEN E2E (SURVEY) PASSED: job #3 produced $(echo "$JOB3_BODY" | jq '.dryRunDiff | length') node(s) from an informal fixture."
