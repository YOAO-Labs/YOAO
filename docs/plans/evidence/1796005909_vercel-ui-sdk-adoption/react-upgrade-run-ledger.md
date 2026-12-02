# React upgrade verification

## Local Web acceptance

The existing `vendor-konva` limit is 327,680 bytes of uncompressed JavaScript. Both candidates used Vite's production configuration and Konva 10.2.5. The budget did not change.

| React and React DOM | react-konva | Canvas chunk (bytes) | Result        |
| ------------------- | ----------- | -------------------: | ------------- |
| 19.3.1              | 19.3.2      |              327,912 | Over budget   |
| 19.2.9              | 19.2.7      |              313,745 | Within budget |

- `pnpm --filter web install --frozen-lockfile --strict-peer-dependencies --ignore-scripts` passed with pnpm 10.28.1 and Node 22.23.1. React DOM, the canvas reconciler, and Recharts resolved the same React runtime. Recharts' `react-is` recognized an element from that runtime. The lockfile contains no `@ui-sdk` package.
- `pnpm --filter web build` passed TypeScript and produced the Vite bundle. `pnpm --filter web size` passed all four budgets. The original React 18 declarations also rejected `TrainingBaseModel.filename` as a DOM `title` when null. The approved fix leaves the attribute absent in that case.
- The six Vitest files below passed all 93 tests, including clicking a rendered chart bar, restoring toolbar focus, retaining the log cursor, and video and scene playback.

```sh
pnpm --filter web test \
  src/pages/Projects/data-manager/DataManagerCharts.test.tsx \
  src/pages/Workbench/shell/ContextToolbar.test.tsx \
  src/pages/Training/TrainingLogViewer.test.tsx \
  src/pages/Workbench/stages/three-d/useScenePlayback.test.ts \
  src/pages/Workbench/stage/useVideoPlaybackController.test.ts \
  src/pages/Training/TrainingPage.test.tsx
```

- **Production SPA:** In Chromium, the built login page opened the password-reset form and returned to login via the visible links. No uncaught page exceptions. No credentials or reset request were submitted.
- **Real canvas:** A temporary, backend-free page mounted YOAO's `ImageStage` under `StrictMode` with the installed `react-konva`, not the vitest mock. On a 640 × 480 image, dragging from `(128, 120)` to `(288, 240)` produced one box with normalized geometry `[0.2, 0.25, 0.25, 0.25]`. The annotation layer painted the previously transparent top-edge pixel, and Chromium reported no page exception. The temporary fixture and servers were removed.
- **Not verified:** Authenticated annotation save and reload. The worktree launcher refused E2E initialization because the configured migration account lacks `CREATEROLE`. No permissions were changed; the task-owned E2E resources were retired. These results are local, not remote CI.
