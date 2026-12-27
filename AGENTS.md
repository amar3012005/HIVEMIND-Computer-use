# Agent instructions

This repository holds two things that are kept apart:

- **ICARUS computer-use** (`src/icarus`, `plugin/`): the command an AI agent uses to see and control a computer. See [README.md](README.md).
- **The E2B pool service** (the `.mjs` files in `src/`): see [docs/POOL.md](docs/POOL.md).

Rules for both:

- Read `CONTRIBUTING.md` before changing anything. Run `npm test` after every change.
- Never weaken an approval, a rule or `src/operator/authority-policy.mjs` to make a test pass.
- Sign-in, codes, CAPTCHA, credentials, sending, publishing, deleting and payments need a person.
- Never commit keys, tokens, desktop addresses, pictures of anyone's account, `pool-state/` or `receipts/`.
- Keep the HTTP routes in `docs/API.md` as they are.
- Keep changes in this repository. Do not deploy or change SINGULANCE servers from here.
- Add no telemetry and no package under AGPL or GPL. After changing packages run `npm run third-party`.
- The pool service takes a bounded `browser_plan`; do not claim it plans from plain language.
- Its default address is `127.0.0.1:8789`. Do not expose its shared-token API publicly.
