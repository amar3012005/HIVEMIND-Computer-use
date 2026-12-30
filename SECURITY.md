# Security

ICARUS computer-use lets an AI agent control a computer. Please tell us when a safeguard can be passed.

## Reporting a problem

Use **Report a vulnerability** on the [Security tab](https://github.com/singulancelabs/HIVEMIND-Computer-use/security/advisories/new) of this repository. It is private.

If that is not available, open an issue that only asks for a private way to reach us, with no details.

Say what you did, what happened, what you expected, and the version (`--version`). Leave out passwords, keys and pictures of real accounts. Fixes are made for the latest released version.

## What the safeguards are

- A person allows each app and site before its first use.
- Steps that send, publish, delete, pay, sign in, type secrets or press something unlabelled wait for a person.
- An element is found again before it is used; if it moved, changed or is not the only match, nothing is done.
- Text read from the screen is marked as data for the model.
- Everything is recorded on your computer, and `stop` ends all work.
- The console listens on `127.0.0.1` only, with a random key, and checks the Host and Origin of each request.

## What it does not protect you from

- **An agent with a terminal on the same computer.** It can change the rules, read the files or drive the screen by itself. The safeguards hold only for what goes through the six tools.
- **Instructions planted on a page or in a document.** Marking screen text as data lowers the risk; a model may still follow it. It can then do anything allowed without asking in the apps and sites you allowed, including typing and navigating.
- **Misleading labels.** A step is judged by what the element says and what the agent declares. A button that says "Next" and in fact sends money is not recognised. Words are known in English, German, French and Spanish only.
- **Desktop windows that change by themselves.** An element can move between the last check and the click.
- **Point clicks.** A click on a point of a picture cannot be checked against an element.
- **Hiding secrets is best effort.** Known secrets and password fields are masked in text and covered in pictures. A secret shown in an unexpected form can reach the model.
- **Other people with your account or with administrator rights** on the computer. Files are readable by your user only; that is all.
- **Other computers.** ICARUS uses your SSH settings and trusts them. The other computer is as trusted as whoever runs it.
- **The model service.** What the agent reads goes to the company that runs your model, on your agreement with them.
