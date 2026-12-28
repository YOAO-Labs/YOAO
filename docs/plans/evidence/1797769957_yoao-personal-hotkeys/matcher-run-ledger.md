# Keyboard matching evaluation ledger

[Plan](../../1797769957_yoao-personal-hotkeys.md)

## Run 1 — 2026-12-20 UTC

### Source revisions

All five working trees matched the default branch tips returned by GitHub at verification time. Four existing checkouts advanced by fast-forward. TrackEval was newly cloned. No package versions in the product or remote branches were changed.

| Repository   | Default branch | Previous working HEAD | Verified HEAD                              |
| ------------ | -------------- | --------------------- | ------------------------------------------ |
| YOAO         | dev            | `56a29bf0c`           | `b700b17867fd35e705f5b105c19053c47a725382` |
| YOAO-Docs    | main           | `bf5e8b3`             | `dd94f7287399d808b1271a971ff4537330b84617` |
| Plugin-SDK   | main           | `ec3c547`             | `73cd02af85e990dff64175949b13db699ab0ea2c` |
| YOAO-Plugins | main           | `62a2778`             | `5ae3aa80fbf4103cbd67ae2f0cfc8cfb903b40e1` |
| TrackEval    | master         | New checkout          | `12c8791b303e0a0b50f753af204249e622d0281a` |

### Checks and limits

- Node 24.22.3 ran the repository's exported `eventMatchesBinding` and `@tanstack/hotkeys@1.0.1`'s `matchesKeyboardEvent` in an isolated directory. Samples used each binding's own base key, US shifted glyphs, three platform arguments and every combination of four modifier flags. A platform argument does not emulate OS input delivery.
- 35 editable commands supplied 43 default bindings. Each was compared 48 times. Of 2,064 comparisons, 18 changed from true to false with native `Mod` resolution. `common.task.next`, `common.task.prev` and `video.track.bookmark` each accounted for six. Explicit alternatives Control, Meta and Control+Meta removed all 18 differences in this matrix.
- Supplemental cases with no modifiers gave false in YOAO and true in TanStack for Russian `и` on `KeyB` against B and `&` on `Digit1` against 1. This matters when considering fallback to physical positions. Keeping only the modifier fix is insufficient for layout parity.
- The 59 fixed entries are conflict definitions. They were counted separately and are excluded from this comparison. The test does not execute `dispatchKey`, application effects, UI SDK overlays, user overrides, native menus or actual IMEs. For instance, the existing dispatcher checks composition before matching.
- The independent TypeScript sample below passed with TypeScript 5.6.3, React and React DOM 19.2.9, React types 19.2.18, and both TanStack packages at 1.0.1. This checks a narrow consumer type surface with the application's `skipLibCheck` setting. No product build or desktop runtime was exercised.
- The YOAO-Docs generator ran with TypeScript 5.9.3 and `--check`. Its 136 entries matched the source. This check is independent of runtime matching.

### Reproduction

Use an isolated directory beside the YOAO and YOAO-Docs checkouts, with Node 24.22.3. Save the two source blocks as `compare.mjs` and `probe.ts` in that directory. The import assumes the baseline above. Inspect any new differences before updating expectations for later revisions.

```sh
npm install --prefix . --ignore-scripts --no-audit --no-fund @tanstack/hotkeys@1.0.1 @tanstack/react-hotkeys@1.0.1 react@19.2.9 react-dom@19.2.9 @types/react@19.2.18 ts56@npm:typescript@5.6.3 typescript@5.9.3
node compare.mjs
node node_modules/ts56/bin/tsc --noEmit --strict --skipLibCheck --module ESNext --moduleResolution bundler --target ES2020 --lib ES2020,DOM,DOM.Iterable probe.ts
NODE_PATH="$PWD/node_modules" YOAO_REPO_PATH="$PWD/../YOAO" node ../YOAO-Docs/scripts/generate-hotkeys.mjs --check
```

```js
import assert from "node:assert/strict";
import { matchesKeyboardEvent } from "@tanstack/hotkeys";
import {
  eventMatchesBinding,
  EDITABLE_SHORTCUT_COMMANDS as commands,
  FIXED_SHORTCUTS,
} from "../YOAO/apps/web/src/pages/Workbench/state/hotkeyBindings.ts";

const codes = {
  arrowright: "ArrowRight",
  arrowleft: "ArrowLeft",
  "/": "Slash",
  ".": "Period",
  ",": "Comma",
};
const shifted = { 1: "!", 2: "@", 3: "#", 4: "$", ",": "<", ".": ">", "/": "?" };
function sample(key, code, flags) {
  return {
    type: "keydown",
    key,
    code,
    ctrlKey: !!(flags & 1),
    metaKey: !!(flags & 2),
    shiftKey: !!(flags & 4),
    altKey: !!(flags & 8),
    keyCode: 0,
    isComposing: false,
    repeat: false,
    getModifierState: () => false,
  };
}

let total = 0;
let adapted = 0;
const changes = {};
for (const { id, bindings } of commands) {
  for (const b of bindings) {
    const arrow = b.key.startsWith("arrow");
    const name = arrow ? codes[b.key] : b.key.toUpperCase();
    const code = codes[b.key] ?? (/\d/.test(b.key) ? "Digit" : "Key") + name;
    const chord = [...b.modifiers.map((m) => m[0].toUpperCase() + m.slice(1)), name].join("+");
    for (const platform of ["mac", "windows", "linux"]) {
      for (let flags = 0; flags < 16; flags++) {
        const key = arrow ? name : flags & 4 ? (shifted[b.key] ?? name) : b.key;
        const event = sample(key, code, flags);
        const old = eventMatchesBinding(event, b);
        const direct = matchesKeyboardEvent(event, chord, platform);
        const compatible = chord.includes("Mod+")
          ? ["Control", "Meta", "Control+Meta"].some((mod) =>
              matchesKeyboardEvent(event, chord.replace("Mod", mod), platform),
            )
          : direct;
        if (old !== direct) {
          assert.equal(old, true);
          changes[id] = (changes[id] ?? 0) + 1;
        }
        if (old !== compatible) adapted++;
        total++;
      }
    }
  }
}
assert.deepEqual([commands.length, FIXED_SHORTCUTS.length, total, adapted], [35, 59, 2064, 0]);
assert.deepEqual(changes, {
  "common.task.next": 6,
  "common.task.prev": 6,
  "video.track.bookmark": 6,
});
for (const [key, code, chord] of [
  ["и", "KeyB", "B"],
  ["&", "Digit1", "1"],
]) {
  const event = sample(key, code, 0);
  assert.equal(eventMatchesBinding(event, { key: chord.toLowerCase(), modifiers: [] }), false);
  assert.equal(matchesKeyboardEvent(event, chord, "windows"), true);
}
console.log({ total, changes, adapted });
```

