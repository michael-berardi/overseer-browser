#!/bin/bash
# Install/update the local OverSeer Browser native host on Linux.
# Chrome's unmanaged-extension security confirmation is never bypassed.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Installed code must be persistent: XDG_RUNTIME_DIR is a tmpfs wiped at
# logout, so only the runtime socket/token live there (the host owns that
# directory); the native binary and manifest targets install here.
APP_SUPPORT="${XDG_DATA_HOME:-$HOME/.local/share}/overseer-browser"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
CLI_DIR="$APP_SUPPORT/cli"
HOST_PATH="$APP_SUPPORT/overseer-browser-native-host"
CLI_LAUNCHER="${OVERSEER_BROWSER_BIN_DIR:-$HOME/.local/bin}/overseer-browser"
CLI_FALLBACK="$APP_SUPPORT/overseer-browser"
CLI_MARKER="# OverSeer Browser managed launcher"
EXTENSION_DIR="$ROOT/chrome-extension"
EXTENSION_SOURCE="$ROOT/extension/.output/chrome-mv3"
[ -f "$EXTENSION_SOURCE/manifest.json" ] || EXTENSION_SOURCE="$EXTENSION_DIR"

say() { printf '%s\n' "$*"; }
fail() { printf 'overseer-browser: %s\n' "$*" >&2; exit 1; }

# Match the platform names in scripts/build-release.sh.
platform() {
  p_os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  p_arch="$(uname -m)"
  case "$p_arch" in aarch64) p_arch=arm64 ;; amd64) p_arch=x86_64 ;; esac
  printf '%s-%s\n' "$p_os" "$p_arch"
}

# Download only into the private staging tree. Never unpack the rest of the
# release over a source checkout or publish an unverified executable.
download_binary() {
  local target="$1" release="https://github.com/michael-berardi/overseer-browser/releases"
  local base="${OVERSEER_BROWSER_BASE_URL:-}" version="${OVERSEER_BROWSER_VERSION:-}"
  local archive=overseer-browser.tar.gz expected actual
  if [ -z "$base" ]; then
    if [ -n "$version" ]; then base="$release/download/v${version#v}"
    else base="$release/latest/download"; fi
  fi
  command -v curl >/dev/null && command -v tar >/dev/null || return 1
  say "Downloading the prebuilt native binary for $target"
  curl -fsSL "${base%/}/SHA256SUMS" -o "$STAGE/SHA256SUMS" || return 1
  expected=$(awk -v f="$archive" '$2 == f || $2 == ("*" f) { print $1 }' "$STAGE/SHA256SUMS") || return 1
  [ -n "$expected" ] || return 1
  curl -fsSL "${base%/}/$archive" -o "$STAGE/$archive" || return 1
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum "$STAGE/$archive") || return 1
  elif command -v shasum >/dev/null; then
    actual=$(shasum -a 256 "$STAGE/$archive") || return 1
  else
    say "Cannot verify the download without sha256sum or shasum" >&2
    return 1
  fi
  [ "${actual%% *}" = "$expected" ] || fail "SHA-256 checksum mismatch for $archive"
  tar -xzOf "$STAGE/$archive" "bin/$target/overseer-browser" >"$2" 2>/dev/null || return 1
  [ -s "$2" ] || return 1
  chmod 700 "$2"
}

stage_binary() {
  local target dest="$STAGE/bin/overseer-browser"
  target=$(platform)
  if [ -x "$ROOT/bin/$target/overseer-browser" ]; then
    install -m 700 "$ROOT/bin/$target/overseer-browser" "$dest"
    return
  fi
  if download_binary "$target" "$dest"; then return; fi
  command -v clack >/dev/null 2>&1 ||
    fail "could not get a prebuilt binary for $target; check the release or install Clack to build from source (https://github.com/michael-berardi/clack)"
  say "Building the native binary with Clack"
  (cd "$ROOT/clack" && clack build --release --strict .) || fail "clack build failed"
  [ -x "$ROOT/clack/.clack-out/overseer-browser" ] || fail "the build did not produce overseer-browser"
  install -m 700 "$ROOT/clack/.clack-out/overseer-browser" "$dest"
}

private_setup() {
  umask 077
  mkdir -p "$APP_SUPPORT"
  chmod 700 "$APP_SUPPORT"
}

# Publish individual files by same-directory rename; readers never see partial bytes.
atomic_write() {
  mkdir -p "$(dirname "$1")" || return 1
  a_tmp="$(mktemp "$(dirname "$1")/.publish-XXXXXX")" || return 1
  if cat >"$a_tmp" && chmod "${2:-600}" "$a_tmp" && mv -f "$a_tmp" "$1"; then return 0; fi
  rm -f "$a_tmp"
  return 1
}

# Retention: a run killed before its EXIT trap leaves staging and publish debris;
# sweep only what is older than an hour so a concurrent install is never disturbed.
prune_stale_staging() {
  find "$APP_SUPPORT/runtimes" -maxdepth 1 -name '.stage-*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
  find "$APP_SUPPORT" -maxdepth 1 -name '.publish-*' -mmin +60 -exec rm -f {} + 2>/dev/null || true
}

