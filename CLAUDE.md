# Repository instructions

`AGENTS.md` is a symlink to this file. Maintain one shared instruction source. Write agent instructions, skills, supporting references, and agent handoff documents in English. Replies and product documentation follow the user's language and existing conventions.

## Complete the task

- Carry the requested outcome through implementation, relevant documentation, and verification. When requested, include browser validation, commits, pushes, or release work; do not stop at the first implementation. A review or diagnosis alone does not request a fix.
- Keep changes within the requested task or epic and, for staged plans, the active milestone's acceptance criteria. Fix regressions introduced by this work and concrete prerequisites required for acceptance; do not treat the rest of the backlog as authorized work.
- Discovered bugs, nearby cleanup, and unrelated check failures do not authorize scope expansion. Report them briefly and continue the requested work; do not repair them merely to make a broad suite green. If a blocker requires a material scope change, explain the dependency and obtain approval while continuing independent work.
- Resolve routine choices from context. Ask only when missing information materially changes correctness, scope, or authorization; complete independent authorized work meanwhile. Carry prior authorization and corrections forward, including across side questions.
- User instructions take precedence over repository and skill guidance, subject to system and developer instructions. If a skill blocks authorized work, identify the exact file and instruction and explain the actual conflict.
- Read the affected implementation and relevant callers. Use the routing below when useful; do not read every document or load every skill for each edit.
- Reuse existing owners, helpers, patterns, and dependencies. Prefer the simplest design that satisfies the requested capability; explain consequential architectural extensions and preserve unrelated work.
- Delegate independent, bounded work when it saves time or improves quality. Read-only agents may share this checkout; modifying agents need isolated worktrees based on the current local `HEAD`. Before delegation that writes code, read [parallel work](.agents/references/parallel-work.md).

## Implementation discipline

- Validate untrusted input at the boundary that owns it, then rely on the validated internal contract. Do not repeat checks already guaranteed by schemas, constructors, or internal types.
- Tie retries, fallbacks, compatibility paths, and concurrency safeguards to concrete failure modes or requirements within scope, not hypothetical robustness. Preserve meaningful failures; do not mask broken contracts with default values or silent catches.
- Keep straightforward logic local. Extract helpers when they are reused, name a meaningful concept, or isolate a genuinely complex boundary; do not preemptively generalize for imagined callers.

## Verification

