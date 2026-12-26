#!/bin/sh
# Repository invariants: neutrality, one outbound request, no telemetry, no Python sources.
set -eu
cd "$(dirname "$0")/.."
fail() { echo "check-repo: $1" >&2; exit 1; }
if git grep -nE '/(Users|home)/[a-z]' -- ':!extension/package-lock.json' ':!scripts/check-repo.sh' | grep -vE '/(Users|home)/(example|you|user|runner)'; then fail "a personal path is committed"; fi
grep -q '"example-user/overseer-browser"' clack/src/updates.cl || fail "the release repository placeholder is missing"
grep -q '^REPO="example-user/overseer-browser"' scripts/install.sh || fail "install.sh has no placeholder"
[ "$(cat clack/src/*.cl | grep -c 'http::send')" = 1 ] || fail "the update check must be the only HTTP request"
if grep -nE 'std::net::Tcp|TcpStream|TcpListener' clack/src/*.cl; then fail "unexpected network access"; fi
if grep -niE '"(@sentry/|posthog|mixpanel|amplitude|analytics|segment)' extension/package.json; then fail "telemetry dependency"; fi
for f in scripts/build-release.sh scripts/manage-macos.sh; do
  for s in DO_NOT_TRACK=1 npm_config_audit=false npm_config_fund=false; do grep -q "$s" "$f" || fail "$f does not set $s"; done
done
[ -z "$(git ls-files '*.py')" ] || fail "Python sources are committed"
echo "check-repo: OK"
