# Shared by release.sh. Needs DOCKER_REGISTRY, and DRY_RUN (anything but "false" means no push).
# Usage: publish_image <name> <version> <dockerfile> <context> [extra docker build arguments]
publish_image() {
  local name="$1" version="$2" dockerfile="$3" context="$4"; shift 4
  local ref="${DOCKER_REGISTRY}/elisradevops/${name}:${version}"
  # A version tag is immutable: never push over one that exists
  if [ "${DRY_RUN:-true}" = "false" ] && docker manifest inspect "$ref" >/dev/null 2>&1; then
    echo "$ref already exists in the registry. Nothing was pushed."; return 1
  fi
  docker build --platform linux/amd64 -f "$dockerfile" \
    --label "org.opencontainers.image.version=${version}" \
    --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
    "$@" -t "$ref" "$context" || return 1
  if [ "${DRY_RUN:-true}" = "false" ]; then
    docker push "$ref" || return 1
    echo "Pushed $ref"
  else
    echo "Dry run: built $ref, not pushed"
  fi
}
