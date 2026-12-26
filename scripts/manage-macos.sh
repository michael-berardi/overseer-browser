#!/bin/bash
# Install/update/uninstall the local OverSeer Browser native host on macOS.
# Chrome's unmanaged-extension security confirmation is never bypassed.
set -euo pipefail

ACTION="${1:-status}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_SUPPORT="${HOME:?HOME is required}/Library/Application Support/OverSeer/browser"
CLI_DIR="$APP_SUPPORT/cli"
MANAGER_DIR="$APP_SUPPORT/scripts"
MANAGER_PATH="$MANAGER_DIR/manage-macos.sh"
SOURCE_ROOT_PATH="$APP_SUPPORT/source-root"
CLI_LAUNCHER_PATH="$APP_SUPPORT/cli-launcher-path"
HOST_PATH="$APP_SUPPORT/overseer-browser-native-host"
RELAY_PATH="$APP_SUPPORT/overseer-browser-operator-relay"
EXTENSION_DIR="$ROOT/chrome-extension"
DEFAULT_CLI_LAUNCHER="${OVERSEER_BROWSER_BIN_DIR:-$HOME/.local/bin}/overseer-browser"
CLI_LAUNCHER="$DEFAULT_CLI_LAUNCHER"
# An explicit OVERSEER_BROWSER_BIN_DIR (the one-step installer always sets it) outranks the saved path.
if [ -z "${OVERSEER_BROWSER_BIN_DIR:-}" ] && [ -r "$CLI_LAUNCHER_PATH" ]; then
  saved_cli_launcher="$(cat "$CLI_LAUNCHER_PATH" 2>/dev/null || true)"
  [ -z "$saved_cli_launcher" ] || CLI_LAUNCHER="$saved_cli_launcher"
fi
CLI_FALLBACK="$CLI_DIR/overseer-browser"
TOKEN_PATH="$APP_SUPPORT/token"
MANIFEST="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"
TESTING_MANIFEST="$HOME/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"
CHROME_EXTENSIONS_PAGE="chrome://extensions"

say() { printf '%s\n' "$*"; }
fail() { printf 'overseer-browser: %s\n' "$*" >&2; exit 1; }



# Native binaries: the release bundle ships them; a source checkout builds them with Clack.
platform() {
  p_os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  p_arch="$(uname -m)"
  case "$p_arch" in aarch64) p_arch=arm64 ;; amd64) p_arch=x86_64 ;; esac
  printf '%s-%s\n' "$p_os" "$p_arch"
}
resolve_binary() {
  BINARY="$ROOT/bin/$(platform)/overseer-browser"
  if [ -x "$BINARY" ]; then return 0; fi
  command -v clack >/dev/null 2>&1 ||
    fail "this bundle has no binary for $(platform) and Clack is not installed to build one (https://github.com/michael-berardi/clack)"
  say "Building the native binary with Clack"
  (cd "$ROOT/clack" && clack build --release --strict .) || fail "clack build failed"
  BINARY="$ROOT/clack/.clack-out/overseer-browser"
  [ -x "$BINARY" ] || fail "the build did not produce $BINARY"
}
private_setup() {
  umask 077
  mkdir -p "$APP_SUPPORT" "$CLI_DIR" "$MANAGER_DIR"
  chmod 700 "$APP_SUPPORT" "$CLI_DIR" "$MANAGER_DIR"
}
resolve_npm() {
  if [ -n "${NPM:-}" ] && command -v "$NPM" >/dev/null 2>&1; then
    command -v "$NPM"
    return
  fi
  if command -v npm >/dev/null 2>&1; then
    command -v npm
    return
  fi
  for candidate in \
    /opt/homebrew/opt/node@22/bin/npm \
    /opt/homebrew/opt/node/bin/npm \
    /usr/local/bin/npm
  do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  return 1
}



