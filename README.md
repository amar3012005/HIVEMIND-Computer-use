# ICARUS computer-use

Safe, fast hands for any AI agent: one command lets it see and use a Mac, a Linux desktop, a browser, another computer over SSH or a cloud desktop, with a person in charge.

The agent reads a window as text, acts on the exact elements it saw, and proves the result on the screen. A step it recognises as sending, deleting, paying, publishing or signing in waits for you; [SECURITY.md](SECURITY.md) says what it cannot recognise.

Open source under [Apache-2.0](LICENSE), from SINGULANCE. No telemetry.

## Install

You need [Node.js](https://nodejs.org) 22.13 or newer, and macOS or Linux.

```sh
npx -y icarus-computer-use@0.1.0 install
npx -y icarus-computer-use@0.1.0 doctor
```

`install` adds the server to the agents it finds: Claude Code, Codex, Cursor and Gemini CLI. Restart the agent afterwards. `doctor` says what works on this computer and how to fix what does not. Any other MCP client: run `npx -y icarus-computer-use@0.1.0` as a stdio server.

The Claude Code plugin uses the installed command: run `npm install -g icarus-computer-use@0.1.0` first. Another computer over SSH needs Node.js 22.13 or newer and, the first time, access to npm: ICARUS installed from npm fetches its own version there with `npx`.

### Undo or roll back

`npx -y icarus-computer-use@0.1.0 uninstall` takes out what `install` added to your agents. It does not touch the Claude Code plugin or a global install: remove the plugin in Claude Code under `/plugin`, and run `npm uninstall -g icarus-computer-use`. To go back to an earlier release, uninstall, then run `install` with that version in place of `0.1.0`; for the plugin, also install that version with `npm install -g`. `0.1.0` is the first stable release, so there is no earlier stable one to go back to.

### From a copy

```sh
git clone https://github.com/singulancelabs/HIVEMIND-Computer-use.git
cd HIVEMIND-Computer-use
npm ci
node dist/cli.js install
```

In a copy, write `node dist/cli.js` wherever this page says `npx -y icarus-computer-use@0.1.0`. For another computer, run `npm link` in a copy there, or set `ICARUS_REMOTE_COMMAND` to how it starts there (for example `node /full/path/dist/cli.js agent`).

What changed in each version is in [CHANGELOG.md](CHANGELOG.md).

## Your first task

Ask your agent:

> Using ICARUS computer-use, open https://example.com in its browser and tell me the heading.

The first use of any app or site asks you, looking included. Your agent asks, or the ICARUS console opens in your browser. Allow `example.com` and the agent answers "Example Domain". If no window can open (a server, an SSH login), run `npx -y icarus-computer-use@0.1.0 console` there and open the address it prints in a browser on that machine; from your own computer, first forward its port over SSH (`ssh -L PORT:127.0.0.1:PORT user@server`, with the port from the address).

## What it can use

| Machine | What it is | Needs |
| --- | --- | --- |
| `browser` | A separate browser with its own sign-ins, not your everyday profile | Chrome, Edge, Chromium or Brave |
| `local` on macOS | The apps on your Mac | Accessibility permission; Screen & System Audio Recording for pictures; an unlocked screen |
| `local` on Linux | The apps on your desktop | An X11 session and `at-spi2-core`. Wayland is best effort |
| a name you add | Another computer: `add pi pi@raspberry.local` | SSH key login, Node.js 22.13 or newer there |
| `cloud` | A disposable E2B desktop | `E2B_API_KEY`; E2B charges for it |

Windows is not supported.

## The six tools

| Tool | What it does |
| --- | --- |
| `machines` | Lists machines and windows; opens an address, app or file; closes a window |
| `observe` | Reads a window as text, with a name for each usable element; only the changes on request; a picture where text shows little |
| `act` | Runs 1 to 20 steps on those elements and stops at the first surprise |
| `task` | States a goal and what proves it done, and checks it on the real screen |
| `wait_for` | Waits for text or a window |
| `receipts` | The record of steps |

The descriptions cost a model about 1,500 tokens. For a model without MCP, `tools --format openai`, `anthropic` or `gemini` prints them in that shape; your own loop passes each call to the MCP server.

## You stay in charge

- **Approvals.** A step that ICARUS recognises, or the agent declares, as one that sends, publishes, deletes, pays, signs in, types a password or presses something unlabelled waits for your yes. A yes covers that one step once. No answer means no. [SECURITY.md](SECURITY.md) says what gets past this.
- **Rules.** `allow site:example.com`, `deny app:terminal`, `rules`. A site rule covers its subdomains. A rules file that cannot be read refuses everything.
- **Stop.** `stop` ends all work at once; `resume` allows it again. The console has the same button.
- **Record.** `receipts` shows each step, whether it happened and who approved it. It is kept 14 days on your computer, readable by you only.
- **Honest results.** A step that may or may not have happened is reported as "unknown" and is never repeated by itself.

## What it does not protect you from

The safeguards hold for what goes through these tools. **An agent that also has a terminal on the same computer can go round them**, for example by editing the rules or driving the screen with a script. Give such an agent only what you would trust it with, or point it at another machine or a cloud desktop.

In a desktop app whose content keeps changing by itself, an element can move in the instant between the last check and the click. ICARUS waits for look-alike elements to hold still and refuses when it cannot be sure, which lowers this risk and does not remove it. The browser checks inside the page at the moment of the click.

The whole list is in [SECURITY.md](SECURITY.md).

## Speed

Measured on an Apple M5 Max (18 cores) with Google Chrome, two runs, on 27 December 2026 ([results](evidence/bench/)):

| | |
| --- | --- |
| Server ready after start | 116 to 117 ms median |
| Look at a page with 100 controls | 5 ms median |
| One click and seeing the result | 79 ms median, 81 ms at the 95th percentile |
| Second look after one change | 93% smaller than the first |
| Wrong clicks on a page that keeps changing | 0 of 100 in each run (the rest refused) |
| 20 small web tasks done by Claude Code (Sonnet), three runs | 19 or 20 finished and proven; 8 to 15 seconds each in the recorded run |

In the two runs that missed one, a step waited for a person's approval with nobody there to give it, and nothing was pressed. These are pages served on the same computer; real sites add their own loading time. Measure yours with `npx -y icarus-computer-use@0.1.0 bench`; `bench --tasks` uses your Claude plan.

## Settings

| Variable | What it sets | Default |
| --- | --- | --- |
| `ICARUS_HOME` | Where rules, the record and the browser profile live | `~/.icarus-computer-use` |
| `ICARUS_ALLOW` | Apps and sites allowed for this run, comma separated | none |
| `ICARUS_ASK` | `0`: refuse anything not allowed instead of asking | ask |
| `ICARUS_APPROVAL_WAIT` | Seconds a step waits for your answer | 45 |
| `ICARUS_APPROVAL_TTL` | Seconds an approval request stays open | 600 |
| `ICARUS_BROWSER_PATH` | The browser to use | found by itself |
| `ICARUS_HEADLESS` | `1`: no browser window | window |
| `ICARUS_CONSOLE_OPEN` | `0`: never open the console by itself | opens |
| `ICARUS_REMOTE_COMMAND` | How the other computer starts ICARUS | its installed `icarus-computer-use`; `npx` when you installed the package |
| `ICARUS_SSH_BIN` | The `ssh` program | `ssh` |
| `ICARUS_CLOUD_MINUTES` | Life of a cloud desktop, 5 to 60 | 30 |
| `ICARUS_E2B_TEMPLATE` | E2B template for the cloud desktop | E2B's desktop |

`npx -y icarus-computer-use@0.1.0 --help` lists every command.

## The E2B pool service

This repository also holds the earlier service that runs browser jobs on leased E2B desktops over HTTP. It is separate from the command above: see [docs/POOL.md](docs/POOL.md).

## Helping

[CONTRIBUTING.md](CONTRIBUTING.md) says how to build, test and propose a change. Report security problems as [SECURITY.md](SECURITY.md) says, not in an issue.

Parts of the design follow ideas from [NVIDIA's NOCA](https://github.com/NVIDIA/NOCA); see [NOTICE](NOTICE). Used packages: [THIRD_PARTY.md](THIRD_PARTY.md).
