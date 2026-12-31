# Changes

## 0.1.0

First stable release of ICARUS computer-use.

- Six tools over MCP: look at a window as text, act on what was seen, prove the result.
- Desktop apps on macOS and Linux, a separate browser, other computers over SSH, E2B cloud desktops.
- Approvals for steps recognised or declared as sending, publishing, deleting, paying or signing in (limits in SECURITY.md); rules per app and site; stop; a record of every step.
- One command adds it to Claude Code, Codex, Cursor and Gemini CLI; a Claude Code plugin.
- Tool descriptions in OpenAI, Anthropic and Gemini shapes.
- Speed and task measurements you can run yourself.

### Known not to work, or not yet proven

- Windows is not supported.
- Wayland is best effort.
- Desktop apps on a Mac need an unlocked screen.
- E2B cloud desktops were tested with stand-ins only, not on E2B itself.
- With nobody there to approve, a task can stop at a step the agent itself marks as needing a person. This happened to one of 20 small test tasks in two of three runs.
- An element replaced by an identical one (same label, same place) may be treated as the same element and clicked.
- This is the first stable release: to undo it, uninstall (see the README).
- See [SECURITY.md](SECURITY.md) for what the safeguards do not cover.
