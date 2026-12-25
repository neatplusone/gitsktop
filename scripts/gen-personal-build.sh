#!/usr/bin/env bash
# Local convenience: generate src-tauri/personal-build.toml from a plaintext
# OAuth clients file, then you can `pnpm tauri build` (personal flavour is the
# default feature) to bake the forge OAuth clients into your local build.
#
# The clients file is KEY on one line, VALUE on the next, blank-line separated:
#
#   GH_OAUTH_CLIENTID
#   Ov23li...
#
#   GH_OAUTH_SECRET
#   7a9e...
#
# Default path is ../OauthClients.txt (sibling of the repo, OUTSIDE it and never
# committed). Pass a different path as $1. The generated toml is gitignored.
#
# Keys read: GH_OAUTH_CLIENTID/_SECRET, GL_OAUTH_APPID/_SECRET,
#            CODEBERG_OAUTH_CLIENTID/_SECRET,
#            SELFHOSTED_FORGE_HOST, SELFHOSTED_FORGE_KIND (default forgejo),
#            SELFHOSTED_FORGE_OAUTH_CLIENTID/_SECRET.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLIENTS="${1:-$REPO_ROOT/../OauthClients.txt}"

if [ ! -f "$CLIENTS" ]; then
  echo "OAuth clients file not found: $CLIENTS" >&2
  echo "Pass the path as the first argument, e.g. $0 /path/to/OauthClients.txt" >&2
  exit 1
fi

# Parse KEY\nVALUE pairs (blank-line separated) into env vars for the writer.
declare -A KV=()
key=""
while IFS= read -r line || [ -n "$line" ]; do
  # trim leading/trailing whitespace
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  if [ -z "$line" ]; then
    key=""
    continue
  fi
  if [ -z "$key" ]; then
    key="$line"
  else
    KV["$key"]="$line"
    key=""
  fi
done <"$CLIENTS"

export GH_OAUTH_CLIENTID="${KV[GH_OAUTH_CLIENTID]:-}"
export GH_OAUTH_SECRET="${KV[GH_OAUTH_SECRET]:-}"
export GL_OAUTH_APPID="${KV[GL_OAUTH_APPID]:-}"
export GL_OAUTH_SECRET="${KV[GL_OAUTH_SECRET]:-}"
export CODEBERG_OAUTH_CLIENTID="${KV[CODEBERG_OAUTH_CLIENTID]:-}"
export CODEBERG_OAUTH_SECRET="${KV[CODEBERG_OAUTH_SECRET]:-}"
export SELFHOSTED_FORGE_HOST="${KV[SELFHOSTED_FORGE_HOST]:-}"
export SELFHOSTED_FORGE_KIND="${KV[SELFHOSTED_FORGE_KIND]:-}"
export SELFHOSTED_FORGE_OAUTH_CLIENTID="${KV[SELFHOSTED_FORGE_OAUTH_CLIENTID]:-}"
export SELFHOSTED_FORGE_OAUTH_SECRET="${KV[SELFHOSTED_FORGE_OAUTH_SECRET]:-}"

echo "Read clients from $CLIENTS"
exec "$REPO_ROOT/scripts/write-personal-build.sh"
