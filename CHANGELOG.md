# Changelog

## 0.13.6 — 2027-01-02

- Rebuild the native CLI and host binaries on Clack 0.11.0 and update documented Clack toolchain references.

## 0.13.5 — 2027-01-01

- Rebuild the native CLI and host binaries on Clack 0.10.13 (fixing borrowed-view use-after-free in `splitn`/`rsplitn` and view-returning calls) and update documented Clack toolchain references.

## 0.13.4 — 2026-12-29

- Rebuild the native CLI and host binaries on Clack 0.10.12 and update documented Clack toolchain references.

## 0.13.3 — 2026-12-29

- Rebuild the native CLI and host binaries on Clack 0.10.11 and update documented Clack toolchain references.

## 0.13.2 — 2026-12-28

- Rebuild the native CLI and host binaries on Clack 0.10.10 and update documented Clack toolchain references.
- The Linux source installer downloads the checksum-verified release binary when one is available before it builds with Clack.

## 0.13.1 — 2026-12-28

- Rebuild the native CLI and host binaries on Clack 0.10.7 and update documented Clack toolchain references.

## 0.13.0 — 2026-12-26

- **Zero-dependency popup (-93% bundle size):** replaced React 19 and ReactDOM with vanilla TypeScript DOM, shrinking the popup bundle from 232.7 KB to 17.2 KB raw (71.8 KB to 6.0 KB gzip), removing the unused `modulepreload-polyfill` chunk, integrating the recording consent UI, eliminating 2-second idle polling, fixing WCAG 2.1 AA contrast and long-URL wrapping, and removing stale copy.
- **DOM snapshot, query, wait & automation engine:** eliminated interleaved layout reflows and quadratic path walks in snapshots, omitted duplicate container text, `disabled: false`, `html`/`body`, and redundant implicit roles for substantially smaller snapshots and cleaner `observe_delta` diffs, added O(1) Shadow DOM ref caching with detached-iframe validation and duplicate-ref disambiguation, fixed `dom_query` text searches on >64 KB pages with native `querySelectorAll` fast paths, switched action mutation flushes to unthrottled `MessageChannel`, improved accessible name resolution, React `<select>`, hidden file-input uploads, pointer/mouse click/hover fidelity, `visibility: visible` overrides, and scoped `wait` observers.
- **Zero-decode screenshot fast path & debugger hardening:** uncropped PNG/JPEG captures that fit the 850 KB frame limit now parse IHDR/SOF dimensions from the header prefix and pass through directly with zero `OffscreenCanvas` decode/re-encode; oversized fallback probes `0.24` early to skip impossible scales; viewport rides on the frame probe to cut IPC hops; uncover caches working positions and waits via `visibilitychange`. `DebuggerBridge` now enforces wall-clock 5-minute TTL across sleep, cleans up orphaned attachments via `storage.session`, preserves grants on recoverable input errors, validates targets after `attach()` to prevent infobar-shift races, and sends complete CDP key/mouse definitions.
- **MV3 security, dispatch latency & lifecycle hygiene:** enforced exact popup/meeting sender verification on all `chrome.runtime.onMessage` handlers, validated `debugger.*` parameters and strict `parseNativeRequest` schemas, persisted console/network capture keys and recording state in `storage.session`, awaited unified parallel cold-start state, guarded `permissions.remove` for required `<all_urls>`, cut per-command IPC hops and O(N²) batch serialization, switched base64 upload/recording codecs to indexed/chunked loops, cleared the reconnect alarm while connected, wired `windows.onRemoved` and navigation timeout cancellation, and removed unthrottled Meet/Zoom DOM mutation observers when the Navigation API is available.

## 0.12.0 — 2026-12-26

- The CLI and native host are rewritten in Clack and ship as one native binary for macOS (arm64, x86_64). Users no longer need Python.
- Windows is no longer supported; its installers are removed. Stay on 0.11.8 there.
- Linux release bundles include a binary only when the release was built with one; otherwise build from source with Clack 0.10.0.
- `scripts/select-relay.py` is now `overseer-browser select-relay RUNTIME_ROOT`.

## 0.11.8 — 2026-12-22

- An update never prunes an extension folder that Chrome may still load. When macOS does not let the terminal read Chrome's profile, the installer cannot tell which `runtimes/` copy Chrome uses; it took that for "none" and could remove the one in use after 30 days. It now keeps them all, says why, and starts their 30 days again.
- `refresh-extension` names that cause instead of "no unpacked OverSeer Browser folder is loaded in Chrome", and uses the folder of the last refresh. `docs/install.md` says how to name the folder the first time.

## 0.11.7 — 2026-12-22

