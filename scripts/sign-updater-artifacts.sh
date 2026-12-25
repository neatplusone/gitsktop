#!/usr/bin/env bash
# Signs the updater-capable bundles in a directory, leaving <file>.sig beside each.
# Run after the build, not inside it: `createUpdaterArtifacts` in tauri.conf.json
# would make `tauri build` itself fail wherever the key is absent.
#
# Without TAURI_SIGNING_PRIVATE_KEY this does nothing and succeeds, so a repository
# that hasn't set the secret keeps releasing as before. With it, any failure fails
# the job: a broken signature should stop a release, not ship one.
#
# Deb and rpm are not signed. See "Updater setup" in docs/DEVELOPMENT.md.
set -euo pipefail

dir="${1:?usage: sign-updater-artifacts.sh <bundles-dir>}"

if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  if [ -n "${GITSKTOP_UPDATER_PUBKEY:-}" ]; then
    echo "::warning::GITSKTOP_UPDATER_PUBKEY is set but TAURI_SIGNING_PRIVATE_KEY is not: this build will look for updates that are never published."
  fi
  echo "TAURI_SIGNING_PRIVATE_KEY not set: skipping updater signatures."
  exit 0
fi

if [ -z "${GITSKTOP_UPDATER_PUBKEY:-}" ] || [ -z "${GITSKTOP_UPDATER_ENDPOINT:-}" ]; then
  echo "::warning::Signing, but GITSKTOP_UPDATER_PUBKEY or GITSKTOP_UPDATER_ENDPOINT is empty: this build has in-app updates off."
fi

shopt -s nullglob
signed=0
for f in "$dir"/*.AppImage "$dir"/*-setup.exe; do
  # stdin closed so a key/password mismatch fails instead of waiting at a prompt.
  pnpm tauri signer sign "$f" </dev/null >/dev/null
  test -s "$f.sig" || { echo "::error::no signature written for $f"; exit 1; }
  echo "signed $(basename "$f")"
  signed=$((signed + 1))
done
echo "$signed bundle(s) signed."
