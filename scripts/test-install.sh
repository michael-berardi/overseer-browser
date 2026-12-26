#!/bin/sh
# One-step installer test: builds the release assets once, then installs into a throwaway HOME from a
# local file:// folder (no server, no port): version, upgrade re-run, corrupt archive, foreign command.
set -eu
cd "$(dirname "$0")/.."
ROOT=$(pwd)
DIST="$ROOT/dist/release"
scripts/build-release.sh "$DIST"
version=$(tar -xzOf "$DIST/overseer-browser.tar.gz" VERSION)
if grep -q 'example-user' "$DIST/install.sh"; then echo "released installer still has the placeholder owner" >&2; exit 1; fi

work=$(mktemp -d "${TMPDIR:-/tmp}/overseer-browser-test.XXXXXX")
trap 'rm -rf "$work"' EXIT
fail() { echo "test-install: $1" >&2; exit 1; }
# PATH holds neither Clack nor Homebrew tools: the bundled binary must be enough.
run_install() { # home base
  env -u OVERSEER_BROWSER_BIN_DIR -u OVERSEER_BROWSER_HOME -u XDG_DATA_HOME -u XDG_CONFIG_HOME HOME="$1" PATH=/usr/bin:/bin OVERSEER_BROWSER_RELEASE_BASE="file://$2" sh "$DIST/install.sh"
}
mkdir -p "$work/home" "$work/bad" "$work/badhome" "$work/foreign/.local/bin"
run_install "$work/home" "$DIST" >"$work/first.log" 2>&1 || { cat "$work/first.log"; fail "install failed"; }
env HOME="$work/home" "$work/home/.local/bin/overseer-browser" --version | grep -q "\"cli_version\":\"$version\"" || fail "wrong version"
run_install "$work/home" "$DIST" >"$work/second.log" 2>&1 || { cat "$work/second.log"; fail "upgrade re-run failed"; }
[ "$(find "$work/home/.overseer-browser/releases" -maxdepth 1 -name 'release-*' | wc -l | tr -d ' ')" = 1 ] || fail "old releases were kept"
env HOME="$work/home" "$work/home/.local/bin/overseer-browser" uninstall >"$work/uninstall.log" 2>&1 || { cat "$work/uninstall.log"; fail "uninstall failed"; }
[ ! -e "$work/home/.local/bin/overseer-browser" ] || fail "uninstall left the launcher"
cp "$DIST/overseer-browser.tar.gz" "$DIST/SHA256SUMS" "$work/bad/"
printf 'corrupted bytes' >>"$work/bad/overseer-browser.tar.gz"
if run_install "$work/badhome" "$work/bad" >"$work/bad.log" 2>&1; then fail "corrupt archive was accepted"; fi
grep -q "checksum mismatch" "$work/bad.log" || { cat "$work/bad.log"; fail "corrupt run failed for the wrong reason"; }
[ ! -e "$work/badhome/.overseer-browser/releases" ] || fail "corrupt run installed something"
printf '#!/bin/sh\necho not ours\n' >"$work/foreign/.local/bin/overseer-browser"
chmod +x "$work/foreign/.local/bin/overseer-browser"
run_install "$work/foreign" "$DIST" >"$work/foreign.log" 2>&1 || { cat "$work/foreign.log"; fail "install next to a foreign command failed"; }
grep -q "not ours" "$work/foreign/.local/bin/overseer-browser" || fail "an unrelated command was overwritten"
echo "all installer tests passed"