```ts
import { matchesKeyboardEvent } from "@tanstack/hotkeys";
import { useHotkey } from "@tanstack/react-hotkeys";
export const match = (e: KeyboardEvent) => matchesKeyboardEvent(e, "Mod+K", "mac");
export function useProbe(action: () => void) {
  useHotkey("Mod+K", action, { ignoreInputs: true, preventDefault: false, stopPropagation: false });
}
```

## Run 2 — 2026-12-20 UTC · K0–K3 Web

YOAO working tree on `b700b1786`, pnpm 10.28.1, React 19.2.9, Vite 6.4.2. Restored the parent lockfile before measuring the baseline. Only the Web package adds `@tanstack/hotkeys` 1.0.1. There is no second shortcut registry, listener manager or preferences migration.

### Event ownership and outcomes

| Surface and focus                                                    | Input and phase                                              | Owner and expected action                                                                                                       | Default handling and annotation writes                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Management page outside editors or menus                             | Ctrl or Meta + K on keydown, extra Shift or Alt accepted     | TopBar opens search once. Esc returns focus to the opener.                                                                      | Prevent on accepted open, zero writes                                               |
| Management page with a sidebar                                       | Ctrl or Meta + B on keydown, no Shift or Alt                 | TopBar invokes the available toggle once                                                                                        | Prevent on toggle, zero writes                                                      |
| Compact layout or missing route panel                                | Ctrl or Meta + B                                             | No toggle                                                                                                                       | Leave to browser, zero writes                                                       |
| Editor, menu, dialog, composition, repeated or consumed event        | Either shell shortcut                                        | No new shell action                                                                                                             | No additional consumption or writes                                                 |
| Authorized health page navigation, focus outside editors and dialogs | Ctrl + Shift + P, first keydown only, no Alt or Meta         | AppShell retains its permission check and performance route. Source inspection only.                                            | Prevent if accepted, zero writes                                                    |
| Image canvas, editable selection tool binding                        | V or Alt+4 on keydown                                        | Existing dispatcher selects the tool subject to draft, conflict and override rules                                              | Existing action controls consumption, zero writes                                   |
| Video or image scene canvas                                          | Space down then up                                           | Workbench handles pan. A complete tap toggles playback once. Drag, blur and late release produce zero toggles.                  | Consume accepted down, zero writes                                                  |
| 3D canvas and playback dock                                          | Space or movement keys                                       | Dock handles first Space down. Navigation stops its animation loop on focus loss and requires a fresh press.                    | Dock consumes Space, zero writes                                                    |
| Writable image canvas with selected boxes                            | Arrow down and repeats, final release, blur or guarded leave | Preview locally and serialize one update per changed box per batch. Recheck owner, task, selection, lock and original geometry. | Consume the nudge, append one undo batch for confirmed or durably queued moves only |

The parent shell had two independent window handlers. Repeat and editing exclusions were inconsistent. The new handler excludes repeats, editing targets, focused dialogs and menus. Search retains its extra modifier policy. Both buttons expose Control and Meta through `aria-keyshortcuts`. The old image nudge path pushed undo history before asynchronous writes settled. The new path preserves failed previews, retries on guarded leave and requests explicit confirmation before discard. A second key gesture during a write is based on the confirmed geometry. A task or session change invalidates late success and failure callbacks.

### Measurements and tests

- K0 focused parent suite passed 223 tests. The final seven-file command in the plan passed 258 tests. The two commands have different coverage. ESLint reported zero errors and four existing hook dependency warnings in the locked-orbit effect of `useThreeDNavigation.ts`.
- The StrictMode jsdom probe counted net window keydown registrations on mount, after ten search open/close cycles and after unmount. Parent counts were 2 / 2 / 0, pilot counts 1 / 1 / 0. A temporary harness reused the shell test doubles, including a simplified tooltip. It dispatched the same unmatched Ctrl+X 1,000 times per batch, discarded ten warm-up batches and took the 95th sorted sample of 100. Observed batch times were 9.59 ms and 5.89 ms. This is a noisy synthetic sample. It does not establish user-perceived latency or sustained load on a real keyboard.
- Exact logical key expectations cover 43 default bindings × 16 modifier masks. `hotkeyBindings.test.ts` also compares real candidate matching against dispatch for Russian `м` on KeyV and Alt + apostrophe on Digit4. Both would incorrectly select with the candidate. K2 stops here. No candidate runs in production workbench dispatch. Revisit only after a library change or an explicit layout policy decision.
- Chromium component smoke used a temporary local Vite entry with the actual navigation shell, command palette, shortcut sheet and workbench hook. Verified Ctrl+B twice, Ctrl+K, text-input isolation, Esc focus restoration, filtering the sheet by 播放, one Space tap and transfer of focus to another frame while holding Space. Late release did not play again. Headless tab switching alone did not cause a reliable blur. The independent component page had no notifications backend or persisted account. These checks do not qualify authenticated editing, actual OS window switching, IME, native menus or suspension.
- YOAO-Docs generation check matched 136 entries. Frontmatter and snippet checks passed.

