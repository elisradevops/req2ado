#!/usr/bin/env bash
# From .github/workflows/release.yml: publishes, in order, each package changed since its own last bump.
# PACKAGES=ingestion,frontend publishes those even if unchanged.
set -euo pipefail
# Azure passes booleans as True/False. Only an explicit false publishes anything.
DRY_RUN="$(echo "${DRY_RUN:-true}" | tr '[:upper:]' '[:lower:]')"
[ "$DRY_RUN" = "false" ] || DRY_RUN=true
export DRY_RUN
here="$(dirname "$0")"
. "$here/publish-image.sh"
force=",$(echo "${PACKAGES:-}" | tr -d ' '),"
out="$(mktemp)"
failed=0

release() {
  local package="$1" kind="$2" version
  local last
  last="$(git log -1 --format=%H --grep="^CI: bumps ${package} version to" || true)"
  if [[ "$force" != *",${package},"* ]] && [ -n "$last" ] && git diff --quiet "$last" HEAD -- "$package"; then
    echo "$package: unchanged, skipped"; return 0
  fi
  : > "$out"
  GITHUB_OUTPUT="$out" DRY_RUN="${DRY_RUN:-true}" bash .github/scripts/bump-version.sh "$package" "$kind" || return 1
  version="$(sed -n 's/^current-version=//p' "$out")"
  case "$package" in
    orchestrator)
      publish_image req2ado-orchestrator "$version" orchestrator/Dockerfile . || return 1
      # the database migration job uses the builder stage
      publish_image req2ado-orchestrator "$version-builder" orchestrator/Dockerfile . --target builder ;;
    *) publish_image "req2ado-$package" "$version" "$package/Dockerfile" "$package" ;;
  esac
}

# A package that fails does not stop the next one
release ingestion python || failed=1
release orchestrator npm || failed=1
release mcp-ado-server npm || failed=1
release frontend npm || failed=1
exit "$failed"
