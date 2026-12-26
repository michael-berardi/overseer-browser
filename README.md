# OverSeer Browser

A separate browser window for every coding agent, so your own tabs stay yours.

**Lend an agent one signed-in tab instead of your whole browser. The rest of its work runs in a dedicated Chrome profile that never takes focus unless you ask.**

[Website](https://paretocybernetics.com/projects/overseer-browser/) · [Guide](docs/usage.md) · [Commands](docs/cli.md) · [Releases](https://github.com/michael-berardi/overseer-browser/releases) · [Changelog](CHANGELOG.md)

<img src="extension/public/icon-128.png" alt="OverSeer Browser icon" width="96">

## Why OverSeer Browser

An agent in your everyday browser makes windows jump forward and tabs change while you work.

- **Its own browser.** Agents work in a separate copy of Chrome with its own profile.
- **A window per session.** Each agent has its own window, selected tab and cleanup.
- **One-tab handoff.** Borrow a signed-in tab when needed; it is returned when the session stops.
- **Quiet in your browser.** Tabs opened in your own window stay in the background.
- **Short names for page items.** An agent reads a page, then clicks by name instead of guessing coordinates.

## Install

On macOS and Linux, with Python 3.9 or newer and [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/):

```sh
curl -fsSL https://github.com/michael-berardi/overseer-browser/releases/latest/download/install.sh | sh
```

If your terminal does not find the command, add `~/.local/bin` to your PATH. On Linux, set `OVERSEER_BROWSER_CHROME` to the full path of Chrome for Testing. [Windows (experimental) and removal](docs/install.md)

## First use

```sh
export OVERSEER_BROWSER_SESSION=demo
overseer-browser sessions start demo
overseer-browser tabs create https://example.com
overseer-browser observe
overseer-browser screenshot
overseer-browser sessions stop
```

The first time, approve the extension in the new browser, then open its popup and turn on the connection and site access. If the command stops waiting before you finish, run it again.

`observe` lists visible buttons, links and other items, each with a short name such as `osr-12`. Click one with `overseer-browser click osr-12`.

## What you can do

- Open pages, click, type, take screenshots and upload files from the command line.
- Run [several agents at once](docs/usage.md), each under its own session name.
- Read pages [without changing them](DOM_QUERIES.md).
- Record video, with your click each time.
- Build a client on the [protocol](PROTOCOL.md).

## Limits

- Sessions in the dedicated browser share cookies. A session name separates work; it is not a security boundary.
- Lending a tab means loading the extension into your own browser and approving it once.
- Windows support is experimental and cannot start the separate browser yet.

## Privacy

- No account, telemetry or cloud service. Nothing is sent to us.
- At most once a day, one anonymous update check on GitHub. `OVERSEER_BROWSER_NO_UPDATE_CHECK=1` turns it off.
- Screenshots and recordings are saved only when you or your agent asks.
- [PRIVACY.md](PRIVACY.md) lists everything stored on your computer.

## License

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.txt), [Updates](docs/updates.md), [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md). Part of [Pareto Cybernetics](https://paretocybernetics.com/projects/overseer-browser/).