### Production build

The parent and final production builds passed the project's size budgets. Vite reports decimal kB for individual files. The rows are representative chunks and do not measure the total download for a route.

| JS chunk                             | Parent raw / gzip | K0–K3 raw / gzip |
| ------------------------------------ | ----------------- | ---------------- |
| Main index                           | 687.49 / 228.32   | 687.49 / 228.33  |
| AppShell                             | 60.66 / 17.90     | 68.27 / 21.19    |
| ImageWorkbench                       | 25.61 / 9.46      | 25.61 / 9.47     |
| VideoWorkbench                       | 5.04 / 2.00       | 5.04 / 2.01      |
| VideoKeyframesPropagateDialogContent | 955.03 / 296.66   | 957.31 / 297.53  |

The shell adds 3.29 kB gzip. Keep the pilot scoped to the two shell actions. If the cost becomes unacceptable, revert the shell matcher and package changes together with the candidate-only comparison. The focus and save fixes are independent.

### Full-stack limitation and cleanup receipt

The Chromium scenario in `apps/web/e2e/tests/workbench-shortcuts.spec.ts` remains open. The worktree supervisor could not prove process settlement because this kernel lacks the expected procfs child listing. A separate isolated test run reached the native fixture setup. The host could not bind the Docker bridge gateway in `fixture_native_runtime.py` during seed setup (errno 99). No authenticated page assertion ran. A local test-only mapping of the owned object store to its published loopback port did not fix the gateway bind. No application or acceptance guard was changed. Rerun on a host with a reachable container bridge and the required process information. Check recording, cancel, conflict resolution, reload, task switching, dock transitions and persisted writes there.

The normal destroy commands retained both environments due to incomplete supervisor settlement. After verifying local owners and stopping the remaining host processes, the disposable instances were retired as a whole. Removed two fixture stores, two Redis instances, the dedicated Postgres and MinIO containers, their owned volumes and networks. Verified no containers or volumes remained and only the default Docker networks remained. Private ownership journals, failure evidence and the cleanup inventory were retained locally outside the active mode paths. No shared development database or service was used.

## Run 3 — 2026-12-20 UTC · K2a explicit layout mode

### Decision and compatibility

The user approved explicit opt-in to physical positions. The K2 finding against implicit layout fallback still applies. Management search and sidebar use an explicit logical or physical TanStack chord. Workbench commands use the existing dispatcher with one selected key interpretation. Fixed shortcuts retain their owners. The original 3D Alt+Backquote test caught a regression when the dead-key guard was placed ahead of fixed commands. Moving that filter to editable matching restored the existing 3D behavior.

The existing preferences endpoint accepts a sparse `workbench.shortcuts.matchMode` write. No operation was added. The default is `character`. `physical` maps supported main keyboard codes to US binding tokens with explicit modifiers. A missing or unsupported position cannot activate an editable binding by character fallback. Existing unmappable custom characters remain stored and are identified in the sheet. The shared Web and API code is usable by the planned personal host. Independent account stores do not synchronize over the network.

### Evidence

| Check                                                              | Result                                                                                                                                                                                                                  |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web, ten targeted Vitest files listed in the plan                  | 293 passed. Includes Russian KeyV, French Digit4, swapped letters, punctuation, missing code, IME, AltGr, disabled and remapped commands, session changes and simultaneous mode and binding responses.                  |
| Shortcut sheet with the real preference hook and a test API double | Selected physical mode, recorded Shift+KeyG from a Cyrillic event, confirmed the remap and switched back to character mode. Recorder locked the mode control.                                                           |
| `apps/api/tests/test_shortcut_preferences.py`                      | 8 passed. Portable policy covered sparse merge, defaults, invalid writes, resets and damaged or future entries.                                                                                                         |
| OpenAPI and SDK                                                    | Export and drift check passed, Web codegen succeeded. Regenerated SDK operation catalog had no diff. Python SDK OpenAPI contract tests passed 15 cases.                                                                 |
| Web build                                                          | TypeScript and Vite passed. Size budgets passed. Main entry gzip 228.33 kB, AppShell 21.39 kB, ImageWorkbench 9.46 kB, VideoWorkbench 2.01 kB.                                                                          |
| Static checks                                                      | Web CSS token check passed. No ESLint errors. The four existing 3D orbit effect warnings remain.                                                                                                                        |
| Playwright                                                         | Extended the existing Chromium case to check the exact PATCH body, confirmed response, reload and switch back. Test discovery passed. Authenticated execution remains open due to the fixture host limitation in Run 2. |

Physical layouts and IMEs were simulated in tests. Follow the D2a and D4a desktop checklist with an actual host, native menu and OS keyboard layout before declaring desktop support.

## Run 4 — 2026-12-20 UTC · isolated browser integration

### Reproducing the environment

The Linux kernel did not expose the per-thread `children` file. The worktree supervisor and finite raster consumer used the parent PID in procfs when that interface was absent. The thread scan, pidfd checks and exit accounting remained enabled. Three direct child enumeration tests, eight consumer tests and twelve launcher tests passed.

Rootless Docker exposed published loopback ports to the host, but the fixture bridge gateway was outside the host network namespace. A temporary local runner assigned the dedicated gateway, fixture address and hostname address inside an isolated network namespace. It forwarded only ports belonging to these disposable containers. The hostname address was necessary because the provider advertised it to Inference for health probes and routing cleanup. The test process had no external route. The runner was specific to the host and is not shipped with YOAO.

The run used the repository's Playwright supervisor, PostgreSQL 16, Redis, MinIO, Inference, API, native workers and Chromium 156. Each failed bootstrap that left an unproven ownership boundary was retired with its dedicated services after confirming process and resource identities. Private journals were kept outside Git. The browser command is recorded in the [plan](../../1797769957_yoao-personal-hotkeys.md).

