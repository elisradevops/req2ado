#!/bin/sh
set -eu

# Package Req2ADO as an Azure DevOps Server VSIX extension with injected HTTPS API config.
# Usage: ./scripts/create-vsix.sh --api-url https://req2ado.corp.local/api [--out-dir ./ado-extension/out]

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
FRONTEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ROOT_DIR="${FRONTEND_DIR}/ado-extension"
DIST_DIR="${ROOT_DIR}/dist"
OUT_DIR="${ROOT_DIR}/out"
MANIFEST_PATH="${ROOT_DIR}/vss-extension.json"
API_URL=""

while [ $# -gt 0 ]; do
  case "$1" in
    --api-url)
      API_URL="${2:-}"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 --api-url https://<req2ado-host>/api [--out-dir <dir>]" >&2
      exit 1
      ;;
  esac
done

if [ -z "$API_URL" ]; then
  echo "Error: --api-url is required (must be HTTPS for Azure DevOps Server)." >&2
  exit 1
fi

case "$API_URL" in
  https://*) ;;
  *)
    echo "Warning: API URL '$API_URL' is not HTTPS; browsers inside HTTPS Azure DevOps Server will block mixed content." >&2
    ;;
esac

if [ ! -f "$MANIFEST_PATH" ]; then
  echo "Error: VSIX manifest not found at ${MANIFEST_PATH}" >&2
  exit 1
fi

if [ ! -d "$DIST_DIR" ]; then
  echo "Error: Built extension assets not found at ${DIST_DIR}. Run 'pnpm build:ado' first." >&2
  exit 1
fi

# Inject runtime config.json pointing at the external HTTPS Req2ADO backend.
node - "$DIST_DIR/config.json" "$API_URL" <<'NODE'
const fs = require('fs');
const [outPath, apiBaseUrl] = process.argv.slice(2);
fs.writeFileSync(outPath, JSON.stringify({ apiBaseUrl }, null, 2) + '\n');
console.log('Wrote runtime config:', outPath, '->', apiBaseUrl);
NODE

# Bump numeric timestamp version (YYYY.MMDD.HHMM, segments <= 65535) for ADO Gallery.
node - "$MANIFEST_PATH" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
const j = JSON.parse(fs.readFileSync(p, 'utf8'));
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const mmdd = parseInt(`${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`, 10);
const rev = parseInt(`${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`, 10);
j.version = `${now.getUTCFullYear()}.${mmdd}.${rev}`;
fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
console.log('Bumped extension version to', j.version);
NODE

if ! command -v tfx >/dev/null 2>&1; then
  echo "tfx CLI is not installed (npm i -g tfx-cli). Config injected and manifest bumped; run tfx manually to emit .vsix."
  exit 0
fi

mkdir -p "$OUT_DIR"
rm -f "${OUT_DIR}"/*.vsix || true

tfx extension create \
  --manifest-globs "${MANIFEST_PATH}" \
  --root "${ROOT_DIR}" \
  --output-path "${OUT_DIR}"

echo "VSIX written to ${OUT_DIR}"