build_extension() {
  # Release bundles ship the built extension; the one-step installer sets this
  # so users need no Node. A source checkout keeps building as before.
  if [ "${OVERSEER_BROWSER_PREBUILT_EXTENSION:-}" = 1 ] && [ -f "$ROOT/extension/.output/chrome-mv3/manifest.json" ]; then
    say "Using the prebuilt extension bundled with this release; Node is not needed"
    EXTENSION_SOURCE="$ROOT/extension/.output/chrome-mv3"
    return
  fi
  [ -f "$ROOT/extension/package.json" ] ||
    fail "extension/package.json is missing"
  local npm_bin npm_path
  npm_bin="$(resolve_npm)" ||
    fail "Node.js and npm are required to build the extension"
  npm_path="$(dirname "$npm_bin"):${PATH:-/usr/bin:/bin}"
  say "Building extension"
  # Building from source fetches npm packages; registry audit/funding requests and tool telemetry stay off.
  export DO_NOT_TRACK=1 npm_config_audit=false npm_config_fund=false
  if [ -f "$ROOT/extension/package-lock.json" ]; then
    PATH="$npm_path" "$npm_bin" ci --prefix "$ROOT/extension"
  fi
  PATH="$npm_path" "$npm_bin" run build --prefix "$ROOT/extension"
  [ -f "$ROOT/extension/.output/chrome-mv3/manifest.json" ] ||
    fail "extension build did not produce .output/chrome-mv3/manifest.json"
  EXTENSION_SOURCE="$ROOT/extension/.output/chrome-mv3"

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
# still named by a launcher, manifest, browser profile (an everyday Chrome may load the
# extension unpacked from a runtime tree) or explicit OVERSEER_BROWSER_RUNTIME /
# OVERSEER_BROWSER_EXTENSION override, and symlinked trees. runtimes-last-used.json records
# when each tree was last named, so a copy in use at an install survives 30 days after it is
# superseded; the rest is pruned once every entry in it is at least 30 days old. Never fails
# the install.
prune_old_runtimes() {
  local -a references=(
    "$HOST_PATH" "$CLI_FALLBACK" "$CLI_LAUNCHER" "$RELAY_PATH"
    "$(cat "$CLI_LAUNCHER_PATH" 2>/dev/null || true)"
    "${OVERSEER_BROWSER_RUNTIME:-}" "${OVERSEER_BROWSER_EXTENSION:-}" "$MANIFEST" "$TESTING_MANIFEST"
  )
  local dir prefs
  for dir in "Google/Chrome" "Google/Chrome for Testing" "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge"; do
    references+=(
      "$HOME/Library/Application Support/$dir"
      "$HOME/Library/Application Support/$dir/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"
    )
    for prefs in "$HOME/Library/Application Support/$dir"/*/Preferences "$HOME/Library/Application Support/$dir"/*/"Secure Preferences"; do
      if [ -f "$prefs" ]; then references+=("$prefs"); fi
    done
  done
  "$RUNTIME/bin/overseer-browser" __prune-runtimes "$APP_SUPPORT/runtimes" "$RUNTIME" "${references[@]}" ||
    say "Note: old runtime copies were not pruned this time; the install is unaffected" >&2
}

stage_runtime() {
  mkdir -p "$APP_SUPPORT/runtimes"
  prune_stale_staging
  resolve_binary
  STAGE="$(mktemp -d "$APP_SUPPORT/runtimes/.stage-XXXXXXXX")"
  trap 'if [ -n "${STAGE:-}" ]; then rm -rf "$STAGE"; fi' EXIT
  mkdir "$STAGE/bin" "$STAGE/extension"
  install -m 700 "$BINARY" "$STAGE/bin/overseer-browser"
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

# An operator-authorized relay for the everyday Chrome (docs/usage.md) registers its own launcher.
# Updating must keep that registration and move the launcher to the new runtime; publishing the generic
# manifest would silently disconnect the operator's Chrome at its next extension reload.
relay_registered() {
  [ -f "$RELAY_PATH" ] && [ -f "$MANIFEST" ] || return 1
  grep -qF "\"$RELAY_PATH\"" "$MANIFEST"
}

keep_operator_relay() {
  local updated
  updated="$(awk -v prefix="$APP_SUPPORT/runtimes/runtime-" -v bin="$RUNTIME/bin/overseer-browser" '
    index($0, prefix) && /--operator-relay/ {
      at = index($0, "exec "); if (!at) exit 1
      print substr($0, 1, at - 1) "exec \"" bin "\" host --operator-relay \"$@\""; found++; next
    }
    index($0, prefix) { exit 1 }
    { print }
    END { if (found != 1) exit 1 }' "$RELAY_PATH")" ||
    fail "cannot update the operator relay launcher (it must name one runtime on its --operator-relay line); registration left unchanged"
  printf '%s\n' "$updated" | atomic_write "$RELAY_PATH" 700
  "$RUNTIME/bin/overseer-browser" __manifest "$MANIFEST" "$RELAY_PATH" || fail "cannot write the relay manifest"
  say "Kept the operator relay registration: $RELAY_PATH now runs $RUNTIME"
}

install_host() {
  stage_runtime
  atomic_write "$HOST_PATH" 700 <<EOF
#!/bin/sh
exec "$RUNTIME/bin/overseer-browser" host "\$@"
EOF
  install_manager
  install_cli_launcher
  if relay_registered; then
    keep_operator_relay
  else
    publish_manifest "$MANIFEST"
  fi
  publish_manifest "$TESTING_MANIFEST"
  # Files of the earlier Python runtime are no longer referenced.
  rm -rf "$APP_SUPPORT/native_host"
  rm -f "$CLI_DIR"/*.py
}

install_manager() {
  printf '%s\n' "$ROOT" | atomic_write "$SOURCE_ROOT_PATH"
  chmod 600 "$SOURCE_ROOT_PATH"
  atomic_write "$MANAGER_PATH" 700 <<'EOF'
#!/bin/sh
set -eu
action="${1:-status}"
app_support="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
host_path="$app_support/overseer-browser-native-host"
cli_dir="$app_support/cli"
cli_fallback="$cli_dir/overseer-browser"
default_cli_launcher="${OVERSEER_BROWSER_BIN_DIR:-$HOME/.local/bin}/overseer-browser"
cli_launcher_path_file="$app_support/cli-launcher-path"
cli_launcher="$default_cli_launcher"
if [ -r "$cli_launcher_path_file" ]; then
  saved_cli_launcher="$(cat "$cli_launcher_path_file" 2>/dev/null || true)"
  [ -z "$saved_cli_launcher" ] || cli_launcher="$saved_cli_launcher"
fi
manifest="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"
testing_manifest="$HOME/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/com.paretocybernetics.overseer_browser.json"
source_root_file="$app_support/source-root"

status() {
  host_state=missing
  manifest_state=missing
  cli_state=missing
  fallback_state=missing
  [ -x "$host_path" ] && host_state=installed
  [ -f "$manifest" ] && manifest_state=installed
  [ -x "$cli_fallback" ] && fallback_state=installed
  [ -x "$cli_launcher" ] && [ "$(sed -n '2p' "$cli_launcher" 2>/dev/null || true)" = "# OverSeer Browser managed launcher" ] && cli_state=installed
  [ "$fallback_state" = installed ] && cli_state=installed
  printf 'native host: %s\n' "$host_state"
  printf 'native manifest: %s\n' "$manifest_state"
  printf 'CLI launcher: %s (%s)\n' "$cli_state" "$cli_launcher"
  printf 'CLI fallback: %s (%s)\n' "$fallback_state" "$cli_fallback"
  [ "$host_state" = installed ] && [ "$manifest_state" = installed ] && [ "$cli_state" = installed ]
}

uninstall() {
  if [ -e "$cli_launcher" ] && [ "$(sed -n '2p' "$cli_launcher" 2>/dev/null || true)" = "# OverSeer Browser managed launcher" ]; then
    rm -f "$cli_launcher"
  elif [ -e "$cli_launcher" ]; then
    printf 'Preserved unrelated CLI launcher: %s\n' "$cli_launcher"
  fi
  rm -f "$manifest" "$testing_manifest" "$host_path" "$app_support/token" "$source_root_file" "$cli_launcher_path_file" "$app_support/loaded-extension"
  rm -rf "$app_support/native_host" "$app_support/cli" "$app_support/scripts"
  printf 'Removed native host and manifest\n'
}

case "$action" in
  status) status ;;
  uninstall) uninstall ;;
  install|update|refresh-extension)
    source_root="$(cat "$source_root_file" 2>/dev/null || true)"
    manager="$source_root/scripts/manage-macos.sh"
    [ -x "$manager" ] || { printf 'overseer-browser: source checkout is unavailable; reinstall from the public repository\n' >&2; exit 1; }
    exec "$manager" "$@"
    ;;
  *) printf 'usage: %s {install|update|refresh-extension|uninstall|status}\n' "$0" >&2; exit 2 ;;
esac
EOF
  chmod 700 "$MANAGER_PATH"
}

install_cli_launcher() {
  atomic_write "$CLI_FALLBACK" 700 <<EOF
#!/bin/sh
# OverSeer Browser managed launcher
exec "$RUNTIME/bin/overseer-browser" "\$@"
EOF
  chmod 700 "$CLI_FALLBACK"
  printf '%s\n' "$CLI_LAUNCHER" | atomic_write "$CLI_LAUNCHER_PATH"
  chmod 600 "$CLI_LAUNCHER_PATH"
  say "Executable fallback CLI: $CLI_FALLBACK"
  if ! mkdir -p "$(dirname "$CLI_LAUNCHER")" 2>/dev/null; then
    say "CLI launcher parent is unavailable; preserving preferred path: $CLI_LAUNCHER"
    return
  fi
  if [ -e "$CLI_LAUNCHER" ] && [ "$(sed -n '2p' "$CLI_LAUNCHER" 2>/dev/null || true)" != "# OverSeer Browser managed launcher" ]; then
    say "CLI launcher exists and is not managed; preserving it: $CLI_LAUNCHER"
    say "Use the executable fallback CLI: $CLI_FALLBACK"
    return
  fi
  if ! atomic_write "$CLI_LAUNCHER" 700 <<EOF
#!/bin/sh
# OverSeer Browser managed launcher
exec "$RUNTIME/bin/overseer-browser" "\$@"
EOF
  then
    say "CLI launcher is unavailable; preserving preferred path: $CLI_LAUNCHER"
    return
  fi
  chmod 700 "$CLI_LAUNCHER"
}

# Put the installed runtime's extension into the folder Chrome actually loaded, so its Reload button
# picks up the update. Refuses while agent sessions or requests are active, and for any folder that is
# not this extension (manifest key) or is an immutable runtime. Keeps exactly one previous copy.
refresh_extension() {
  local runtime activity=""
  runtime="$(sed -n 's|^exec "\(.*/runtimes/runtime-[^"/]*\)/bin/overseer-browser".*|\1|p' "$HOST_PATH" 2>/dev/null || true)"
  [ -n "$runtime" ] && [ -f "$runtime/extension/manifest.json" ] || fail "no installed runtime found; run overseer-browser update first"
  [ "${OVERSEER_BROWSER_SKIP_ACTIVITY_CHECK:-}" = 1 ] || activity="$CLI_FALLBACK"
  "$runtime/bin/overseer-browser" __refresh-extension "$runtime/extension" "$APP_SUPPORT" "${OVERSEER_BROWSER_LOADED_EXTENSION:-}" "$activity" || exit 1
}

reload_chrome() {
  say "Daily Chrome was not opened or reloaded. Start a dedicated instance with: overseer-browser sessions start"
  say "Chrome's Reload button rereads only the folder an extension was loaded from. To move an already loaded extension to this version, run: overseer-browser refresh-extension (then click Reload once in chrome://extensions)."
  say "First install only: Load unpacked this directory in chrome://extensions: $EXTENSION_DIR"
  say "Coordinate switching with session owners; existing loaded directories and running hosts are retained."
  say "Reconfirm extension connection/site permissions; Chrome does not follow a changed path automatically."
  say "Set OVERSEER_BROWSER_EXTENSION=$EXTENSION_DIR for the installed CLI."
  say "In dedicated Chrome for Testing only, enable the extension connection, site access and evaluation as needed."
}

status() {
  local host_state="missing" manifest_state="missing" cli_state="missing" fallback_state="missing"
  [ -x "$HOST_PATH" ] && host_state="installed"
  [ -f "$MANIFEST" ] && manifest_state="installed"
  [ -x "$CLI_FALLBACK" ] && fallback_state="installed"
  [ -x "$CLI_LAUNCHER" ] && [ "$(sed -n '2p' "$CLI_LAUNCHER" 2>/dev/null || true)" = "# OverSeer Browser managed launcher" ] && cli_state="installed"
  [ "$fallback_state" = installed ] && cli_state="installed"
  say "native host: $host_state"
  say "native manifest: $manifest_state"
  say "CLI launcher: $cli_state ($CLI_LAUNCHER)"
  say "CLI fallback: $fallback_state ($CLI_FALLBACK)"
  say "extension id: iabfdeokmilpklblkgccpjlekchfjcno"
  if [ "$cli_state" != installed ]; then
    say "Executable fallback CLI: $CLI_FALLBACK"
  fi
  [ "$host_state" = installed ] && [ "$manifest_state" = installed ] && [ "$cli_state" = installed ]
}

install_or_update() {
  private_setup
  build_extension
  install_host
  say "Installed $HOST_PATH"
  say "Native messaging manifest: $MANIFEST"
  say "Chrome for Testing native messaging manifest: $TESTING_MANIFEST"
  say "The native host is now registered as com.paretocybernetics.overseer_browser; click Reload on OverSeer Browser in chrome://extensions so the extension uses the new name."
  reload_chrome
}

uninstall() {
  if [ -e "$CLI_LAUNCHER" ] && [ "$(sed -n '2p' "$CLI_LAUNCHER" 2>/dev/null || true)" = "# OverSeer Browser managed launcher" ]; then
    rm -f "$CLI_LAUNCHER"
  elif [ -e "$CLI_LAUNCHER" ]; then
    say "Preserved unrelated CLI launcher: $CLI_LAUNCHER"
  fi
  rm -f "$MANIFEST" "$TESTING_MANIFEST" "$HOST_PATH" "$TOKEN_PATH" "$SOURCE_ROOT_PATH" "$CLI_LAUNCHER_PATH" "$APP_SUPPORT/loaded-extension"
  rm -rf "$APP_SUPPORT/native_host" "$CLI_DIR" "$MANAGER_DIR"
  say "Removed native host and manifest"
  say "If Chrome still shows the extension, remove/reload it from $CHROME_EXTENSIONS_PAGE."
}

case "$ACTION" in
  install|update) install_or_update ;;
  refresh-extension) refresh_extension ;;
  uninstall) uninstall ;;
  status) status ;;
  *) fail "usage: $0 {install|update|refresh-extension|uninstall|status}" ;;
esac
