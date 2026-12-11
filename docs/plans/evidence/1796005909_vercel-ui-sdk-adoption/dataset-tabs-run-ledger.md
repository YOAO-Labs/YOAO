# Dataset detail tabs verification

**Accepted for D.** The maintainer accepted the dataset detail tabs and their 27,342-byte gzip increase on direct entry over the jobs-only build (`d6f730ed0b`). The increase exceeds the [rollout review threshold](../../archive/1796005909_vercel-ui-sdk-adoption.md#6-acceptance-and-rollback-for-every-slice) by 410 bytes. Keep that threshold for subsequent routes.

## Dataset interaction

Tested the production SPA in Chromium (`agent-browser`), behind the production nonce policy, with a private API, PostgreSQL and MinIO. A dedicated administrator could browse 13 real PNGs; `q=review-car` matched 12. The original jobs acceptance environment was not reused or overwritten.

- Opened the dataset in grid view, page 2, with 10 items per page. The items request returned HTTP 200 for `search=review-car&limit=10&offset=10`; two matching filenames were visible. Four Right-arrow presses focused **关联版本** while **数据** stayed selected. The focused tab had a visible ring. The URL did not change; the versions endpoint had not been requested.
- Enter selected **关联版本** and made one successful versions request. The panel reported the legitimate empty result; no additional JS was requested. Both observed panels and their tabs pointed to each other via `aria-controls` and `aria-labelledby`.
- Browser Back and a full reload each restored the same query, grid and two filenames. Opening one sample added its ID to the URL; Escape removed it and returned focus to that sample's button.
- At 390 × 844 all five tabs fit by wrapping. In both light and dark themes the keyboard focus ring on **来源与同步** was distinct from the selected **数据** tab. Space opened the sources panel; pointer clicks opened quality and the associated project. The SDK hidden-panel stylesheet had the document nonce and an active CSS rule. No browser page errors were reported in the dataset interaction.

## Route transfer

Compared the existing jobs-only output with the candidate built into a separate directory. For each build, followed static JS imports from the route in the Vite manifest and excluded chunks already loaded by the SPA entry; for the last row also excluded the jobs graph. Read actual HTTP 200 gzip bodies from matching Nginx instances (compression level 1) and checked each decompressed body against the file on disk. The jobs-only measurement reproduces the [pilot](jobs-tabs-run-ledger.md#route-transfer) exactly. These are JS response-body bytes, not page latency or total page weight.

| Route path         | Jobs-only gzip bytes | Candidate gzip bytes |  Change |
| ------------------ | -------------------: | -------------------: | ------: |
| Direct jobs        |               38,682 |               38,792 |    +110 |
| Direct dataset     |              553,470 |              580,812 | +27,342 |
| Dataset after jobs |              551,353 |              551,430 |     +77 |

Production source maps placed all 35 SDK module entries in one shared lazy chunk. Only the jobs and dataset page graphs imported it. A cold login loaded only the app entry and React vendor JS. In the same browser document, navigating from jobs through the dataset list to its detail page did not request the shared SDK chunk a second time.

## Workbench boundary

Cold-opened one assigned image task in `/projects/:id/annotate` and a submitted task in `/projects/:id/review`, in separate Chromium sessions. Both rendered the canvas without requesting the SDK chunk. In each editor, **返回** followed its real return link to the dataset. After arrowing between dataset tabs, browser Back reopened the editor in the same document. The dataset tablist and overlays were absent; the editor's `?` shortcut opened its own help, and Escape dismissed it and restored focus to **快捷键**. No annotation or review decision was submitted.

## Local checks

- The dataset route suite passed all 36 cases and the jobs route suite passed all 23. Coverage includes the new keyboard/history case and the existing archived, deep-link, and inspector cases.
- `pnpm --filter web build --manifest --sourcemap hidden --outDir <private-dist>` passed. The unchanged `size` checker ran with that output mounted as `web/dist`; all four existing bundle budgets passed. The cold-entry review threshold above is separate from those budgets.
- `pnpm --filter web lint:css-tokens` passed, with two existing advisory warnings in `TrainingComparisonResults.tsx`. No API, schema, dependency or shared-control changes for D. No remote CI or cross-browser test.
