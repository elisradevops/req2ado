#!/usr/bin/env bash
set -euo pipefail

# Plan S7: the acceptance harness lives in the repo. Everything it writes (logs, mock ADO db, fixtures, screenshots, results) goes to
# ACCEPT_OUT (default: a fresh temp dir), never into the repo.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$HERE/../.." && pwd)"
SCRATCH_DIR="$HERE"
ACCEPT_OUT="${ACCEPT_OUT:-$(mktemp -d -t req2ado-accept)}"
export ACCEPT_OUT
LOG_DIR="$ACCEPT_OUT/logs"
MOCK_DB_DIR="$ACCEPT_OUT/mockdb"
FIXTURE_DIR="$ACCEPT_OUT/fixtures"
echo "[closure] output in $ACCEPT_OUT"
rm -rf "$LOG_DIR" "$MOCK_DB_DIR" "$FIXTURE_DIR"
mkdir -p "$LOG_DIR" "$MOCK_DB_DIR" "$FIXTURE_DIR"

# A second stack can run beside the first (a real-model run and a stub run at once): ACCEPT_PORT_OFFSET moves every port, ACCEPT_INSTANCE
# names its containers.
OFF="${ACCEPT_PORT_OFFSET:-0}"
INST="${ACCEPT_INSTANCE:-}"
PG_PORT=$((15436 + OFF))
REDIS_PORT=$((16386 + OFF))
MCP_TARGET_PORT=$((14108 + OFF))
MCP_PROXY_PORT=$((14107 + OFF))
STUB_PORT=$((14109 + OFF))
INGESTION_PORT=$((18116 + OFF))
ORCH_PORT=$((13106 + OFF))
WEB_PORT=$((14183 + OFF))

PG_CONTAINER="req2ado-accept-pg${INST}"
REDIS_CONTAINER="req2ado-accept-redis${INST}"
INGESTION_CONTAINER="req2ado-accept-ingestion${INST}"
PIDS=()

cleanup() {
  local exit_code=$?
  echo "[closure] Cleaning up (exit $exit_code)..."
  for pid in "${PIDS[@]:-}"; do
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
  docker rm -f "$REDIS_CONTAINER" >/dev/null 2>&1 || true
  [ "${INGESTION_DOCKER:-}" = "1" ] && docker logs "$INGESTION_CONTAINER" >"$LOG_DIR/ingestion.log" 2>&1 || true
  [ "${KEEP_INGESTION:-}" = "1" ] || docker rm -f "$INGESTION_CONTAINER" >/dev/null 2>&1 || true
  [ "${KEEP_MOCKDB:-}" = "1" ] || rm -rf "$MOCK_DB_DIR"
  echo "[closure] Done."
  exit "$exit_code"
}
trap cleanup EXIT

wait_for_http() {
  local url="$1"
  for ((i = 0; i < 60; i++)); do
    if curl -sf "$url" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "[closure] TIMEOUT waiting for $url"
  return 1
}

(cd "$ROOT_DIR/ingestion" && .venv/bin/python "$SCRATCH_DIR/generate-large-review-fixture.py" "$FIXTURE_DIR")
(cd "$ROOT_DIR/ingestion" && .venv/bin/python "$SCRATCH_DIR/generate-fixtures.py" "$FIXTURE_DIR")
(cd "$ROOT_DIR/ingestion" && .venv/bin/python "$SCRATCH_DIR/generate-node-details-fixture.py" "$FIXTURE_DIR")
# Plan S7: one small sample of every supported format (same content), plus the large document, for the format matrix.
(cd "$ROOT_DIR/ingestion" && .venv/bin/python "$SCRATCH_DIR/generate-format-samples.py" "$ACCEPT_OUT/formats" "${LEGACY_XLS:-}" "${LEGACY_DOC:-}")
(cd "$ROOT_DIR/ingestion" && .venv/bin/python "$SCRATCH_DIR/generate-large-review-fixture.py" "$ACCEPT_OUT/formats")
(cd "$ROOT_DIR/ingestion" && .venv/bin/python "$SCRATCH_DIR/generate-large-parts-fixture.py" "$ACCEPT_OUT/large")
(cd "$ROOT_DIR/ingestion" && .venv/bin/python "$SCRATCH_DIR/generate-customer-shaped-fixture.py" "$ACCEPT_OUT/customer")
mkdir -p "$ACCEPT_OUT/screens"

docker rm -f "$PG_CONTAINER" "$REDIS_CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$PG_CONTAINER" -e POSTGRES_USER=req2ado -e POSTGRES_PASSWORD=req2ado -e POSTGRES_DB=req2ado -p "${PG_PORT}:5432" postgres:16-alpine >/dev/null
docker run -d --name "$REDIS_CONTAINER" -p "${REDIS_PORT}:6379" redis:7-alpine >/dev/null

for ((i = 0; i < 30; i++)); do
  if docker exec "$PG_CONTAINER" pg_isready -U req2ado >/dev/null 2>&1; then break; fi
  sleep 1
done

