# Project settings section tabs

**Accepted for S.** The maintainer approved direct project settings entry at 27,513 additional gzip bytes over [U](users-tabs-run-ledger.md), 581 above the [review threshold](../../archive/1796005909_vercel-ui-sdk-adoption.md#6-acceptance-and-rollback-for-every-slice). The shared Tabs listener repair and the threshold remain in place for the remaining routes.

The section selector on `/projects/:id/settings` used independent buttons and mirrored `?section=` into React state. The URL now selects one of the sections available to the current role and project. The tablist changes orientation with the layout. Each form still owns its drafts and writes.

## Navigation and access

- On a real video project with a saved target of 10 fps, the owner typed an invalid `0` without saving. Moving focus to another tab kept the same draft field, panel, URL and pending value without fetching another section. A fresh API read still returned 10 fps. Enter, Space and pointer activation switched sections; unrelated query parameters survived. Reload restored the selected tab; one Back returned to the preceding dashboard entry. The link inside **开工准备** still pushed a separate entry: Back from **类别与属性** returned to the checklist.
- At 767 px the list used Left/Right, at 768 px Up/Down. Resizing with a focused unselected tab kept its DOM node and the edited form. An initial build clipped tabs at the far end of the narrow rail. On the final build at 390 px, both the focused end tab and a cold-linked **负责人** tab were fully visible without taking focus away from the page on load. Focus rings remained visible in both themes. The selected tab named the visible panel; the SDK's hidden-panel stylesheet matched the production nonce without `unsafe-inline`.
- The owner saw 11 sections on video and 10 on image. `?section=attributes` selected **类别与属性** without a URL rewrite. A non-super owner opening **负责人**, or an image owner opening **视频采样**, saw **基本信息** with the requested URL intact. Only the super admin could open **负责人** and see its transfer control. An employee project member and an outside project admin could not mount settings; both returned to Dashboard.

## Route transfer

Compared production builds of U (`1cd03be515`) and S with the [pilot method](jobs-tabs-run-ledger.md#route-transfer). Each build served 66 distinct measured HTTP 200 gzip responses. Every decompressed body matched the file on disk. These are JavaScript response bytes at gzip level 1, not navigation timings.

| Route                  | U gzip bytes | S gzip bytes |  Change |
| ---------------------- | -----------: | -----------: | ------: |
| Direct settings        |      211,920 |      239,433 | +27,513 |
| Settings after jobs    |      207,824 |      208,173 |    +349 |
| Direct jobs            |       38,792 |       38,694 |     −98 |
| Direct dataset details |      580,807 |      580,725 |     −82 |
| Direct users           |       78,736 |       78,658 |     −78 |

Only jobs, dataset details, users and project settings import the shared SDK chunk. It shrank from 35 source modules to 34, and from 27,263 to 27,161 gzip bytes. A second `tabs-*.js` asset contained no SDK source. An anonymous settings deep link opened login with only the two SPA entry assets and no project request.

Jobs → settings requested the SDK chunk once in the same document. On both direct and warm settings entry, first activation of **开工准备** fetched readiness (HTTP 200) and no additional JavaScript. All 112 distinct JS bodies in the final static and browser measurements matched the built files.

## Shared Tabs input lifetime

Without the patch, returning from settings to either editor left one capture-phase `keydown` and one `keyup` listener on `document`. Their functions matched the pinned SDK's input-modality observers. Legacy settings in U did not leave them; U's already-migrated users page did. Canvas visibility and functioning help shortcuts alone had missed this.

The [pinned core patch](../../../../patches/@ui-sdk__core@0.1.0-beta.20.patch) observes keyboard, touch and pointer input on the mounted tablist and detaches on unbind. Tabs still uses the SDK's event classification and cancellation. Other SDK control families keep their upstream behavior; do not assume they meet the editor gate. On an upgrade, remove the patch only when the [event-source and unmount regression](../../../../apps/web/src/lib/__tests__/ui-sdk-tabs-input.test.ts) and both editor roundtrips pass without it.

Cold login, annotation and review loaded no SDK. After annotation → settings → annotation, review → settings → review and annotation → users → annotation, CDP found no SDK listener on `document` or `window`. The editor's six inspected input and blur event signatures matched its cold state. The canvas returned without a management tablist or overlay; `?` opened the editor's own shortcut help and Escape returned focus to its button. No annotation or review decision was submitted.

The repaired build also passed the existing management paths in Chromium: image jobs page 2 → video → Back restored its row and filters; **数据 → 来源与同步 → Back** retained the dataset search; member page 2 → **邀请记录 → Back** preserved the three rows and original URL. The invitation list and statistics returned HTTP 200 with `scope=me` for the project admin and `scope=all` for the super admin.

## Local checks

The page tests passed for jobs (23), dataset details (36), users (25) and project settings (8). The shared SDK regression passed for keyboard, mouse and programmatic changes and for dispatch after unmount. A strict-peer frozen install and `pnpm --filter web build --manifest --sourcemap hidden` passed. The source maps matched the settings page and both patched JavaScript modules; the four existing bundle budgets passed on those assets. `pnpm --filter web lint:css-tokens` passed with two existing warnings in `TrainingComparisonResults.tsx`. Chromium was tested locally; no other browser or remote CI was run.