### Browser checks

| Stage  | Scenario               | Observed result                                                                                                                                                                                                                |
| ------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| K0, K2 | Shortcut sheet         | Search, conflict, cancellation, rebind, tooltip, focus return and reset passed. The existing workbench dispatcher remains the only command owner.                                                                              |
| K1     | Management page        | One toggle per Ctrl+B. Two search cycles restored the opener. Ctrl+B in the search field left the sidebar unchanged.                                                                                                           |
| K2a    | Mode and account       | The PATCH carried only `workbench.shortcuts.matchMode`. Physical mode survived reload. Chromium received Cyrillic `м` at `KeyV` via CDP. It selected the tool in physical mode and left the box tool active in character mode. |
| K3     | Image nudge            | Two right-arrow keydowns and a real tab switch produced one successful PATCH before the late keyup. One undo restored the original server geometry with one additional PATCH.                                                  |
| K3     | Layout                 | Floating, docking and switching layouts kept the canvas and discussion draft. Reload restored the saved layout.                                                                                                                |
| K3     | Video                  | A Space drag left playback paused. Switching tabs before releasing Space caused no playback. Fresh presses played and paused the video.                                                                                        |
| K3     | Point cloud, two cases | Incomplete edits and a pending save prevented playback. Editing during playback paused first. Jumping, settings and simulated page visibility changes returned to an editable frame.                                           |

The first seven-case run passed six cases. The image test waited for a removed continuous creation control before exercising any shortcut. Its setup now creates the annotation with the fixture API and selects it in the UI. The test still checks the server geometry, write count and undo. The suite covers the shortcut changes only. OS keyboard drivers, live IME composition and native desktop lifecycle remain outside this browser run.

The complete repeat passed **7/7 in 9.5 minutes** using one worker, with no skipped cases or retries. The isolated launcher exited with status 0 and cleared the active run and Inference owner records. The final doctor check reported healthy. Normal destroy succeeded. After shutting down the dedicated database and object store, Docker had no containers or volumes and only its default networks.

### CI follow-up on cb6078899

The notification integration test omitted the TopBar preference read. Its focused run failed on an unhandled GET to `/auth/me/preferences`. Providing the existing default workbench preferences in that test restored all 22 notification and navigation tests. Ruff formatted three Python tests.

The changed-spec CI run also selected the entire continuous creation suite. Its pre-existing first case still waits for `continuous-creation-controls`, which no longer exists. The image nudge case now lives alongside the other shortcut tests, creates its own box on one task and checks the persisted geometry by ID. The independent continuous creation suite is unchanged from the base branch. Its stale selector remains a separate issue.

The source comment review removed 12 standalone explanatory lines from the initial PR. Paths below are relative to the repository at `cb6078899`. No executable statements, directives or licenses were removed in that review.

- [ADR 0181](../../../adr/archive/0181-workbench-interaction-and-rendering-contracts.md), 0181-K2a. Single-mode interpretation, browser reservations and matcher ownership came from `apps/web/src/components/shell/TopBar.tsx:89` and `apps/web/src/pages/Workbench/state/{hotkeyBindings.test.ts:473,hotkeyBindings.ts:1175,shortcutMode.ts:7–8}`.
- ADR 0181, 0181-K3. Serial writes and acknowledgement ordering came from `apps/web/src/pages/Workbench/state/useBboxNudges.ts:102–103,120`.
- The test steps above already describe `apps/web/e2e/helpers/window-focus.ts:3` and `apps/web/e2e/tests/workbench-shortcuts.spec.ts:114`. The process scan and tests cover the disappearing process and command name parsing in `scripts/linux_pidfd.py:80,82`. These lines repeated the implementation.

### Review follow-up on 544272dc2

- The notification shard and lint passed. The headless browser measured the shortcut panel mid-transition after a fixed 300 ms delay. The assertion now polls for the original 1120 px width within 2 px.
- Heartbeat returns the database expiry. The active session applies it and ignores late responses after changing tasks. The server test checks the missing-lock response and compares renewal with the stored timestamp. A fake clock exercises five renewals and moves beyond the original expiry.
- The same annotation history guard protects keyboard and toolbar undo and redo while a nudge waits for acknowledgement. A deferred write test covers an earlier history entry, including callbacks captured before the nudge.
- Local verification passed 312 Web tests, 22 isolated API tests and 35 SDK tests. The OpenAPI export, operation catalog, Web types and document checks passed.

### K4 personal edition guard, K2 aria-keyshortcuts alignment, and K5 Electron bridge wiring (2026-12-28)