- For staged plans, organize implementation and verification around a coherent, independently verifiable acceptance slice, not each helper, file, or checklist item. A passing subtask check does not complete the requested milestone.
- During implementation, use focused checks to resolve concrete uncertainty, reproduce a bug, or localize a failure; follow explicit test-first requirements. Otherwise, batch verification at the acceptance boundary instead of automatically adding tests or running broad suites after every small edit.
- At the acceptance boundary, exercise the integrated behavior and run required checks before reporting completion. Scale verification to the change: instruction-only or documentation-only edits need relevant content, link, and formatting checks, not application suites.
- Test stable behavior, boundaries and plausible failures with independent expectations, not wiring or incidental wording. Reuse existing coverage; before deleting a redundant case, run its same-risk replacement. Turn recurring review corrections into an owning API change or an [executable check](https://yoao-labs.github.io/YOAO-Docs/dev/testing#从审查意见到可执行规则).
- Repeat completed checks only when subsequent changes can affect their results or a relevant failure or unresolved concern requires investigation. Do not repeat completed acceptance work simply because a task resumes.
- Retain failure evidence (reports, JUnit, receipts, logs), not failed live environments. Keep one only while its unknown cause is being actively inspected there; otherwise retire task-owned containers, databases, buckets, processes and worktrees promptly. See the runtime skill's [environment retention](.agents/skills/yoao-runtime/references/environment-retention.md).
- Review the final diff and run `git diff --check`. Report the result, relevant evidence, and precise remaining limitations concisely, including unrelated failures left out of scope. Distinguish local checks from live browser results and remote CI.

## Project boundaries

- `apps/web` is a React/Vite SPA. The public documentation site lives in the separate repository `YOAO-Labs/YOAO-Docs` (`https://yoao-labs.github.io/YOAO-Docs/`).
- For browser automation and live UI validation, when `command -v agent-browser` succeeds, load and prefer the project [agent-browser skill](.agents/skills/agent-browser/SKILL.md). Use `agent-browser skills get core` for guidance matching the installed CLI version; explicit user choices of browser or session take precedence.
- In `apps/web`, use semantic Tailwind classes backed by `apps/web/src/styles/shadcn.css` and `@theme inline`. CSS modules read `--sc-*`, never legacy `--color-*`. Do not add bare/arbitrary colors to `className`; canvas/data colors and shadow/overlay rgba are narrow exceptions.
- Use semantic status utilities such as `text-status-danger bg-status-danger-soft`, not paired hue classes. App dark mode uses `data-theme` and Tailwind `dark:`; do not introduce `.dark` there. See [design system](https://yoao-labs.github.io/YOAO-Docs/dev/reference/design-system).
- After app styling changes, run `pnpm --filter web lint:css-tokens` (also included in web lint). Prefer existing compact text sizes, semantic overlay layers, Lucide icons, and local UI adapters.
- Worktree `.env` and Node dependencies may be symlinks to the primary checkout. Check their targets before changing configuration or installing dependencies. Python environments and generated API types belong to the current checkout. See [runtime skill](.agents/skills/yoao-runtime/SKILL.md).
- Celery does not hot-reload mounted Python code. Worker changes require refreshing affected running workers in the intended development stack and checking the new task/signature inside them. Dependencies or baked source require rebuilding; migrations require applying. Determine actual mounts and services first.
- Tests that seed or migrate databases must target a verified disposable test database. Follow the relevant test configuration; never assume the everyday development database is disposable.

## UI conventions

- Outside the workbench, use at most three text sizes per page or overlay: `text-xs` (`12px/18px`) for metadata, hints, and table headers; `text-sm` (`14px/22px`) for body text, controls, and section headings; and `text-heading` (`24px/32px` on pages, `20px/28px` in dialogs and drawers) for primary titles and prominent figures. CSS modules use the matching `--sc-*` tokens. The workbench keeps `13px/18px` body text and may use smaller tokens for canvas controls, not prose.
- Use the two-layer spacing scale in `apps/web/src/styles/shadcn.css`. Single-row controls bind height, horizontal padding (with a `2px` optical reduction on icon sides), and gap to `--sc-ctrl-*` (`xs: 24px`, `sm: 30px`, `md: 32px`, `lg: 36px`; tightened under `[data-density="workbench"]`) with `leading-none` instead of stacking `py-1.5` or `py-2` onto body line height; align sibling toolbar controls (`SegmentedControl`, search, `FilterTrigger`, icon toggles) to the same `--sc-ctrl-h-sm` (`30px`) tier and `14px` icons. Multi-element containers bind padding to containment tier via `--sc-pad-*` (`shell: 2px`, `box: 12px/10px`, `panel: 16px`, `page: 20px/16px`, `empty: 16px/24px`) rather than font-size percentages. `pnpm --filter web lint:css-tokens` enforces both rules across `apps/web/src` (TSX and CSS modules).
- Use the Geist sans and mono stacks with the self-hosted `@fontsource-variable/noto-sans-sc` slices (metric-calibrated to `Geist Variable` via `apps/web/vite-plugins/cjk-font-metrics.ts`) and per-weight calibrated `"Geist CJK Fallback"` local fallback in `apps/web/src/styles/shadcn.css`. Restrict weights to `400 / 500 / 600` (`font-normal` / `font-medium` / `font-semibold`). Use spacing, semantic headings, and text color alongside weight to distinguish roles. Use `font-sans tabular-nums` for statistics and Chinese-adjacent values, reserve `font-mono` strictly for pure ASCII (coordinates, code, IDs, shortcuts, logs), never use the undefined bare `mono` class, and keep single-line badges/pills/keycaps on `leading-none` (or explicit height). `pnpm --filter web lint:css-tokens` enforces these rules.
- Put select labels above the control and explanatory hints below it. Hints use `text-xs text-muted-foreground` with comfortable line height and `aria-describedby`; never use pure white or primary foreground for hints. Keep option labels concise. Do not embed explanations, defaults or instruction text inside selected values or option labels; empty native selects can use a blank disabled hidden option.
- Management lists should use the available content width. Prefer the existing centered `Modal` for item details and creation forms instead of a permanently reserved, mostly empty detail column. Preserve deep links, pagination, return navigation, Escape dismissal and focus restoration. Keep long detail content scrollable inside the dialog.
- Organize complex workflows around the current item, primary action and actionable results. Put infrequent configuration, history and detailed accounting behind clearly named disclosures; keep active work, errors and required confirmations visible. Auto-open initial setup when no item exists and relevant history when directly linked.
- For UI verification, screenshots or recordings, open a fresh named `agent-browser` session on an authorized isolated environment with the requested role, state and safe data. Operate real controls; verify visible results, relevant requests and persistence as applicable. Never inject state to simulate success. Inspect any temporary evidence for truthful content and privacy before sharing; only update published assets when explicitly requested. Do not add capture scenarios, scripts, baselines, or CI capture. See [on-demand UI checks and capture](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/update-screenshots).

## UI Layout & Surface Rules

- Use the default `Page` flow layout for dashboards, detail views, settings, and ordinary lists. Let the app shell own vertical scrolling. Keep horizontal overflow local to wide tables.
- Reserve `Page layout="fill"` for workspaces that need a bounded pane, such as virtualized tables and split views. Keep the scroll container full width. Apply any centered width limit to its content, not around the scroll container.
- Use flat sections, whitespace, and dividers in lists, detail views, and the workbench. Use single-layer cards with a subtle border and contrasting background only for distinct dashboard modules or independent entities in a grid. Do not use cards as generic layout wrappers or nest styled cards.
- Compose layouts with CSS Grid and Flexbox before adding visual containers. Use semantic sections, whitespace, alignment, typography, and subtle dividers to establish hierarchy.
- Use tables, lists, and compact rows for data-dense interfaces.
- Avoid stacking borders, shadows, backgrounds, rounded corners, and padding across container levels. Preserve existing design tokens and component conventions.
- **Design gate.** Before completing any frontend task, inspect the rendered UI. Remove nested card styling and any other container styling whose border, background, shadow, and corner radius can be removed without reducing usability. Do not mark the task complete while either remains.

## State Management

- Model non-trivial lifecycles explicitly.
- Make illegal states unrepresentable.
- Centralize state transition rules.
- Maintain a single authoritative source of truth.
- Derive redundant state instead of storing it.
- Test invalid transitions and asynchronous races.
- Avoid unnecessary state machine abstractions.

## Documentation and releases

Before committing, update documentation affected by the change (in this repository or in `YOAO-Labs/YOAO-Docs` as applicable):

| Change                      | Documentation                                                                                                   |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- |
| API                         | `YOAO-Labs/YOAO-Docs` (`api/`), `README.md`; regenerate `apps/api/openapi.snapshot.json` and affected artifacts |
| Feature or user-visible fix | Relevant `YOAO-Labs/YOAO-Docs` (`user-guide/`) pages and top `CHANGELOG.md` Unreleased section                  |
| Architecture                | `YOAO-Labs/YOAO-Docs` (`dev/concepts/`); ADR in `docs/adr/` when warranted                                      |
| Environment variable        | `.env.example` (`YOAO-Docs` syncs `dev/reference/env-vars.md` automatically on push)                            |
| Removed or renamed symbol   | Search Markdown references and update affected links                                                            |

Keep rendered documentation about the current system, without dotted version provenance such as `vX.Y.Z`. Record provenance in Git history, `CHANGELOG.md`, or ADRs — not in source comments or frontmatter. Exceptions: `CHANGELOG.md`, `docs/adr/**`, and `*.generated.md`; runtime requirements, routes, and protocol versions remain valid.

`CHANGELOG.md` follows Keep a Changelog: `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`, omitting empty groups. Explain user impact. Pure refactors, tests, and formatting may omit an entry. Release headings use `## [x.y.z] - YYYY-MM-DD`, newest first.

Only bump versions for a requested release; use [yoao-release](.agents/skills/yoao-release/SKILL.md) for the synchronized version and OpenAPI workflow. `node scripts/checks/check-doc-version-prefix.mjs --staged` is advisory. New plan filenames use `<unix-seconds>_<topic>.md`: a 10-digit Unix timestamp at creation, an underscore, and a lowercase kebab-case topic, with no version number. Keep existing filenames and links; see [plan conventions](docs/plans/README.md) for promotion, archival, and keeping active plans readable (status rewritten in place, run evidence in the plan's ledger). Maintainers determine release milestones and version assignments; agents must not infer them from plans or assign them independently.

CI workflow files use `<domain>-<action>.yml`. Use `ci.yml` for the aggregate workflow. Limit workflow names to 20 characters and job names to 24 characters of static text. Use sentence case and preserve the casing of proper nouns and acronyms. Give each job a short explicit label such as `Plan`. GitHub displays `<workflow> / <job>`, so omit the workflow name and redundant domain prefixes from labels. Each matrix job uses one short ID expression of the form `${{ matrix.<key> }}`, as in `E2E ${{ matrix.suite }}`. Job labels and matrix templates must be unique across the repository. Run `ci.yml` jobs inline to keep check names at two levels. Inline local reusable workflows with one calling workflow. Use block-style YAML with two-space job keys, four-space job properties, and a block mapping for `strategy`. Run `node scripts/checks/check-workflow-names.mjs --strict` to check naming locally. CI and pre-commit run the same check.

## Task routing

Use only the relevant entry. Paths in skills are repository-relative unless linked otherwise.

| Task                                                                    | Entry                                                                                                                                                      |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worktree setup, runtime refresh, stuck Celery tasks                     | [yoao-runtime](.agents/skills/yoao-runtime/SKILL.md)                                                                                                       |
| App release/version synchronization                                     | [yoao-release](.agents/skills/yoao-release/SKILL.md)                                                                                                       |
| SDK upgrades, cross-repo previews, publishing and downstream lock PRs   | [yoao-sdk-rollout](.agents/skills/yoao-sdk-rollout/SKILL.md)                                                                                               |
| On-demand UI verification, screenshots or recordings                    | [yoao-doc-media](.agents/skills/yoao-doc-media/SKILL.md)                                                                                                   |
| Workbench layout, preferences, task switching, playback or write guards | [yoao-workbench-state](.agents/skills/yoao-workbench-state/SKILL.md)                                                                                       |
| Point-cloud/WebGPU or precise-video qualification                       | [yoao-renderer-validation](.agents/skills/yoao-renderer-validation/SKILL.md)                                                                               |
| Python SDK/CLI/TUI capability or API-contract changes                   | [yoao-sdk-contracts](.agents/skills/yoao-sdk-contracts/SKILL.md)                                                                                           |
| Preannotation pipeline contracts and worker/backend routing             | [yoao-prediction-pipeline](.agents/skills/yoao-prediction-pipeline/SKILL.md)                                                                               |
| Local shadcn component composition or registry update                   | [shadcn](.agents/skills/shadcn/SKILL.md). Preview registry changes; preserve local components, semantic tokens and Sonner notifications.                   |
| Shared interaction behavior, keyboard handling, and overlays            | [ui-sdk](.agents/skills/ui-sdk/SKILL.md). Use installed SDK component entries from local adapters; use native HTML when it provides the complete behavior. |

`README.md` covers setup; `DEV.md` stays a short local command quick-reference enforced by `scripts/checks/check-dev-guide.mjs` (place long guides in `YOAO-Labs/YOAO-Docs`, owning app/directory `README.md`, or `docs/ci/`). Full user, developer, API, and ops guides live in `YOAO-Labs/YOAO-Docs` ([online docs](https://yoao-labs.github.io/YOAO-Docs/)). Use `docs/adr/README.md`, `docs/plans/README.md`, and `docs/research/README.md` to locate decisions, plans, and research in this repository.

For a reported UI defect, inspect the affected flow's recent API calls and console errors. `BugReportDrawer` stores evidence in PostgreSQL `bug_reports`; [runtime diagnostics](.agents/skills/yoao-runtime/references/diagnostics.md) gives a read-only fallback when an API token is unavailable.

For instruction maintenance only, see the [source and history audit](.agents/references/2026-09-06-instruction-audit.md).