- Tabs in your own Chrome window (`--user-window`) open in the background. `open`, `navigate` and `tabs create` no longer switch to the tab or raise Chrome, also when they reuse a tab that is already open. `--focus` and `tabs focus` still do. Until now taking focus was the default and `--no-focus` turned it off.
- `docs/cli.md`, `docs/usage.md` and `PROTOCOL.md` describe `--user-window`, `--focus` and `tabs focus`, which were only in `--help`.
- The release has `overseer-browser-signed-release.zip` again, the signed and notarized bundle of the release files that 0.11.5 and 0.11.6 lacked. `scripts/sign-release.sh` makes it.

## 0.11.6 — 2026-12-19

- Remove redundant `optional_host_permissions` (`<all_urls>`, `http://*/*`, `https://*/*`) from the MV3 manifest because required `host_permissions` already includes `<all_urls>`, eliminating Chrome's three redundant-permission errors on `chrome://extensions`.

## 0.11.5 — 2026-12-19

- Add `--user-window`, `--focus` / `--no-focus`, and `tabs focus [TAB_ID]` support for `sessions start`, `tabs create`, `open`, and `navigate`.
- Fix CLI `--` opaque data operand parsing when global options (such as `--tab-id`, `--session`, or `--timeout`) appear between the command/ref and `--`, while keeping implicit opaque values (like `fill REF --session` and `type REF --json`) intact.

## 0.11.4 — 2026-11-30

- Retire the legacy pre-rebrand native messaging host migration shim and fix macOS uninstall cleanup so only `com.paretocybernetics.overseer_browser` is registered, checked, and removed.

## 0.11.3 - 2026-11-27

- Privacy: README's Privacy section stays short and links to `PRIVACY.md`, which now lists every local write with its path, contents, lifetime and cleanup, including the update state, the automatic-update log, the update rollback copy (`~/.overseer-browser/previous`), installer temp and staging folders, runtime trees, `host.log`, `agent-v1/chrome.log`, OS-temp outputs and kept evidence.
- Installer cleanup: `install.sh` and `install.ps1` remove temp folders left by a killed run once they are older than six hours; `install.sh` and the macOS and Linux platform installers remove staging and publish leftovers older than an hour. Fresh folders that a concurrent install may own are left alone.
- macOS and Linux installers prune old `runtimes/` trees. A tree is kept while a launcher, native-messaging manifest, browser profile (a folder Chrome loads unpacked) or `OVERSEER_BROWSER_RUNTIME`/`OVERSEER_BROWSER_EXTENSION` names it, and symlinked trees are never touched. Other trees go once all their files are older than 30 days, counted from the last install that found them in use. A pruning failure is reported and does not fail the install.
- The update check, notices, popup Updates section, `update` and its rollback copy are unchanged from 0.11.0: one anonymous check a day at most, off with `OVERSEER_BROWSER_NO_UPDATE_CHECK=1` or `update --auto-check off`.

## 0.11.0

- Update notices: after a command in a terminal, the CLI says when a newer stable release exists (stderr, at most once a day per version; never in JSON, CI, agent or non-interactive runs). The extension popup has an Updates section with Install Update, Skip This Version, Remind Me Later, both settings, the version and Check Now.
- The check is one anonymous request a day to the public GitHub release record, made in a detached background process; state is one `0600` file in the cache folder.
- `overseer-browser update` now installs the newest release: it verifies the installer and bundle against `SHA256SUMS` before changing anything, keeps one rollback copy and restores it if the install fails. New: `update --check` (exit 0/10/1), `--skip`, `--auto on|off|status` (automatic updates, off by default), `--auto-check on|off` and `--rollback`. Source checkouts keep reinstalling from the checkout.
- Release bundles now carry the real repository in their bundled installers and update check.
- Privacy: a short README Privacy section, with the full network and local-data details in PRIVACY.md, which also corrects its statements about local deletion, browser-session state and the optional local meeting adapter.
- Regression tests reject telemetry/analytics clients, collection endpoints and outbound network calls other than the update check. Release and source builds disable npm audit/funding requests and set `DO_NOT_TRACK`.
- The isolated Chrome launch log (`agent-v1/chrome.log`) is now created owner-only and trimmed in place to its newest 256 KiB once it passes 1 MiB, instead of growing without bound.
- SECURITY.md no longer says `activeTab` is absent; it is declared only for the popup-consented recording workflow.

## 0.10.17

- Page evaluation now works in the session's own Agent Window without a popup capability grant and falls back to bounded MAIN-world script injection when Chrome has no User Scripts grant, so clean managed owned sessions can run viewability checks without an operator gesture. Borrowed tabs still require the popup grant, and strict-CSP pages still require User Scripts.

## 0.10.16

- Post-load `evaluate` and `scroll` in a session-owned, active, normal Agent Window now briefly move that window clear of any cover, so IntersectionObserver callbacks and rendering-dependent page work run while the document is visible. Operator windows, borrowed tabs, inactive tabs and non-normal windows are untouched; original bounds are restored. If the window cannot be made visible, the command runs in place instead of failing.
- `network start` captures bounded `navigator.sendBeacon` metadata for 60 seconds; `network read` reports it beside Resource Timing entries (method, redacted URL, content type and body size only), and `network stop` restores the page immediately.

