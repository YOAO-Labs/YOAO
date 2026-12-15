---
name: yoao-doc-media
description: Verify requested UI flows and capture screenshots or recordings on demand. Replace individual documentation or demo media only when requested.
---

# On-demand UI checks and published media

- When `agent-browser` is available, load the [project skill](../agent-browser/SKILL.md) and run `agent-browser skills get core` for the installed CLI. Respect the user's explicit browser or session choice. Identify the exact page, role, starting state, requested interaction, and result. Use a fresh named session on an authorized isolated environment with disposable test data and media that can be shared as intended.
- Operate the actual UI. Verify the visible result, relevant requests, and persistence when applicable. Do not inject state, substitute responses, or claim real inference when it did not run.
- Capture a temporary screenshot or recording only if needed; independently check the file, playback, and privacy. Report blockers and what was actually observed. Publish only the requested media and associated references after review, keeping existing paths and accessibility support.
- Do not maintain repository capture scenarios, scripts, image baselines, or scheduled/CI captures. Ordinary functional and rendering tests and their failure diagnostics remain separate.

Resolve the destination from the embedding page. The repository README uses `docs/assets/readme/`. Public guide pages and their media live in the separate `YOAO-Labs/YOAO-Docs` repository.

See [capture and playback checks](references/capture.md) and the [maintainer guide](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/update-screenshots).