- **K2 display & accessibility**: Added `formatAriaKeyShortcuts` in `apps/web/src/pages/Workbench/state/hotkeyBindings.ts`, populated `toolHotkeyHints` with `aria` in `useWorkbenchWorkspaceUi.ts` (omitting disabled, conflicting, or physical-mode entries), and wired `aria-keyshortcuts` on enabled buttons in `ToolDock.tsx`.
- **K4 personal workbench separation**: Added `isPersonal` to `DispatchCtx` (`hotkeys.ts`), `UseWorkbenchHotkeysArgs` (`useWorkbenchHotkeys.ts`), `HotkeyCheatSheet.tsx`, and `useReviewMode.tsx`. In personal edition, pressing `E` in image mode no longer emits `submit` (button-only completion), while Mask eraser `E` and video `E` remain unchanged; `HotkeyCheatSheet` hides `task.submit` and renames the `"ai"` tab to `"AI 辅助"` while keeping `fixed.image.submit` reserved in `FIXED_SHORTCUTS` so `E` is not silently released to high-risk actions. `HOTKEYS` array literal structure is unchanged.
- **K5 Electron renderer bridge**: Added `apps/web/src/api/desktopBridge.ts` and `DesktopBridgeHost.tsx` / `DesktopDiagnosticsModal.tsx` mounted in `App.tsx`, connected `listenForWorkbenchFocusLoss` to `__YOAO_DESKTOP__.onFocusState` (`blur` / `hide` / `dialog_open` / `suspend`), connected `useUnsavedWarning`, `useUnsavedSettingsGuard`, and Workbench save/mask guards to `registerUnsavedGuard`, and wired `FilesystemLocationsPanel.tsx` + `StorageLocationsConsole.tsx` (`?desktopGrant=` auto-open) and `AccountMenu.tsx` to opaque folder grants and redacted diagnostics.
- **Checks**:
  - `pnpm --filter web typecheck` and `pnpm --filter web lint` (ESLint + `check-tw-tokens` + `check-filter-ownership` + `check-page-shell` + `check-async-state-antipatterns` + `check-no-legacy-pagination`) passed.
  - Targeted Vitest suite (13 files, 327 tests including new `DesktopBridgeHost.test.tsx`, `hotkeyBindings.test.ts`, `hotkeys.test.ts`, `useWorkbenchHotkeys.test.ts`, `useWorkbenchShortcutPreferences.test.tsx`) passed (`327/327`).
  - `pnpm --filter web build`, `pnpm --filter web size` (all 6 bundle budgets OK), `pnpm --filter @yoao/desktop typecheck`, `pnpm --filter @yoao/desktop test` (`43/43`), and `pnpm --filter @yoao/desktop build` passed.
  - Live Electron 35 + `agent-browser` check (`xvfb-run`, built `apps/web/dist` + real `apps/desktop` preload): verified single-use bootstrap token login, `?desktopGrant=` auto-opening the `登记目录` modal with `"授权本机文件夹…"` and personal-mode hiding of team access fields, clicking `账户菜单 -> 桌面诊断与信息` to render `DesktopDiagnosticsModal` with zero console/page errors and zero nested cards.
- **Remaining outside this slice**: Live host offline-restart/API-outage retry verification for K4, cross-OS native menu conflict table verification on macOS/Windows (K5), and packaged three-platform installer + real IME / physical suspend verification (K6).

### K4 isolated personal host end-to-end verification (2026-12-28)

- **Environment**: Disposable `postgres:16-alpine` (two isolated DBs: `yoao_k4_personal` & `yoao_k4_team`), `redis:7-alpine`, `rustfs/rustfs:1.1.0`, real `alembic upgrade head` (`0001 -> 0004`), real `bootstrap_personal_local.py`, real `uvicorn app.main:app` (`YOAO_EDITION=personal YOAO_RUNTIME=host`), real built `apps/web/dist` served on loopback, and headless Chromium via `agent-browser`. All containers and temp files retired on exit.
- **Verified results**:
  - One-time launch token exchange authenticated the single local `super_admin` (`user_id=6f419245-1d38-4834-a920-3f212448ede2`) with zero passwords.
  - Real personal Workbench `HotkeyCheatSheet` rendered `"AI 辅助"` with zero `"AI 与审核"` or `"提交质检"` rows; switching to `physical` mode and rebinding `image.tool.box` to `Shift+G` persisted in PostgreSQL.
  - Pressing `E` in normal image mode kept the task `in_progress` (did not complete).
  - After killing and restarting the personal FastAPI process and re-running `bootstrap_personal_local.py`: same `user_id` reused, `COUNT(users) = 1` (zero extra users), and both `matchMode="physical"` and `Shift+G` read back cleanly.
  - Saving a real `person` bbox annotation, completing the task (`reviewer_id=None`, `reviewed_at=None`, zero fake review records), reopening (`reopened_count=1`, `status="in_progress"`), re-completing, and exporting synchronous Pascal VOC ZIP (`HTTP 200`, `Annotations/k4-sample.xml` containing `<name>person</name>`) all passed.
  - Stopping the personal API mid-session and switching matchMode in the UI showed visible error alert (`模式未保存`) with `重试`; restarting the API and clicking `重试` persisted `matchMode="character"` while retaining `Shift+G`.
  - Booting a separate team-edition API (`YOAO_EDITION=team`) with a same-named project (`K4 Shared Name`) confirmed zero cross-edition leakage of shortcuts or task state.
- **Remaining**: Cross-OS native menu conflict table verification on macOS/Windows (K5) and packaged three-platform installer + real IME / physical suspend verification (K6).

### K5 & K6 Linux x86_64 packaged AppDir real-machine verification (2026-12-28)

- **CI artifact audit (Run `52257060017`)**: Downloaded all three platform artifacts and verified `sha256sum -c SHA256SUMS` cleanly:
  - Linux `yoao-desktop-0.26.2-linux-amd64.AppDir.tar.gz` (484 MB, SHA-256 `c5113af1163bc8acd3a1b3dec478eb7acf4fae667735ed941208ed559fed6f25`)
  - macOS `yoao-desktop-0.26.2-macos-arm64.dmg` (328 MB, SHA-256 `233c1dd5c8257093718fc175a39c1e0358d8e9cf361aeb0256c46c706dba7db7`)
  - Windows `yoao-desktop-0.26.2-windows-amd64-portable.zip` (513 MB, SHA-256 `40ee06499fa56f7cdd97f1dd22c57e8b884db5aba4215605196f37fc7eb7f097`) & `yoao-desktop-0.26.2-windows-amd64-setup.exe` (510 MB, SHA-256 `6780aafa01c193bf17aae6f28c1ee14eba6ae9780e6e2037639dc1ab6f98b2d4`)
  - Receipt compliance audit (CI ran with `strict_release=false`, so all three receipts honestly report `releaseEligible: false`): Linux (`ubuntu-24.04` runner) recorded `missing_libvips_dir`, `missing_uv_binary`, `missing_appimagetool`, `unsigned_gpg_key_missing`, and `postgres:host_leak` entries on `assembled-runtime-linux-amd64/infra/postgres/bin/../lib/lib*.so*` plus a non-fatal `GLIBC_2.39` weak-symbol warning when running `yoao-host` on Ubuntu 22.04 (`glibc 2.35`); macOS (`macos-15`) recorded `missing_postgres_prefix`, `missing_valkey_binary`, `missing_lgpl_ffmpeg_or_ffprobe`, `missing_libvips_dir`, `missing_uv_binary`, unsigned/unnotarized; Windows (`windows-2022`) recorded `missing_postgres_prefix`, `missing_libvips_dir`, `missing_uv_binary`, `windows_vcredist_dll_closure_unverified`, unsigned.