# Each install stages a full immutable runtime copy. Keep the published copy, any copy
# still named by a launcher, manifest, browser profile (an everyday browser may load the
# extension unpacked from a runtime tree) or explicit OVERSEER_BROWSER_RUNTIME /
# OVERSEER_BROWSER_EXTENSION override, and symlinked trees. runtimes-last-used.json records
# when each tree was last named, so a copy in use at an install survives 30 days after it is
# superseded; the rest is pruned once every entry in it is at least 30 days old. Never fails
# the install.
prune_old_runtimes() {
  local -a references=(
    "$HOST_PATH" "$CLI_FALLBACK" "$CLI_LAUNCHER"
    "${OVERSEER_BROWSER_RUNTIME:-}" "${OVERSEER_BROWSER_EXTENSION:-}"
  )
  local browser_dir prefs
  for browser_dir in google-chrome chromium BraveSoftware/Brave-Browser microsoft-edge; do
    references+=(
      "$CONFIG_HOME/$browser_dir/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"
    )
  done
  for browser_dir in google-chrome google-chrome-for-testing chromium BraveSoftware/Brave-Browser microsoft-edge; do
    references+=("$CONFIG_HOME/$browser_dir")
    for prefs in "$CONFIG_HOME/$browser_dir"/*/Preferences "$CONFIG_HOME/$browser_dir"/*/"Secure Preferences"; do
      if [ -f "$prefs" ]; then references+=("$prefs"); fi
    done
  done
  "$RUNTIME/bin/overseer-browser" __prune-runtimes "$APP_SUPPORT/runtimes" "$RUNTIME" "${references[@]}" ||
    say "Note: old runtime copies were not pruned this time; the install is unaffected" >&2
}

stage_runtime() {
  mkdir -p "$APP_SUPPORT/runtimes"
  prune_stale_staging
  STAGE="$(mktemp -d "$APP_SUPPORT/runtimes/.stage-XXXXXXXX")"
  trap 'if [ -n "${STAGE:-}" ]; then rm -rf "$STAGE"; fi' EXIT
  mkdir "$STAGE/bin" "$STAGE/extension"
  stage_binary
  rm -f "$STAGE/SHA256SUMS" "$STAGE/overseer-browser.tar.gz"
  ln "$STAGE/bin/overseer-browser" "$STAGE/bin/overseer-browser-host"
  [ -f "$EXTENSION_SOURCE/manifest.json" ] || fail "Build the extension first: missing $EXTENSION_SOURCE/manifest.json"
  cp -R "$EXTENSION_SOURCE/." "$STAGE/extension/"
  grep -q '"manifest_version": *3' "$STAGE/extension/manifest.json" || fail "expected an MV3 extension in $EXTENSION_SOURCE"
  "$STAGE/bin/overseer-browser" --version >/dev/null || fail "the native binary does not run on this system"
  RUNTIME="$APP_SUPPORT/runtimes/runtime-${STAGE##*.stage-}"
  mv "$STAGE" "$RUNTIME"
  STAGE=""
  prune_old_runtimes
  EXTENSION_DIR="$RUNTIME/extension"
}

publish_manifest() {
  "$RUNTIME/bin/overseer-browser" __manifest "$1" "$HOST_PATH" || fail "cannot write the native messaging manifest $1"
}

install_host() {
  stage_runtime
  atomic_write "$HOST_PATH" 700 <<EOF
#!/bin/sh
exec "$RUNTIME/bin/overseer-browser" host "\$@"
EOF
  atomic_write "$CLI_FALLBACK" 700 <<EOF
#!/bin/sh
# OverSeer Browser managed launcher
exec "$RUNTIME/bin/overseer-browser" "\$@"
EOF
  # Files of the earlier Python runtime are no longer referenced.
  rm -rf "$APP_SUPPORT/native_host" "$CLI_DIR"
  # Never overwrite a file this installer did not write.
  if [ -e "$CLI_LAUNCHER" ] && [ "$(sed -n '2p' "$CLI_LAUNCHER" 2>/dev/null || true)" != "$CLI_MARKER" ]; then
    say "CLI launcher exists and is not managed; preserving it: $CLI_LAUNCHER"
    say "Use the executable fallback CLI: $CLI_FALLBACK"
    return 0
  fi
  mkdir -p "$(dirname "$CLI_LAUNCHER")"
  atomic_write "$CLI_LAUNCHER" 700 <<EOF
#!/bin/sh
# OverSeer Browser managed launcher
exec "$RUNTIME/bin/overseer-browser" "\$@"
EOF
}

install_manifests() {
  for browser_dir in \
    "$CONFIG_HOME/google-chrome" \
    "$CONFIG_HOME/chromium" \
    "$CONFIG_HOME/BraveSoftware/Brave-Browser" \
    "$CONFIG_HOME/microsoft-edge"
  do
    mkdir -p "$browser_dir/NativeMessagingHosts"
    chmod 700 "$browser_dir/NativeMessagingHosts"
    publish_manifest "$browser_dir/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"
  done
}

private_setup
install_host
install_manifests

say "Load unpacked extension directory: $EXTENSION_DIR"
say "Native host launcher: $HOST_PATH"
say "CLI launcher: $CLI_LAUNCHER"
say "The extension is loaded and reloaded manually: open your browser's extensions page"
say "(e.g. chrome://extensions), enable Developer mode, and load/unload the unpacked"
say "directory above yourself."

say "Coordinate the NEW Load unpacked path with session owners and reconfirm connection/site permissions."
say "Unreferenced runtime/extension trees older than 30 days are pruned by the next install; no running host is restarted or extension reloaded."
