# Contributing

Thank you for helping. Report security problems as [SECURITY.md](SECURITY.md) says, not here.

## Build and test

You need Node.js 22.13 or newer, and Chrome, Edge, Chromium or Brave for the browser tests.

```sh
npm ci
npm test
```

Tests that need something you do not have are skipped and say so:

| Tests | Need |
| --- | --- |
| `test/browser.test.mjs` and others using a page | A browser; `ICARUS_BROWSER_PATH` if it is not found |
| `test/desktop.test.mjs` | A Linux desktop session with `at-spi2-core` |
| `test/remote.test.mjs` (real SSH part) | `ICARUS_TEST_SSH` and `ICARUS_TEST_SSH_TARGET` for a test login |

No test needs a key or costs money. `node dist/cli.js bench` measures speed and wrong clicks.

## Proposing a change

1. Open an issue first for anything larger than a fix.
2. Add a test that fails without your change.
3. Run `npm test`, and `npm run third-party` if you changed packages.
4. Open a pull request. The checks run on Linux and macOS and must pass.

## Ground rules

- Do not weaken an approval, a rule or a check to make something easier.
- When the tool cannot be sure, it does nothing and says why.
- No telemetry. No package under AGPL or GPL. Code taken from elsewhere keeps its notice and is named in `NOTICE`.
- Keys, tokens and pictures of real accounts never go into the repository.
- Contributions are under Apache-2.0, as section 5 of the [licence](LICENSE) says.
