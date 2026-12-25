#!/usr/bin/env bash
# Cross-compile Gitsktop for Windows (x86_64) from Linux via cargo-xwin.
# Outputs land in src-tauri/target/x86_64-pc-windows-msvc/release/bundle/.
#
# Designed to be re-runnable: every prereq step short-circuits if the
# dep is already installed. Failed apt step is the only one that needs
# sudo; rerun with `sudo ./scripts/build-windows.sh` if it bails there.

set -euo pipefail

TARGET="x86_64-pc-windows-msvc"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

say() { printf '\n\033[1;36m▸ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }

# 1. Apt deps — NSIS for the installer, clang/lld/llvm for the
#    cross-link toolchain. No-op if all already present.
APT_DEPS=(nsis clang lld llvm)
MISSING=()
for pkg in "${APT_DEPS[@]}"; do
  if ! dpkg -s "$pkg" >/dev/null 2>&1; then
    MISSING+=("$pkg")
  fi
done
if [ "${#MISSING[@]}" -gt 0 ]; then
  say "Installing apt deps: ${MISSING[*]}"
  sudo apt-get update
  sudo apt-get install -y "${MISSING[@]}"
fi

# 2. Rust target. `rustup target list --installed` is the canonical check.
if ! rustup target list --installed | grep -q "^${TARGET}$"; then
  say "Adding Rust target $TARGET"
  rustup target add "$TARGET"
fi

# 3. cargo-xwin. `cargo install --locked` will skip if already current.
if ! command -v cargo-xwin >/dev/null 2>&1; then
  say "Installing cargo-xwin (this fetches the MSVC SDK on first build)"
  cargo install --locked cargo-xwin
fi

# 4. Frontend assets — Tauri's beforeBuildCommand runs `pnpm build` itself,
#    but a stale dist/ from a previous failed run can confuse things.
say "Building frontend (vite)"
pnpm install --frozen-lockfile
pnpm build

# 5. The actual cross-build. Tauri filters bundle.targets by target
#    triple, so on Windows it emits NSIS and skips deb/appimage.
say "Cross-compiling for $TARGET (first run downloads ~700 MB MSVC SDK)"
pnpm tauri build --runner cargo-xwin --target "$TARGET"

OUT="src-tauri/target/${TARGET}/release/bundle"
say "Done. Artifacts:"
if [ -d "$OUT" ]; then
  find "$OUT" -maxdepth 3 -type f \( -name '*.exe' -o -name '*-setup.exe' \) \
    -printf '  %p\n'
else
  warn "Expected output dir $OUT not found — check the build log above."
  exit 1
fi
