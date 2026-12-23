#!/bin/sh
# Adds overseer-browser-signed-release.zip to the files that scripts/build-release.sh left in <out>
# (default dist/release): a bundle, signed with a Developer ID and notarized by Apple, that holds those exact files.
# Every release ships it. macOS only.
# Usage: OVERSEER_BROWSER_SIGN_IDENTITY="Developer ID Application: ..." OVERSEER_BROWSER_NOTARY_PROFILE=<notarytool keychain profile> \
#          scripts/sign-release.sh [out-dir]   (a relative one starts at the repository root, as in build-release.sh)
set -eu
cd "$(dirname "$0")/.."
OUT="${1:-dist/release}"
fail() { echo "sign-release: $1" >&2; exit 1; }
# The checksums as scripts/build-release.sh writes them, of the files in $1.
sums() { ( cd "$1" && shasum -a 256 overseer-browser.tar.gz overseer-browser.zip install.sh install.ps1 ); }
# A failed run leaves no signed bundle, not even the one of an earlier build.
SIGNED="$OUT/overseer-browser-signed-release.zip"
rm -f "$SIGNED" "$SIGNED.new"
[ -n "${OVERSEER_BROWSER_SIGN_IDENTITY:-}" ] || fail "set OVERSEER_BROWSER_SIGN_IDENTITY to a Developer ID Application identity"
[ -n "${OVERSEER_BROWSER_NOTARY_PROFILE:-}" ] || fail "set OVERSEER_BROWSER_NOTARY_PROFILE to a notarytool keychain profile"
for f in SHA256SUMS overseer-browser.tar.gz overseer-browser.zip install.sh install.ps1; do
  [ -f "$OUT/$f" ] || fail "$OUT/$f is missing; run scripts/build-release.sh first"
done
[ "$(uname -s)" = Darwin ] || fail "signing needs macOS"
sums "$OUT" | cmp -s - "$OUT/SHA256SUMS" || fail "$OUT/SHA256SUMS is not the checksum list of the four release files"
version=$(tar -xzOf "$OUT/overseer-browser.tar.gz" cli/main.py | sed -n 's/^CLI_VERSION = "\(.*\)"$/\1/p')
[ -n "$version" ] || fail "$OUT/overseer-browser.tar.gz names no version"

work=$(mktemp -d "${TMPDIR:-/tmp}/overseer-browser-sign.XXXXXX"); trap 'rm -rf "$work"; rm -f "$SIGNED.new"' EXIT
bundle="$work/OverSeerBrowserRelease.bundle"
mkdir -p "$bundle/Contents/Resources"
for f in SHA256SUMS overseer-browser.tar.gz overseer-browser.zip install.sh install.ps1; do cp "$OUT/$f" "$bundle/Contents/Resources/$f"; done
cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.paretocybernetics.overseer-browser-release</string>
<key>CFBundlePackageType</key><string>BNDL</string>
<key>CFBundleVersion</key><string>$version</string>
</dict></plist>
PLIST
xattr -cr "$bundle"
codesign --force --timestamp --sign "$OVERSEER_BROWSER_SIGN_IDENTITY" "$bundle"
codesign --verify --strict "$bundle"
ditto -c -k --norsrc --keepParent "$bundle" "$work/overseer-browser-signed-release.zip"
code=0
xcrun notarytool submit "$work/overseer-browser-signed-release.zip" --keychain-profile "$OVERSEER_BROWSER_NOTARY_PROFILE" --wait > "$work/notary.txt" 2>&1 || code=$?
cat "$work/notary.txt"
[ "$code" = 0 ] || fail "notarytool stopped with exit $code before Apple accepted the bundle (see its output above)"
grep -q '^ *status: Accepted$' "$work/notary.txt" || fail "Apple did not accept the bundle (see the notarytool output above)"

# What a user unpacks, not what is still here.
mkdir "$work/check"
ditto -x -k "$work/overseer-browser-signed-release.zip" "$work/check"
spctl --assess --type install "$work/check/OverSeerBrowserRelease.bundle" || fail "Gatekeeper refuses the unpacked bundle"
unpacked="$work/check/OverSeerBrowserRelease.bundle/Contents/Resources"
if ! sums "$unpacked" | cmp -s - "$OUT/SHA256SUMS" || ! cmp -s "$unpacked/SHA256SUMS" "$OUT/SHA256SUMS"; then fail "the unpacked files are not those of $OUT"; fi
cp "$work/overseer-browser-signed-release.zip" "$SIGNED.new"
mv "$SIGNED.new" "$SIGNED"
echo "signed and notarized $SIGNED ($version)"