- **Environment**: `tyjt-Dell`, Ubuntu 22.04 x86_64 (`Linux 6.8.0-149-generic`), X11 (`Xorg :0` host / `xvfb-run` isolated display), `fcitx5` installed, unpacked CI `YOAO-Personal.AppDir/AppRun` (Electron 35) + bundled `resources/bin/yoao-host` + bundled `resources/web-dist`, backed by disposable `postgres:16-alpine` + `redis:7-alpine` + `rustfs/rustfs:1.1.0` + real personal FastAPI. All containers and temp dirs retired on exit.
- **Verified K5 (Linux X11 conflict matrix) & K6 (Linux packaged lifecycle)**:
  - **Packaged bridge & grants**: Bundled `yoao-host --state-dir ... grants grant` authorized a CJK-named originals folder (`k6-local-originals`); `window.__YOAO_DESKTOP__.getReleaseInfo()` returned `version="0.26.2", runtimeIncluded=true`, `prepareUninstall()` returned `preservesUserDataByDefault=true, authorizedOriginalsPreserved=true, authorizedRootCount=1`, `crossOriginIsolated=true`.
  - **K5 `Ctrl+A/C/V/Backspace` in text input**: Inside `HotkeyCheatSheet` search `<input>`, native Electron Edit menu selected, copied, deleted (`""`), and pasted (`"test-edit"`) cleanly without mutating canvas state.
  - **K5 `Ctrl+Z/C/V` on Workbench canvas**: With focus outside text inputs (`activeTag="BODY"`), real CDP `Control+z`, `Control+c`, `Control+v` all reached `window` keydown listeners (`observed=["z","c","v"]`) and were not swallowed by Electron's native Edit menu.
  - **K5 `Esc` / `Space` / focus loss & personal `E`**: `Escape` during IME composition (`compositionstart` + `keyCode=229` + `isComposing=true`) kept `HotkeyCheatSheet` open; holding `Space` followed by `blur` and late `keyup` left no stuck pan (`bodyCursor="auto"`); pressing `e` in normal image mode kept task `in_progress`; zero browser console/page errors.
  - **K6 non-US layout & IME on packaged app**: Switched to `physical` mode and rebound `image.tool.box` to `Shift+G` via real UI clicks; Russian Cyrillic `П` (`code="KeyG", shiftKey=true`) activated box tool (`aria-pressed="true"`), `м` (`code="KeyV"`) activated select tool (`aria-pressed="true"`), and IME `Process` (`keyCode=229, isComposing=true`) on canvas was ignored.
  - **K6 uninstall, schema-downgrade refusal & reinstall readback**: Deleting the entire `YOAO-Personal.AppDir` left `folder-grants.json` and the original PNG SHA-256 unchanged; unpacking again with `app-state/data-schema.json` set to `schemaVersion=99` failed closed with non-zero exit and schema incompatibility error; restoring `schemaVersion=4` and relaunching read back the persisted annotation ID, original PNG SHA-256, `matchMode="physical"`, `Shift+G` rebind, and Russian `П`/`KeyG+Shift` activation.
- **Remaining unverified (honest scope boundary)**: macOS arm64 real-OS K5 (`⌘M`, `Ctrl+←/→`, `⌘Q`) & K6 (`.dmg`, native IME, non-US layout, uninstall/reinstall), Windows x64 real-OS K5 (`Alt+F4`, tray/quit) & K6 (NSIS `.exe` / portable `.zip`, native IME, non-US layout, uninstall/reinstall), and physical hardware suspend/resume on all three OSes.

### K5 & K6 macOS arm64 packaged DMG real-machine verification (2026-12-28)

