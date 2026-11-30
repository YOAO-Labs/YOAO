# Jobs tabs pilot verification

## Behavior on `/ai-pre/jobs`

Tested the built SPA in a fresh Chromium session behind Nginx with the repository's production CSP. The browser signed in through the login form against an isolated worktree API. A disposable PostgreSQL instance held one image project and 21 completed history records created through the Jobs lifecycle API. No inference ran and no browser state or API response was injected.

- Opened an image deep link with `project_id`, `status=completed`, `q=tabs-pilot`, `page=2`, and `video_status=pending_review`. The image list returned HTTP 200 for offset 20 and displayed one row on page 2 of 2. The video list was not requested.
- Right Arrow focused **视频** without changing the URL, the selected image tab, the row, or the mounted panel. Neither list made a request. Enter changed only `tab`; the video list returned HTTP 200 with the same project and `status=pending_review`. The empty video state was correct for this image project. The shell's unfiltered jobs-bell polling is separate from both panel queries.
- Back and reload restored the exact image URL, row, page and selected tab. Space and pointer selection also switched panels. In both themes, the single mounted panel was named by its selected tab and matched its `aria-controls`. The focused, unselected tab had a visible 2px ring distinct from the selected tab's background.
- The SDK's hidden-panel stylesheet had the same nonce as the document and an active CSS rule under the production `style-src`. No uncaught browser exceptions or SDK CSP violations were observed.
- The general `filtering` fixture failed while preparing unrelated original media (`source_unavailable`). The scoped Jobs fixture used the real list endpoints instead. A populated video tracker list, inference execution, other browsers, and remote CI were not tested.

## Route transfer

Compared the production assets from React-only commit `21500221a3` with the pilot. Starting at the jobs page chunk, followed static JS imports and excluded chunks already in the SPA entry's static import graph. Requested the remaining files from identically configured local Nginx servers with `Accept-Encoding: gzip`. All returned HTTP 200 with gzip; each decompressed response matched the corresponding build asset. These are compressed response bodies, not headers, CSS, source maps, or a page-latency measurement.

| Build      | JS files | Uncompressed bytes | Gzip bytes |
| ---------- | -------: | -----------------: | ---------: |
| React only |        8 |             28,911 |     11,750 |
| Jobs pilot |        7 |             92,061 |     38,682 |

The pilot adds **26,932 bytes (26.3 KiB)** on this path. Production source maps place all `@ui-sdk` modules in the lazy jobs chunk. The cold login page requested only the SPA entry and React vendor JS; neither contains the SDK.

## Local checks

- `pnpm --filter web install --frozen-lockfile --strict-peer-dependencies --ignore-scripts` passed for the matched [beta.20 release](https://github.com/vercel-labs/ui/releases/tag/%40ui-sdk%2Freact%400.1.0-beta.20).
- `pnpm --filter web test src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.test.tsx` passed all 23 tests. The suite supplies the missing Web Animations query in jsdom; jsdom also reports an unsupported CSS `@layer` rule. Stylesheet and focus checks above used Chromium, not jsdom.
- `pnpm --filter web exec vitest run src/lib/__tests__/sonner-csp.test.ts src/lib/__tests__/turnstile.test.ts` passed all 9 tests for the existing nonce consumers.
- `pnpm --filter web build --manifest --sourcemap hidden` and `pnpm --filter web size` passed all four bundle budgets. `pnpm --filter web lint:css-tokens` passed with two pre-existing warnings in `TrainingComparisonResults.tsx`.

## Environment retirement

Per-object cleanup of the failed media fixture returned `409 fixture_dataset_job_unsettled`. After checking checkout, database, process and Docker ownership, the exclusively owned E2E instance was retired as a unit. Both Nginx instances, the API, browser, private database, Redis, object stores and fixture authority were stopped or removed. Private failure evidence and `retired-mode-receipts/retirement.json` were retained outside the repository; no shared account or service was changed.
