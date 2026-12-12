# T3 usage dashboard

A web page that shows the usage limits of every Claude and Codex subscription you use through [T3 Code](https://github.com/pingdotgg/t3code), across several Macs, on one 7-day timeline.

Each subscription is one row. You can see at a glance when each limit resets and how much of it is used.

It can also show a SuperGrok (Grok Bot) weekly limit, which T3 Code can't read (see [Grok](#grok)).

Not affiliated with T3 Code, Anthropic, OpenAI, xAI or Cursor.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img alt="The usage dashboard: one row per subscription on a 7-day timeline" src="docs/screenshot-light.png">
</picture>

<sub>Screenshots use made-up machine names and emails.</sub>

## The page

The timeline shows 7 days, starting today. Each row has:

- **Weekly bar:** it ends on the day the weekly limit resets, and the strong color shows how much is used.
- **Session block:** the small block above the bar is the current 5-hour session.
- **Model line:** the thin line under a Claude row is a model-specific weekly limit, such as Fable.
- **Dashed bars:** the weeks after the next reset.
- **Red line:** now.
- **Summary:** the column after the last day lists the numbers. It shows used or remaining %, how long until each reset, and the reset time.

Hover a row to see all of its numbers in one card.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-tooltip-dark.png">
  <img alt="Hovering a row shows all of its limits in one card" src="docs/screenshot-tooltip-light.png">
</picture>
 The settings at the top are remembered in the browser:

- row names (machine, email, or both)
- used or remaining
- the "time gone" marker
- colors: each provider's brand color, or one color of your choice for all rows (the logos keep their own colors)
- light or dark theme

## How it works

T3 Code keeps each provider's usage limits in `~/.t3/caches/*.json`. It updates them only when its Usage screen asks.

`collector/collect.mjs` does the same for every machine in `config.json`:

1. **Get a key:** create a 5-minute, read-only T3 key (`t3 auth session issue`), over SSH for remote machines.
2. **Refresh:** send that machine's T3 server the same "refresh limits" request its Usage screen sends (`server.refreshProviders` over its WebSocket).
3. **Read:** revoke the key, then read the cache files.

Everything is written to `data/usage.json`.

**When a machine fails:**

- **Offline:** a machine that can't be reached keeps its last data, marked `offline`.
- **Stale:** if the refresh fails but the files can be read, the machine is marked `stale`.

`server/server.mjs` serves the page on http://localhost:4747. It runs the collector every `refreshHours`. The Refresh button runs it right away.

The refresh request is T3 Code's internal API, not a public one, so a T3 update may break it.

### Grok

A SuperGrok subscription (the one Grok Bot uses) is not visible to T3 Code. T3's "Grok Build" provider needs a separate paid Grok Build plan.

For a machine with `"grok": true`, the collector instead asks Cursor's server for the weekly usage, with the same request Grok Bot makes (`aiserver.v1.DashboardService/GetSandUsageStatus`):

- It signs in with the Grok Build CLI's login from the macOS Keychain. That login must be the same account as Grok Bot: install the CLI from https://cursor.com/install, then run `agent login`.
- The request only reads. The login is never written to disk or shown.
- It works only for the Mac the dashboard runs on (`"ssh": null`).
- If the request fails, the row keeps its last numbers and shows why.

This is an internal API, not a public one, so it may stop working at any time.

## Requirements

- macOS, with the T3 Code desktop app in `/Applications`. Its bundled Node.js runs the scripts, so you don't need to install Node.
- The `t3` command on every machine, with T3 Code running and signed in to your providers.
- For remote machines:
  - SSH access without a password prompt (key-based).
  - Their T3 server reachable from this Mac, for example over Tailscale.

## Setup

1. Copy the example config, then list your machines:

   ```bash
   cp config.example.json config.json
   ```

   Each machine has these fields:
   - **`name`:** shown on the page.
   - **`ssh`:** the SSH host (as in `~/.ssh/config`). Use `null` for this Mac.
   - **`wsHost`:** the address of that machine's T3 server. Use `127.0.0.1` for this Mac.
   - **`t3`:** the path to the `t3` command on that machine.
   - **`grok`** (optional, this Mac only): `true` adds the SuperGrok row, see [Grok](#grok).

2. Collect once to check the config:

   ```bash
   ./collector/run.sh
   ```

3. Install the server, which starts at login and restarts if it stops:

   ```bash
   ./launchd/install.sh
   ```

4. Open http://localhost:4747.

The server log is in `logs/server.log`.

**To stop the server:**

```bash
launchctl bootout gui/$(id -u)/local.usage-dashboard.server
```

## Credits

The Claude and OpenAI logos are from [Simple Icons](https://simpleicons.org) (CC0). The Grok logo is from [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT). They are trademarks of Anthropic, OpenAI and xAI.

## License

MIT
