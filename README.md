# OverSeer Browser

<img src="extension/public/icon-128.png" alt="OverSeer Browser icon" width="96">

OverSeer Browser gives each coding agent its own browser window, so your own tabs stay yours.

[Website](https://paretocybernetics.com/projects/overseer-browser/) · [Guide](docs/usage.md) · [Commands](docs/cli.md) · [Releases](https://github.com/michael-berardi/overseer-browser/releases) · [Changelog](CHANGELOG.md)

When an agent uses your everyday browser, windows jump in front of you and tabs change while you work. OverSeer Browser keeps the two of you apart.

Agents use it from the command line to open pages, click, type and take screenshots. It runs a separate copy of Chrome with its own profile. If an agent needs a page you are signed in to, you can lend it that one tab.

## Install

You need Python 3.9 or newer and [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/). On macOS and Linux:

```sh
curl -fsSL https://github.com/michael-berardi/overseer-browser/releases/latest/download/install.sh | sh
```

If your terminal does not find `overseer-browser`, add `~/.local/bin` to your PATH. On Linux, also set `OVERSEER_BROWSER_CHROME` to the full path of Chrome for Testing.

On Windows, in PowerShell. Windows support is experimental and cannot start a separate browser yet:

```powershell
irm https://github.com/michael-berardi/overseer-browser/releases/latest/download/install.ps1 | iex
```

[More about installing and removing it](docs/install.md)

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

`observe` lists the buttons, links and other items you can see on the page and gives each a short name, such as `osr-12`. An agent uses that name to click: `overseer-browser click osr-12`.

## Good to know

- Give each agent its own session name so they do not get in each other's way.
- Sessions in the separate browser share cookies. A session name keeps work apart, but it is not a password.
- Recording video needs your click each time.

## Privacy

- No account, telemetry or cloud service. Nothing is sent to us.
- At most once a day it looks for a new version on GitHub, with one anonymous HTTPS GET. Set `OVERSEER_BROWSER_NO_UPDATE_CHECK=1` to turn it off.
- Screenshots and recordings are saved only when you or your agent asks for them.
- [PRIVACY.md](PRIVACY.md) lists everything stored on your computer.

## Reference

- [Working with several agents, lending tabs and fixing connections](docs/usage.md)
- [All commands](docs/cli.md)
- [How the parts talk to each other](PROTOCOL.md)
- [Reading a page without changing it](DOM_QUERIES.md)
- [Updates](docs/updates.md)
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md)

## License

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.txt). OverSeer Browser is part of [Pareto Cybernetics](https://paretocybernetics.com/projects/overseer-browser/).