- **Environment**: `yangyiqingdeMacBook-Pro.local`, macOS 27.2.1 (`Darwin 27.2.0 arm64`, Apple M4 Pro), `ABC` + macOS SCIM Pinyin (`com.apple.inputmethod.SCIM.ITABC`), mounted & verified Run `52257060017` `yoao-desktop-0.26.2-macos-arm64.dmg` (`hdiutil verify VALID`, SHA-256 `233c1dd5c8257093718fc175a39c1e0358d8e9cf361aeb0256c46c706dba7db7`), zero-Docker native Homebrew PG16 + Valkey 9.2.2 + bundled `rustfs` + real personal FastAPI + installed `YOAO Personal.app` + `agent-browser` CDP. All processes, DMG mounts, and `/tmp/yoao-mac-k5k6` cleaned on exit.
- **Packaged bug found & fixed**: Launching `YOAO Personal.app/Contents/MacOS/Electron` directly without `--resources-dir` hit `spawn yoao-host ENOENT` because Electron sets `app.isPackaged = false` when the executable keeps the default name `Electron`. Fixed in `5e3880415` via `resolveDesktopResourcesDir` in `apps/desktop/src/main/runtimeBundle.ts` + `index.ts` + unit test (`@yoao/desktop` 7 files `44/44 passed`).
- **Verified K5 (macOS conflict matrix) & K6 (macOS DMG lifecycle)**:
  - **Bridge & grants**: Bundled `yoao-host --state-dir ... grants grant` authorized `k6-mac-originals`; `window.__YOAO_DESKTOP__` returned `platform="darwin", version="0.26.2", runtimeIncluded=true, crossOriginIsolated=true, preservesUserDataByDefault=true, authorizedOriginalsPreserved=true`.
  - **K5 `Ctrl+←/→` vs `⌘←/→` (Spaces)**: Confirmed macOS `AppleSymbolicHotKeys` IDs 79 & 81 (`Ctrl+←/→`) are `enabled = 1` at the OS level; pressing `Meta+ArrowLeft` switched tasks (`MAC-001 -> MAC-002`) cleanly without conflicting with Spaces.
  - **K5 `⌘M` vs `Ctrl+M` & `⌘Z/C/V`**: macOS Window menu preserves `⌘M` minimize; on Workbench canvas (`activeTag="BODY"`), `Meta+z`, `Meta+c`, `Meta+v`, and `Control+m` all reached `window` keydown listeners with `visibilityState="visible"`. Inside `<input aria-label="搜索快捷键">`, `Meta+a` + `Backspace` cleared the input cleanly (CDP synthetic `Meta+c` does not enter Cocoa `NSPasteboard` on macOS).
  - **K5 IME / Space-blur / personal `E`**: `Escape` during IME composition (`keyCode=229`) kept `HotkeyCheatSheet` open; Space hold + `blur` + late `keyup` left `bodyCursor="auto"`; pressing `e` kept task `in_progress`; zero browser console/page errors.
  - **K6 non-US layout, uninstall, schema downgrade refusal & reinstall**: Switched to `physical` mode & rebound `image.tool.box` to `Shift+G` via UI; Russian `П` (`KeyG+Shift`) and `м` (`KeyV`) switched tools while IME `keyCode=229` was ignored; deleting `YOAO Personal.app` preserved `folder-grants.json` and original PNG SHA-256; `app-state/data-schema.json` `schemaVersion=99` failed closed with non-zero exit + schema error; restoring `schemaVersion=4` and reinstalling from `.dmg` read back the saved annotation ID, original PNG SHA-256, `matchMode="physical"`, `Shift+G` rebind, and Russian physical trigger.
- **Remaining unverified (honest scope boundary)**: Windows x64 real-OS K5 (`Alt+F4`, tray/quit) & K6 (NSIS `.exe` / portable `.zip`, native IME, non-US layout, uninstall/reinstall), interactive Cocoa `NSPasteboard` menu copy/paste smoke on macOS, and physical hardware suspend/resume across all three OSes.

### K5 & K6 Windows x64 packaged artifact real-machine verification (2026-12-28)

- **CI artifact audit (Run `52267548792`, commit `9d36c048f`)**: Downloaded `desktop-package-windows-amd64` to `DESKTOP-6FD20R2` (Windows 11 `10.0.26300.0`, RTX 4090, Microsoft Pinyin IME `0804:{81D4E9C9-1D3B-41BC-9E6C-4B40BF79E35E}`) and verified `SHA256SUMS`:
  - `yoao-desktop-0.26.2-windows-amd64-portable.zip` (702 MiB, SHA-256 `477ff7aa87a8d15c735f19b90d797c6fb03e073fd18b83bd09c7ae838e9d5e4d`)
  - `yoao-desktop-0.26.2-windows-amd64-setup.exe` (689 MiB, SHA-256 `48e9de01c590647dd44338945a5e9f0679001176b083b59264d0c24843594410`, Authenticode `NotSigned`, `releaseEligible=false`)
- **Clean standard user NSIS install & packaging defects exposed**:
  - Under temporary non-admin local user `yoao_std_verify` (`HAS_ADMINS=False`, Medium IL `8192`), `setup.exe /S` completed zero-UAC per-user install in 35.7 s (`%LOCALAPPDATA%\Programs\YOAO Personal`), with `yoao-host.exe --help`, `uv.exe 0.14.0`, CJK `yoao-host grants grant/list/relocate/revoke`, and `pyvips 8.19` + bundled `sRGB-CC0.icc` passing.
  - Real-artifact testing also exposed 6 packaging defects blocking zero-arg self-contained launch and silent NSIS uninstall: (1) `runtimeBundle.ts` checks `infra\queue\GarnetServer.exe` while `assemble-runtime.mjs` places Garnet at `infra\queue\net10.0\GarnetServer.exe` (`isCompleteManagedRuntime=false`); (2) bundled PG16 `share/` omits `system_functions.sql` so `initdb.exe` fails; (3) CI checkout omits `TrackEval` submodule so bundled `import app.main` fails; (4) bundled Python omits `yoao_native` (`yoao_site_storage.NATIVE_SAFE_ROOT_AVAILABLE=False`); (5) `YOAO_LIBVIPS_DIR` in `desktop.env` is unread by Python (`pyvips` requires `media\lib` on `PATH`); (6) `yoao-personal.nsi` uninstall `MessageBox` lacks `/SD IDNO` (hanging `Uninstall.exe /S`) and Electron's default `userData` (`%APPDATA%\@yoao\desktop`) mismatches `%LOCALAPPDATA%\YOAO Personal`.
