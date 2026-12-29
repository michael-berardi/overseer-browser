#!/bin/sh
# Builds the one-step release assets for the current commit into <out> (default dist/release):
#   overseer-browser.tar.gz   source bundle WITH the built extension and native binaries (bin/<os>-<arch>)
#   install.sh                the one-step installer
#   SHA256SUMS                checksums of the two files above
# The BUILD machine needs Clack 0.10.11, and Node.js and npm for the browser extension only.
# macOS builds arm64 and x86_64 binaries (signed when OVERSEER_BROWSER_SIGN_IDENTITY is set). Linux binaries
# built elsewhere are added from OVERSEER_BROWSER_LINUX_BIN_DIR/linux-<arch>/overseer-browser.
# Usage: scripts/build-release.sh [out-dir]   (run from a clean checkout of the release tag)
set -eu
cd "$(dirname "$0")/.."
OUT="${1:-dist/release}"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "build-release: the working tree has changes; build from a clean checkout" >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "build-release: Node.js and npm are required to build the extension" >&2; exit 1; }
command -v clack >/dev/null 2>&1 || { echo "build-release: Clack is required to build the native binaries" >&2; exit 1; }
commit=$(git rev-parse HEAD)

# The shipped sources keep a neutral placeholder owner (scripts/check-repo.sh); the released
# installer and binaries get the real GitHub owner/repo, from OVERSEER_BROWSER_RELEASE_REPO or the origin remote.
PLACEHOLDER="example-user/overseer-browser"
slug="${OVERSEER_BROWSER_RELEASE_REPO:-}"
if [ -z "$slug" ]; then
  slug=$(git remote get-url origin 2>/dev/null | sed -E -n 's#^(git@github\.com:|https://github\.com/)([A-Za-z0-9._-]+)/([A-Za-z0-9._-]+)$#\2/\3#p' | sed 's#\.git$##')
fi
printf '%s\n' "$slug" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' ||
  { echo "build-release: cannot tell the GitHub owner/repo; set OVERSEER_BROWSER_RELEASE_REPO=owner/repo (or add a GitHub origin remote)" >&2; exit 1; }
version=$(sed -n 's/^version = "\([0-9.]*\)"$/\1/p' clack/clack.toml)
[ -n "$version" ] || { echo "build-release: clack/clack.toml names no version" >&2; exit 1; }

echo "build-release: building the extension (npm ci + npm run build)"
# Build-time telemetry and registry audit/funding requests are disabled.
export DO_NOT_TRACK=1
export npm_config_audit=false
export npm_config_fund=false
npm ci --prefix extension
npm run build --prefix extension
[ -f extension/.output/chrome-mv3/manifest.json ] || { echo "build-release: the extension build did not produce extension/.output/chrome-mv3/manifest.json" >&2; exit 1; }

rm -rf "$OUT"; mkdir -p "$OUT"
stage=$(mktemp -d "${TMPDIR:-/tmp}/overseer-browser-build.XXXXXX"); trap 'rm -rf "$stage" "$stage.list" "$stage.tar"' EXIT
git archive --format=tar HEAD | tar -x -C "$stage"
for f in clack/src/updates.cl scripts/install.sh; do
  sed "s#\"$PLACEHOLDER\"#\"$slug\"#g; s#github.com/$PLACEHOLDER#github.com/$slug#g" "$stage/$f" > "$stage/$f.stamped" && mv "$stage/$f.stamped" "$stage/$f"
  grep -q "$PLACEHOLDER" "$stage/$f" && { echo "build-release: $f still has the placeholder owner" >&2; exit 1; }
done
chmod 755 "$stage/scripts/install.sh"
mkdir -p "$stage/extension/.output"
cp -R extension/.output/chrome-mv3 "$stage/extension/.output/chrome-mv3"
printf '%s\n' "$commit" > "$stage/COMMIT"
printf '%s\n' "$version" > "$stage/VERSION"
# Updaters of 0.11 and earlier accept an install only when this line names the new version.
mkdir -p "$stage/cli"
printf '# Version marker read by updaters of 0.11 and earlier; no code.\nCLI_VERSION = "%s"\n' "$version" > "$stage/cli/main.py"

add_binary() { # platform file
  mkdir -p "$stage/bin/$1"
  cp "$2" "$stage/bin/$1/overseer-browser"
  chmod 755 "$stage/bin/$1/overseer-browser"
  echo "build-release: added $1"
}
# Built from the stamped copy, so the binaries name the release repository.
if [ "$(uname -s)" = Darwin ]; then
  for pair in darwin-arm64:aarch64-apple-darwin darwin-x86_64:x86_64-apple-darwin; do
    (cd "$stage/clack" && clack build --release --strict --target "${pair#*:}" .)
    out="$stage/clack/.clack-out/${pair#*:}/overseer-browser"; [ -f "$out" ] || out="$stage/clack/.clack-out/overseer-browser" # the native target has no subfolder
    add_binary "${pair%:*}" "$out"
    if [ -n "${OVERSEER_BROWSER_SIGN_IDENTITY:-}" ]; then
      codesign --force --options runtime --timestamp --sign "$OVERSEER_BROWSER_SIGN_IDENTITY" "$stage/bin/${pair%:*}/overseer-browser"
    fi
    rm -rf "$stage/clack/.clack-out"
  done
else
  arch=$(uname -m); [ "$arch" != aarch64 ] || arch=arm64
  (cd "$stage/clack" && clack build --release --strict .)
  add_binary "linux-$arch" "$stage/clack/.clack-out/overseer-browser"
  rm -rf "$stage/clack/.clack-out"
fi
for dir in "${OVERSEER_BROWSER_LINUX_BIN_DIR:-/nonexistent}"/linux-*; do
  [ -f "$dir/overseer-browser" ] || continue
  add_binary "$(basename "$dir")" "$dir/overseer-browser"
done
ls "$stage/bin" | grep -q linux- ||
  echo "build-release: note: no Linux binary in this bundle; Linux installs build from source with Clack"

# Deterministic: sorted names, fixed owner and times.
( cd "$stage" && find . -mindepth 1 | LC_ALL=C sort | sed 's|^\./||' > "$stage.list" )
( cd "$stage" && find . -mindepth 1 -exec touch -t 198001010000 {} + )
if tar --version 2>/dev/null | grep -qi gnu; then
  tar -C "$stage" --owner=0 --group=0 --numeric-owner --mtime=@0 --no-recursion -cf "$stage.tar" -T "$stage.list"
else
  COPYFILE_DISABLE=1 tar -C "$stage" --uid 0 --gid 0 --uname root --gname root --no-xattrs --no-recursion -cf "$stage.tar" -T "$stage.list"
fi
gzip -n -c "$stage.tar" > "$OUT/overseer-browser.tar.gz"
cp "$stage/scripts/install.sh" "$OUT/install.sh"
chmod 755 "$OUT/install.sh"
echo "build-release: release URLs point at github.com/$slug"
( cd "$OUT" && if command -v sha256sum >/dev/null 2>&1; then sha256sum overseer-browser.tar.gz install.sh; else shasum -a 256 overseer-browser.tar.gz install.sh; fi > SHA256SUMS )
echo "built $OUT for $commit"
echo "next: scripts/sign-release.sh $OUT adds the signed bundle that every release ships"
ls -l "$OUT"