export DATABASE_URL="postgresql://req2ado:req2ado@127.0.0.1:${PG_PORT}/req2ado"
export REDIS_URL="redis://127.0.0.1:${REDIS_PORT}"
export CREDENTIAL_ENC_KEY="dev-only-credential-enc-key"
export MCP_BEARER="dev-local-only"
export LLM_PROXY_BEARER="dev-only-llm-proxy-bearer"
export LLM_TOKEN_ENCRYPTION_KEY="dev-only-llm-token-enc-key"

# The stack runs built code (dist), so it is built from this checkout first: a stale dist once gave a result that did not match the tree
# (finding 2026-12-14). A run against a dist of its own (ACCEPT_ORCH_DIST / ACCEPT_FRONTEND_DIST) keeps it; ACCEPT_SKIP_BUILD=1 skips the build.
if [ "${ACCEPT_SKIP_BUILD:-0}" != "1" ]; then
  echo "[closure] building mcp-ado-server, orchestrator and frontend from this checkout"
  (cd "$ROOT_DIR/mcp-ado-server" && npm run build >"$LOG_DIR/build-mcp.log" 2>&1) || { echo "[closure] mcp-ado-server build failed: $LOG_DIR/build-mcp.log" >&2; exit 2; }
  if [ -z "${ACCEPT_ORCH_DIST:-}" ]; then
    (cd "$ROOT_DIR/orchestrator" && npm run build >"$LOG_DIR/build-orch.log" 2>&1) || { echo "[closure] orchestrator build failed: $LOG_DIR/build-orch.log" >&2; exit 2; }
  fi
  if [ -z "${ACCEPT_FRONTEND_DIST:-}" ]; then
    (cd "$ROOT_DIR/frontend" && npm run build >"$LOG_DIR/build-frontend.log" 2>&1) || { echo "[closure] frontend build failed: $LOG_DIR/build-frontend.log" >&2; exit 2; }
  fi
fi

(cd "$ROOT_DIR/orchestrator" && npx prisma migrate deploy >"$LOG_DIR/prisma-migrate.log" 2>&1)

(cd "$ROOT_DIR/mcp-ado-server" && export PORT="$MCP_TARGET_PORT" ADO_BACKEND=mock MCP_BEARER="dev-local-only" MOCK_DB_PATH="$MOCK_DB_DIR/mock_ado.sqlite" && exec node dist/index.js) >"$LOG_DIR/mcp.log" 2>&1 &
PIDS+=($!)

(export ACCEPT_MODEL_CAPTURE_DIR="${ACCEPT_MODEL_UPSTREAM:+$LOG_DIR/model-calls}" ACCEPT_MODEL_UPSTREAM="${ACCEPT_MODEL_UPSTREAM:-}" ACCEPT_MODEL_UPSTREAM_ID="${ACCEPT_MODEL_UPSTREAM_ID:-}" ACCEPT_MCP_TARGET_PORT="$MCP_TARGET_PORT" ACCEPT_MCP_PROXY_PORT="$MCP_PROXY_PORT" ACCEPT_STUB_PORT="$STUB_PORT" ACCEPT_ORCH_PORT="$ORCH_PORT" ACCEPT_WEB_PORT="$WEB_PORT" ACCEPT_FRONTEND_DIST="${ACCEPT_FRONTEND_DIST:-}" && exec node "$SCRATCH_DIR/ado-proxy-and-stub.mjs") >"$LOG_DIR/proxy.log" 2>&1 &
PIDS+=($!)

if [ "${INGESTION_DOCKER:-}" = "1" ]; then
  # The deployed ingestion image: it has LibreOffice (.doc, .xls conversions) and Tesseract (scanned images), which the local venv lacks.
  [ "${KEEP_INGESTION:-}" = "1" ] || docker rm -f "$INGESTION_CONTAINER" >/dev/null 2>&1 || true
  # INGESTION_DOCKER_SOURCE=1: the image's tools (LibreOffice, Tesseract) and dependencies, running this checkout's ingestion code (the
  # image's pyproject.toml must match the checkout's; the run is refused otherwise).
  SOURCE_MOUNT=()
  if [ "${INGESTION_DOCKER_SOURCE:-}" = "1" ]; then
    if [ "$(docker run --rm --entrypoint sh req2ado-ingestion:latest -c 'md5sum /app/pyproject.toml' | cut -d' ' -f1)" != "$(md5 -q "$ROOT_DIR/ingestion/pyproject.toml" 2>/dev/null || md5sum "$ROOT_DIR/ingestion/pyproject.toml" | cut -d' ' -f1)" ]; then
      echo "[closure] the ingestion image's dependencies differ from this checkout: rebuild the image first" >&2; exit 2
    fi
    SOURCE_MOUNT=(-v "$ROOT_DIR/ingestion/app:/app/app:ro")
  fi
  docker run -d --name "$INGESTION_CONTAINER" "${SOURCE_MOUNT[@]}" -p "127.0.0.1:${INGESTION_PORT}:8000" --add-host host.docker.internal:host-gateway \
    -e ORCHESTRATOR_URL="http://host.docker.internal:${ORCH_PORT}" -e LLM_PROXY_BEARER="dev-only-llm-proxy-bearer" -e CHROMA_MODE=persistent \
    -e CHROMA_PERSIST_PATH=/tmp/vectors -e STRUCTURE_READING_STORAGE_AUTHORIZED=true -e STRUCTURE_ENGINE_SCOPE="${STRUCTURE_ENGINE_SCOPE:-}" -e STRUCTURE_PART_TARGET_SECONDS="${STRUCTURE_PART_TARGET_SECONDS:-90}" \
    -e REDIS_URL="redis://host.docker.internal:${REDIS_PORT}" req2ado-ingestion:latest >/dev/null