- **Verified K5 (Windows 11 Session 2 conflict matrix & tray/quit lifecycle) & K6 (Windows packaged lifecycle)**:
  - **Environment**: Interactive Windows 11 Session 2 (`desktop-6fd20r2\yyq0828`, non-elevated Medium IL `8192`), packaged Run `52267548792` `electron.exe` (non-smoke production mode) + bundled `yoao-host.exe` supervising personal FastAPI serving bundled `resources\web-dist` and `/s3` proxy + bundled `rustfs.exe 1.1.0` + bundled `GarnetServer.exe 2.2.15` / `.NET 10` (host portable PG16 and repo API `.venv` due to defects 1–4 above). All processes, ports, temporary users, and files retired cleanly on exit.
  - **Bridge & graphics**: Single-use bootstrap token consumed once (`0` passwords), `platform="win32"`, `crossOriginIsolated=true`, `SharedArrayBuffer=true`, `hasRequire=false`, `hasProcess=false`, `releaseInfo.version="0.26.2"`, `runtimeIncluded=true`, `prepareUninstall()` preserves data and CJK grant `k6_win_originals`, `d3d11-mediafoundation` hardware profile (`gpu_compositing`/`video_decode`/`webgl2`/`webgpu` all `enabled`), diagnostics `phase="ready"`.
  - **K5 text editing, canvas passthrough, task navigation, IME & personal `E`**: Personal `HotkeyCheatSheet` showed `"AI 辅助"` with zero `"提交质检"`; real Win32 `SendInput` `Ctrl+A` / `Ctrl+C` / `Backspace` / `Ctrl+V` inside `<input aria-label="搜索快捷键">` verified real Windows clipboard (`CF_UNICODETEXT="win-edit-clipboard"`), clear (`""`), and paste restore (`"win-edit-clipboard"`); canvas `Ctrl+Z/C/V` reached `window` keydown (`observed=["z","c","v"]`, `activeTag="BODY"`); `Ctrl+ArrowRight` / `Ctrl+ArrowLeft` switched tasks and returned cleanly; IME composition `Escape` (`keyCode=229, isComposing=true`) kept `HotkeyCheatSheet` open; Space hold + `blur` + late `keyup` left `bodyCursor="auto"`; pressing `e` on both `pending` and annotated `in_progress` tasks did not complete or forge review records.
  - **K5 Windows `Alt+F4`, Tray, Second Instance & `Ctrl+Q` Unsaved Quit Guard**: Real Win32 `Alt+F4` hid the main window to Tray (`visible: true -> false`, process stayed alive); launching a second `electron.exe` exited with `0` and restored/focused the original window (`visible: true`); with a dirty unsaved guard registered, real Win32 `Ctrl+Q` opened the native Win32 `#32770` warning dialog (`"存在未保存的标注更改"`), and real Win32 `Escape` dismissed the dialog while keeping `electron.exe` alive; clearing dirty state and sending real Win32 `Ctrl+Q` triggered `yoao-host.exe down`, exited with `0`, and released port `18088` with zero console/page errors.
  - **K6 non-US layout, uninstall, schema downgrade refusal & reinstall readback**: Switched to `physical` mode and rebound `image.tool.box` to `Shift+G` via UI; Russian `м` (`KeyV`) activated select tool, `П` (`KeyG+Shift`) activated box tool, and canvas IME `keyCode=229` was ignored; removing the entire unpacked app directory preserved `folder-grants.json` and CJK original PNG SHA-256 (`cdee0267f04b...`); relaunching with `data-schema.json` `schemaVersion=99` failed closed (`exitCode=1`, `Incompatible data schema 99 for app supporting up to 4`); restoring `schemaVersion=4` and reinstalling read back the same local user (`COUNT(users)=1`), persisted annotation ID (`c3767144-...`), CJK grant & SHA-256, `matchMode="physical"`, `Shift+G` rebind, Russian `П`/`KeyG+Shift` activation, zero fake reviews, zero console/page errors, and clean `Ctrl+Q` exit (`0`, port closed).
- **Follow-up defect fixes & Run `52315560963` untouched-artifact verification (commits `81795167f`, `a018e2d3c`)**:
  - Fixed all 6 Run `52267548792` defects plus 5 additional zero-arg Windows runtime issues (`yoao_windows_role.py` bundling, relocatable `yoao_runtime_app.pth` for `-IB` isolated workers, `ensure_private_dir` owner-only DACLs, `.NET FileSystemAccessRule` for `S-1-9-1498366287-1` runtime SID, and `windows_role.rs` Medium-IL private desktop fallback on `WinSta0` when `CreateWindowStationW` returns `PermissionDenied`).
  - Three-platform CI Run `52315560963` passed with `runtime/manifest.json` `compliance.ok=true, blockers=[]` on Linux, macOS, and Windows.
  - On `DESKTOP-6FD20R2`, the untouched Run `52315560963` Windows artifacts (`portable.zip` SHA-256 `063166d1dfd3...`, `setup.exe` SHA-256 `07febc08e4b7...`) passed all three verification stages: (1) stripped-`PATH` `initdb` (`PG_VERSION=16`) and `python -IB` + `YOAO_LIBVIPS_DIR` importing `app.main`, `app.workers.celery_app`, `yoao_native`, `NATIVE_SAFE_ROOT_AVAILABLE=True`, and `pyvips 8.19.0` + `sRGB-CC0.icc` -> lossless WebP; (2) standard non-admin user `yoao_std_fix` zero-UAC `setup.exe /S` (`40.7 s`), `S-1-9-1498366287-1` ACE verified on `runtime` & `python.exe`, default `userData` resolved to `%LOCALAPPDATA%\YOAO Personal` (verified by `schemaVersion=99` refusal with no `--user-data-dir`), and synchronous `Uninstall.exe /S _?=<instDir>` exiting `0` in `8.8 s` with zero hang while preserving user data and CJK original SHA-256; (3) untouched portable `electron.exe` zero-external-services cold boot (`58.1 s`) & warm restart (`31.2 s`) in Interactive Session 2 Medium IL `8192` bringing up all **14/14 managed services (`alive_owned`)**, passwordless `local@yoao.personal` (`super_admin`) login, persisted project readback across restart, and clean Win32 `Ctrl+Q` shutdown (`exitCode=0`, `0` alive processes, all 4 ports closed).
- **Remaining unverified (honest scope boundary)**: macOS interactive Cocoa `NSPasteboard` copy/paste & menu quit smoke, and physical hardware suspend/resume across all three OSes.