## 0.10.15

- Hidden maximized Agent Window screenshots: the window is moved back first and maximized in a second step (Chrome rejects a maximized state combined with bounds), and element screenshots in a hidden maximized window are refused rather than captured against a changed layout. Full-viewport captures are unchanged.

## 0.10.14

- Hidden Agent Window screenshots now also work for a window Chrome reports as maximized (a 1920x1080 window on a 1920x1080 display): it is moved as a normal window for the capture and maximized again afterwards. Minimized and fullscreen windows are still refused.

## 0.10.13

- Hidden Agent Window screenshots: when Chrome refuses one of the positions tried (a large window cannot be placed there), the extension skips it and tries the next, so a 1920x1080 Agent Window is captured as well as a mobile one.

## 0.10.12

- Screenshots of an Agent Window that Chrome reports as hidden (covered by another window, so `document.visibilityState` is `hidden`) now work. For the session's own Agent Window only, the extension moves it by `left`/`top` to a position where it is visible, waits for the document to report visible, runs the usual paint and scroll checks, captures, and puts the window back. It never focuses, raises or resizes the window, never touches the operator's windows or borrowed tabs, and keeps the operator's authenticated session. A window that stays hidden at every position, or is minimized, maximized or fullscreen, still fails with `screenshot_tab_not_painting`; the stale-frame guard is unchanged.

## 0.10.11

- Isolated Chrome launches no longer inherit the caller's environment. The supervisor, Chrome and its version probe get an allowlist of runtime variables only, so credentials exported in a terminal never reach the launched browser's command line or environment.

## 0.10.10

- When scoped control is refused, the CLI says whether its dedicated browser was stopped, left running, or could not be stopped. It no longer suggests retrying `sessions stop` against the same rejected connection.
- Document screenshot probe limits: Chrome pages that disallow script injection now return `screenshot_probe_failed` rather than an unverified image.

## 0.10.9

- Screenshots no longer return silent stale pixels. Every capture first proves the tab is painting (visibility plus two animation frames inside a 500 ms bound, retried once so a busy but painting page is not refused) and pins the scroll offset it belongs to, then re-checks both after the capture: an unpainted or hidden tab fails fast as `screenshot_tab_not_painting` instead of returning its last painted frame (typically the top of the page, long after a scroll), a viewport that moves under the frame fails as `screenshot_viewport_changed`, and a probe that cannot run is `screenshot_probe_failed`. Successful results report the verified `frame` state. No new permission, no debugger escalation and no forced focus.
- A refused scoped command now says why. `extension_upgrade_required` keeps the same capability and scope check but reports `reason`, the observed extension version, the required CLI version, the connection mode (`operator-relay` or `managed-isolated`) and the remediation in the error `details`; when the managed lane had to launch the isolated browser for that command, the instance it started is stopped instead of being left running after the refusal.
## 0.10.8

- Fix screenshot retries triggering Chrome capture quota errors, and report covered or minimized Agent Windows and persistent rate limits with actionable messages.
- Make isolation tests independent of launchd.

## 0.10.7

- Refuse overlong runtime socket paths with an actionable error naming `OVERSEER_BROWSER_RUNTIME`, instead of crashing during socket binding.

- Malformed DOM query transport errors now return `invalid_response` instead of raising an exception or passing through an invalid envelope. Valid transport errors are unchanged.
- Shorten the README and move installation, usage and CLI details into guides. Correct stale installer instructions; retain release-first installation.

## 0.10.6

- macOS: a failed or slow process lookup is no longer read as the isolated browser having exited. The launchd process handle reads the start time through `proc_pidinfo` without forking, so a running Chrome stays supervised and a second instance never starts on the same profile; the supervisor also no longer forks `ps` about ten times a second.
- macOS: roughly one launchd start in twenty lost its child because the wrapper exited before the child left the job's process group, so Chrome fell back to a direct start. The wrapper now waits for that.
- macOS: when launchd starts the wrapper after the wait, the start is cancelled (exclusive-create marker) and only then started directly, so the late wrapper never runs a second copy on the same profile. A command that fails to exec after its pid was reported now names the cause in `chrome.log`.
- `launchctl` is resolved to an absolute path, so a PATH without `/bin` still uses launchd.
- `status` shows the coalition hint when the live browser shares the caller's coalition, even when the socket is connected.

## 0.10.5

- macOS: the isolated supervisor and its Chrome for Testing now start in their own launchd process coalition instead of the caller's. Previously a browser started from a terminal pane shared the terminal multiplexer's coalition, so quitting Chrome from the Dock could stop the multiplexer and every session in it. If launchd refuses, the cause is logged once and the process starts directly as before. `status` and `doctor` report whether the live browser shares a coalition with the calling shell. Linux and Windows are unchanged.