else
(cd "$ROOT_DIR/ingestion" && export ORCHESTRATOR_URL="http://127.0.0.1:${ORCH_PORT}" LLM_PROXY_BEARER="dev-only-llm-proxy-bearer" CHROMA_PERSIST_PATH="$LOG_DIR/vectors" STRUCTURE_READING_STORAGE_AUTHORIZED="true" STRUCTURE_ENGINE_SCOPE="${STRUCTURE_ENGINE_SCOPE:-}" && source .venv/bin/activate && exec uvicorn app.main:app --port "$INGESTION_PORT" --host 127.0.0.1) >"$LOG_DIR/ingestion.log" 2>&1 &
fi
PIDS+=($!)

(cd "$ROOT_DIR/orchestrator" && export PORT="$ORCH_PORT" MCP_URL="http://127.0.0.1:${MCP_PROXY_PORT}" MCP_BEARER="dev-local-only" INGESTION_BASE_URL="http://127.0.0.1:${INGESTION_PORT}" LLM_BASE_URL="${ACCEPT_LLM_BASE_URL:-http://127.0.0.1:${STUB_PORT}/v1}" LLM_CHAT_MODEL="${ACCEPT_LLM_MODEL:-stub-sse-model}" EMBED_BASE_URL="http://127.0.0.1:${STUB_PORT}" EMBED_MODEL="stub-embed" EMBED_TRANSPORT="ollama" EMBED_PATH="/api/embed" LLM_SEND_REASONING_EFFORT="${ACCEPT_REASONING_EFFORT:-false}" SURVEY_STUDY_CONCURRENCY="${SURVEY_STUDY_CONCURRENCY:-4}" LLM_PROXY_BEARER="dev-only-llm-proxy-bearer" MODEL_HEALTH_ENABLED="false" LLM_SERVER_CONCURRENCY="${LLM_SERVER_CONCURRENCY:-0}" CORS_ORIGIN="http://127.0.0.1:${WEB_PORT}" && exec node "${ACCEPT_ORCH_DIST:-dist}/main.js") >"$LOG_DIR/orch.log" 2>&1 &
PIDS+=($!)

(cd "$ROOT_DIR/orchestrator" && export MCP_URL="http://127.0.0.1:${MCP_PROXY_PORT}" MCP_BEARER="dev-local-only" INGESTION_BASE_URL="http://127.0.0.1:${INGESTION_PORT}" LLM_BASE_URL="${ACCEPT_LLM_BASE_URL:-http://127.0.0.1:${STUB_PORT}/v1}" LLM_CHAT_MODEL="${ACCEPT_LLM_MODEL:-stub-sse-model}" EMBED_BASE_URL="http://127.0.0.1:${STUB_PORT}" EMBED_MODEL="stub-embed" EMBED_TRANSPORT="ollama" EMBED_PATH="/api/embed" LLM_SEND_REASONING_EFFORT="${ACCEPT_REASONING_EFFORT:-false}" SURVEY_STUDY_CONCURRENCY="${SURVEY_STUDY_CONCURRENCY:-4}" LLM_PROXY_BEARER="dev-only-llm-proxy-bearer" MODEL_HEALTH_ENABLED="false" LLM_SERVER_CONCURRENCY="${LLM_SERVER_CONCURRENCY:-0}" && exec node "${ACCEPT_ORCH_DIST:-dist}/modules/pipeline/pipeline-worker.main.js") >"$LOG_DIR/worker.log" 2>&1 &
PIDS+=($!)

wait_for_http "http://127.0.0.1:${MCP_TARGET_PORT}/health"
wait_for_http "http://127.0.0.1:${STUB_PORT}/_apis/connectionData"
wait_for_http "http://127.0.0.1:${INGESTION_PORT}/health"
wait_for_http "http://127.0.0.1:${ORCH_PORT}/health"
wait_for_http "http://127.0.0.1:${WEB_PORT}/config.json"
sleep 2

ACCEPT_WEB_URL="http://127.0.0.1:${WEB_PORT}" \
ACCEPT_STUB_URL="http://127.0.0.1:${STUB_PORT}" \
ACCEPT_PROXY_URL="http://127.0.0.1:${MCP_PROXY_PORT}" \
REVIEW_FIXTURE_DIR="$FIXTURE_DIR" \
PG_CONTAINER="$PG_CONTAINER" \
INGESTION_CONTAINER="$INGESTION_CONTAINER" \
node "$SCRATCH_DIR/run-closure.mjs"
