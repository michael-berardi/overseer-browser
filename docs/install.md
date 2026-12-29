# Installation and updates

[Back to README](../README.md)

## Requirements

- macOS or Linux. Windows is not supported.
- [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/)
  for the default isolated agent browser. On macOS the CLI looks for
  `/Applications/Google Chrome for Testing.app`; set `OVERSEER_BROWSER_CHROME`
  to use another location. The dedicated-browser lifecycle supports macOS and
  Linux.
- Clack 0.10.11, Node.js and npm only for the source routes below (release
  bundles ship the native binary and the built extension).
- Any Chromium-family browser (Chrome, Edge, Brave, Chromium) if you also want
  to lend tabs from your everyday browser.

## Install

### Release bundles

Release bundles include the built extension and do not need Node.

macOS and Linux:

```sh
curl -fsSL https://github.com/michael-berardi/overseer-browser/releases/latest/download/install.sh | sh
```

The installer downloads the release bundle (`overseer-browser.tar.gz`) with the
native binary and the built extension, verifies its SHA-256 against `SHA256SUMS`
before installing anything, unpacks it into a versioned folder under
`~/.overseer-browser`, and runs the platform installer from there. That registers
the per-user native host and puts `overseer-browser` in `~/.local/bin`. It never
uses sudo and never edits shell profiles. It finishes with a version check and
prints the one manual step it cannot do for you: open `chrome://extensions`,
enable Developer mode, click **Load unpacked** and select the printed
`~/.overseer-browser/extension` folder (the dedicated agent browser loads the
extension by itself; this step is for your everyday Chrome).

Update with `overseer-browser update` (or by re-running the same one-liner);
see [Updates](updates.md) for the anonymous daily update check, its opt-outs
and rollback. `update` keeps the release it replaces in `<install>/previous`
for `overseer-browser update --rollback` until the new version completes its
first successful command (or after 7 days). The next install sweeps temp and
staging leftovers of an interrupted run, and macOS/Linux installers prune
runtime trees nothing uses any more once their files are older than 30 days
(see the source install below); [PRIVACY.md](../PRIVACY.md) lists every local
write with its lifetime. Remove by deleting the tool folder
(`~/.overseer-browser`), the
`overseer-browser` shim in your bin folder, and the native host entries the
installer printed; then remove the extension from `chrome://extensions`.
Overrides for tests and pins: `OVERSEER_BROWSER_HOME`, `OVERSEER_BROWSER_BIN_DIR`,
`OVERSEER_BROWSER_VERSION`, `OVERSEER_BROWSER_RELEASE_BASE`.

### macOS from source

```sh
git clone https://github.com/michael-berardi/overseer-browser.git
cd overseer-browser
./scripts/manage-macos.sh install
overseer-browser status
```

The installer builds the extension, stages it, and registers a per-user native
host and the `overseer-browser` CLI. It never opens or reloads your everyday
Chrome.

To update, pull, rerun the installer's update step, and move the extension
Chrome already loaded to the new version (Chrome's Reload button only rereads
the folder it loaded from), then have the extension reload itself:

```sh
git pull --ff-only
overseer-browser update
overseer-browser refresh-extension   # refuses while agent sessions are active
overseer-browser --session default extension reload
```

`extension reload` needs 0.9.2 or later already loaded; an older loaded
extension needs one Reload click in `chrome://extensions`. The extension
reconnects to the native host on its own within seconds.

`refresh-extension` reads in Chrome's profile which folder the extension was
loaded from. If macOS does not let your terminal read the profile, it uses the
folder of the last refresh. The first time, name the folder yourself;
`chrome://extensions` shows it under **Details**, "Loaded from":

```sh
OVERSEER_BROWSER_LOADED_EXTENSION="<folder>" overseer-browser refresh-extension
```

`overseer-browser status` reports `extension_update` when the loaded extension
is older than the installed CLI.

`overseer-browser uninstall` removes the native host and CLI; remove the
extension from `chrome://extensions` yourself.

### Linux from source

```sh
git clone https://github.com/michael-berardi/overseer-browser.git
cd overseer-browser
npm ci --prefix extension && npm run build --prefix extension
./scripts/install-linux.sh
```

The script registers the native host and CLI for Chrome, Chromium, Brave and
Edge. After `git pull --ff-only`, rebuild the extension and rerun the installer to update.
Load the new extension directory printed by the installer. Runtime trees still
named by a launcher, native-messaging manifest, browser profile (a folder Chrome
loads unpacked) or `OVERSEER_BROWSER_RUNTIME`/`OVERSEER_BROWSER_EXTENSION` are
kept, as are symlinked trees; a later install prunes other copies once their
files are older than 30 days, counted from the last install that found them in use.

### Long runtime paths

Unix sockets have a platform-specific path limit (103 bytes on macOS, 107 on
Linux). If the host reports that its socket path is too long, set
`OVERSEER_BROWSER_RUNTIME` to a shorter, private directory for both the CLI and
the native host. This also applies to unusually long home directories.
