# Introduce Vercel UI SDK to YOAO

## Status and scope

The [React upgrade](../evidence/1796005909_vercel-ui-sdk-adoption/react-upgrade-run-ledger.md) landed separately as `21500221a3`. The [jobs tabs pilot](../evidence/1796005909_vercel-ui-sdk-adoption/jobs-tabs-run-ledger.md) passed local acceptance on `/ai-pre/jobs` and was committed as `d6f730ed0b`. Its lazy route added 26.3 KiB of gzip-compressed JavaScript. Cold login loaded no SDK code.

The maintainer accepted [D, the dataset detail panels](../evidence/1796005909_vercel-ui-sdk-adoption/dataset-tabs-run-ledger.md), committed as `229915aa0a`. D adds 27,342 gzip bytes on cold entry, 410 above the threshold. That decision applies only to D.

The maintainer accepted [U, the user-management panels](../evidence/1796005909_vercel-ui-sdk-adoption/users-tabs-run-ledger.md), committed as `1cd03be515`, including its 30-byte cold-entry overage. The maintainer also accepted the [S settings selector](../evidence/1796005909_vercel-ui-sdk-adoption/project-settings-tabs-run-ledger.md), committed as `b5f3ad0843`, at 27,513 additional gzip bytes on direct entry (581 above the review threshold). Those decisions apply only to U and S.

The maintainer accepted the [final T, P, M and K build and its measured transfer costs](../evidence/1796005909_vercel-ui-sdk-adoption/management-controls-run-ledger.md#maintainer-decision). The 26,932-byte review threshold still applies to future changes. The annotation and review workbenches remain outside the rollout.

[Vercel UI SDK](https://github.com/vercel-labs/ui) provides headless interaction behaviors. It does not replace YOAO's design tokens or provide AI chat components. The [published React adapter](https://registry.npmjs.org/@ui-sdk%2Freact/0.1.0-beta.20) requires React and React DOM `>=19`, accepts `@types/react >=19.2.10`, and peers with `@ui-sdk/core`. The adapter and core are both in beta.

## 1. Upgrade the Web runtime without changing controls

- Keep `react`, `react-dom`, and Recharts' [`react-is` peer](https://github.com/recharts/recharts#installation) at `19.2.9`. Upgrade `react-konva` to `19.2.7` in the same lockfile change. Its reconciler targets React 19.2; the old renderer uses the React 18 reconciler. The 19.2 line satisfies the SDK and fits YOAO's existing canvas bundle budget. The 19.3 renderer exceeded that budget. Keep the installed Konva, Dockview, Radix, router, and Vite versions.
- Use the React 19 type packages. Preserve the previous initial values of refs and the fact that a DOM ref can be `null` before mount or after unmount. Keep `createRoot`, `StrictMode`, and the existing JSX transform. Do not install `@ui-sdk/*` or change public component APIs in this step.
- Accept when a frozen pnpm install resolves one Web React runtime, the production Web build passes, a Recharts bar can be selected, and the real Konva canvas accepts an edit in Chromium. A jsdom test that mocks `react-konva` does not verify the reconciler.
- Roll back the Web manifest, lockfile, and React type changes together if the new renderer cannot preserve annotation behavior.

## 2. Pilot the image and video job tabs

The pilot replaces one use of `TabRow` in [`AIPreAnnotateJobsPage.tsx`](../../../apps/web/src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.tsx). The shared `TabRow` also has consumers with different semantics, including user-management panels and workbench tool choices. Neither `TabRow` nor the shared shadcn tabs changed.

- [x] Pin `@ui-sdk/react` and `@ui-sdk/core` to `0.1.0-beta.20` after checking peers and [release notes](https://github.com/vercel-labs/ui/releases/tag/%40ui-sdk%2Freact%400.1.0-beta.20). Import only [`@ui-sdk/react/tabs`](https://ui-sdk.dev/docs/react/components/tabs) in the lazy jobs route. No global provider, agent bridge, or new styling package.
- [x] Control the tabs from the URL. Preserve the project, filters, pagination, deep links and browser history. Use manual activation: arrows move focus; Enter, Space or a click selects. Moving focus alone must not navigate, mount a panel or fetch its data.
- [x] Extend [the route test](../../../apps/web/src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.test.tsx) and verify the real page with an authenticated browser, both themes, active-panel requests, Back and reload.
- [x] Compare the lazy-route transfer against the React-only build, check that login loads no SDK code, verify the SDK stylesheet under production CSP and pass the existing size and CSS-token checks.

## 3. What counts as coverage

Give each route family in the [router](../../../apps/web/src/App.tsx) a decision: migrate a named interaction, keep the current control for a stated reason, or exclude it because the workbench owns it. Count a migration only after its browser and bundle checks pass. A route with one migrated control is not an SDK-only page.

Choose route-owned imports over a global replacement. SDK parts own keyboard focus and selection mechanics. YOAO still owns labels, theme tokens, URLs, permissions, queries, drafts and writes. Import the pinned `@ui-sdk/react/<control>` subpath in the lazy feature that uses it. Do not add an app provider, SDK barrel export, theme reset, `/agent`, document-wide shortcuts, or a second store. Keep native HTML and Radix where they already deliver the interaction. In particular, [Radix tabs](../../../apps/web/src/components/shadcn/ui/tabs.tsx) already support manual activation.

**Workbench boundary.** `/projects/:id/annotate` and `/projects/:id/review` both mount `FullScreenWorkbench`. Do not change `pages/Workbench`, `components/workbench`, canvas input, Dockview, timelines, shortcuts, drafts, or persisted workbench preferences. This exclusion follows consumers, not directory names. The [workbench settings dialog](../../../apps/web/src/pages/Workbench/shell/WorkbenchSettingsDialog.tsx) uses shared shadcn tabs. Its shell also uses the shared `Modal`, `DropdownMenu` and `Tooltip`; `ToastRack`, `DecisionDialogHost` and `BugReportDrawer` run in both shells. Leave those implementations and the root `WhatsNewDialog` alone. A management page may open a workbench deep link without changing its destination or return URL.

## 4. Proposed delivery order

Each letter is a separately reviewable change, not a release or an open PR. **J** is the accepted jobs pilot. **D** tests the first shared SDK chunk across two lazy routes. U, T, P and M then have disjoint owners. Verify role-scoped panels before S adds responsive navigation. Verify focus handoff on one route before K brings a new control into the management shell.

```mermaid
flowchart LR
    J["J · Jobs pilot"] --> D["D · Dataset panels"]
    D --> U["U · User panels"]
    U --> S["S · Project settings"]
    D --> T["T · Template scope"]
    D --> P["P · Pipeline choices"]
    D --> M["M · Project actions"]
    M --> K["K · Global search"]
```

### D. Dataset detail panels

- [x] Replace the five navigation buttons in [`DatasetDetailPage.tsx`](../../../apps/web/src/pages/Datasets/DatasetDetailPage.tsx) with manual `/tabs`. `parseDatasetDetailUrl` and `patch` still own selection; the item inspector remains outside the panels.
- [x] Extend [the dataset detail test](../../../apps/web/src/pages/Datasets/DatasetDetailPage.test.tsx). On a filtered second page, arrowing to **关联版本** does not change the URL or request versions; Enter fetches them. Back and reload restore the original filter, page and view. Escape returns focus to the inspected sample. Dataset-level queries remain unchanged.

### U. User-management panels

- [x] Replace only the `TabRow` call in [`UsersPage.tsx`](../../../apps/web/src/pages/Users/UsersPage.tsx) with manual `/tabs`. The tab values and React keys are `members`, `roles`, `groups` and `invitations`, independent of live counts. The member toolbar, dialogs and role-scoped invitation queries retain their owners.
- [x] Extend [the users page test](../../../apps/web/src/pages/Users/UsersPage.test.tsx). Starting on filtered members page 2, focusing **邀请记录** fired no invitation request. Enter loaded only the current role's scope. Back and reload restored the exact URL and rows; changing the member count kept focus on the same tab.

### S. Project settings sections

- [x] Migrate only the section selector in [`ProjectSettingsPage.tsx`](../../../apps/web/src/pages/Projects/ProjectSettingsPage.tsx) to manual `/tabs`. The URL still owns `?section=`. A tab selection replaces the current history entry, and `attributes` still opens **类别与属性**. One tablist changes orientation with the layout; the forms and workbench preferences are unchanged.
- [x] Exercise [the project settings test](../../../apps/web/src/pages/Projects/ProjectSettingsPage.test.tsx) and real video and image projects. Only applicable sections were focusable; **负责人** stayed super-admin-only and non-owners could not open settings. Moving focus or resizing across the breakpoint kept the same form, draft and tab nodes.

### T. Project-template scope filter

- [x] The four scope choices on [`/project-templates`](../../../apps/web/src/pages/ProjectTemplates/ProjectTemplatesPage.tsx) are one `/segmented-control` called **模板范围**, not separate panels. The group has one tab stop; the shared filter controls and URL owner are unchanged.
- [x] [Template list tests](../../../apps/web/src/pages/ProjectTemplates/ProjectTemplatesPage.test.tsx) and the real page verified search, keyboard selection, Back/reload and owner-only actions. **全部** omits the API scope.

### P. Preannotation pipeline choices

- [x] The project [stage card](../../../apps/web/src/pages/AIPreAnnotate/components/StageCard.tsx) and global [stage inspector](../../../apps/web/src/pages/AIPreAnnotate/components/GlobalStageInspector.tsx) use a route-local deferred [`/combobox`](../../../apps/web/src/pages/AIPreAnnotate/components/ChipMultiSelect.tsx). Callers still own values, field creation policy and conflict warnings. An empty field with no available choices and no custom entry does not need the SDK.
- [x] [Project](../../../apps/web/src/pages/AIPreAnnotate/components/ProjectDetailPanel.test.tsx) and [library](../../../apps/web/src/pages/AIPreAnnotate/GlobalPipelineLibraryPage.test.tsx) tests and real saved configurations cover fixed/free choices, removal, empty semantics, conflict warnings and composition. No inference job was submitted.

### M. Dashboard project actions

- [x] [`ProjectActionsMenu.tsx`](../../../apps/web/src/pages/Dashboard/ProjectActionsMenu.tsx) loads the SDK menu only when opened. Typeahead navigates visible actions. Row navigation, role checks, capability lookup, lazy export and the shared menu retain their owners.
- [x] A real owner used Chinese typeahead, opened **导出标注数据** on the second row and returned to that trigger with Escape. Real nonowners had no project-action row. The [two-row menu test](../../../apps/web/src/pages/Dashboard/ProjectActionsMenu.test.tsx) covers the nonmanager export-only dialog and focus return. That positive path has component coverage, not a live browser result.

### K. Management-shell search

- [x] [`TopBar.tsx`](../../../apps/web/src/components/shell/TopBar.tsx) loads [`CommandPalette.tsx`](../../../apps/web/src/components/CommandPalette.tsx) on open. `/command` handles results with `filter={false}`; the YOAO dialog owns focus and Escape. [`useGlobalSearch`](../../../apps/web/src/hooks/useGlobalSearch.ts) remains the sole request owner. The shortcut is scoped to the management shell.
- [x] [Top-bar tests](../../../apps/web/src/components/shell/TopBar.test.tsx) and real Chromium verified no cold command request, one dataset navigation, empty results, exact Escape focus return and native IME confirmation. Out-of-order responses are exercised deterministically in the tests; neither workbench handles the management shortcut.

## 5. Disposition of the other routes and controls

- **Management lists.** U changes the `/users` panel selector, not member editing or offboarding. On `/annotate` and `/review`, the queues are in scope, the editors they open are not. Keep their filters, pagination, batch decisions and return links. On `/datasets`, `/storage`, `/audit` and `/bugs`, keep native disclosures, list controls and existing detail dialogs. D changes the detail panels on `/datasets/:datasetId`, not list mechanics or media preview. Revisit a list control only when a page can name a missing interaction.
- **Model and training pages.** Keep Radix on [`/model-market`](../../../apps/web/src/pages/ModelMarket/ModelMarketPage.tsx), `/training`, `/projects/:id/learning` and `/projects/:id/learning/*`. The market already supports manual activation and a role-restricted runtime panel. Project learning intentionally keeps its data panel mounted. Keep the [Data Manager lenses](../../../apps/web/src/pages/Projects/data-manager/DataManagerLensTabs.tsx) on `/projects/:id/data-manager`; a switch changes the entity scope and available views. No SDK conversion of tables, graphs, training monitors or pipeline canvases.
- **Dashboards and account settings.** On `/dashboard`, only M and the on-demand K use the SDK. `/overview`, `/me/performance`, `/admin/people`, `/admin/analytics` and `/admin/health` keep their charts, native fields and drill-downs. `/settings` keeps its unsaved-system-settings guard and its workbench preferences. S is limited to `/projects/:id/settings` section navigation. Keep shell notifications, sidebar links, buttons and feedback dialogs on their existing controls.
- **Authentication, access denial and redirects.** `/login`, `/register`, `/forgot-password`, `/reset-password` and `/verify-email` keep native submission, autofill and validation. `/unauthorized` needs no SDK control of its own. Preserve the root landing, `/projects` redirect, `/model-market/video-jobs` alias and unmatched-route fallback. Do not count redirects or passive content as migrations.

When adding a screen, refresh this inventory against `rg -n 'path=' apps/web/src/App.tsx`. For a new control family, check `jq -r '.exports | keys[]' apps/web/node_modules/@ui-sdk/react/package.json` against the lockfile before proposing it. An upstream demo or a similar component name is not a reason to replace a working control.

## 6. Acceptance and rollback for every slice

1. Record the existing interaction and the specific improvement on the target page. Exercise the owner's named test and relevant callers. Keep route codecs, API payloads, authorization and the existing push/replace history policy outside the SDK. Do not introduce a parallel adapter that switches between Radix and SDK at runtime.
2. Drive the built SPA with `agent-browser` in a fresh, isolated worktree environment using real accounts and API data. Check keyboard and pointer paths, visible focus, accessible names and relationships, both themes and a narrow viewport. For overlays, check the topmost Escape, focus restoration and nested-dialog handoff. The production `style-src` must accept the SDK's nonce without `unsafe-inline`. Keep semantic tokens and the existing `pnpm --filter web lint:css-tokens` gate.
3. Compare production builds of the slice and its immediate base with the [pilot's route-transfer method](../evidence/1796005909_vercel-ui-sdk-adoption/jobs-tabs-run-ledger.md). Use the Vite manifest, source maps and cold browser requests; chunk names alone do not prove isolation. Record gzip bytes on direct entry and on first use of the new control. Check jobs-to-target navigation separately so cached shared bytes are not counted twice. Run `pnpm --filter web size` against the [existing budgets](../../../apps/web/.size-limit.json).
4. **Stop conditions:** any SDK code on cold login or either cold workbench route; a new SDK request from an unrelated route; or any breached existing budget. Exercise both editor modes after visiting a migrated page as well: no new document key handler, overlay, or focus trap may remain active there. Growth above the pilot's **26,932 gzip bytes** on a target path pauses expansion for an explicit cost decision. This is a review threshold, not a per-route allowance or a latency target.
5. Append the actual outcomes to the linked plan evidence directory. Keep the slice open until the maintainer reviews the live interaction. On failure, revert that slice's route imports, markup and styling, not the shared controls or the React upgrade. Remove the SDK dependencies and SDK-specific nonce integration only if the last SDK consumer is removed. Update the user guide and changelog when a user-visible change lands, not for this proposal.

## Outcome

- React was upgraded separately. The SDK now handles management tabs, the template scope filter, pipeline choices, project actions and management search. The final implementation is at `d6ea3f7fc1`; `2d37cf4451` records its verification.
- The user guides for this batch are in `YOAO-Labs/YOAO-Docs` at `ab96b2ac2c`: `user-guide/getting-started.md`, `user-guide/projects/index.md`, `user-guide/projects/project-templates.md` and `user-guide/projects/pipeline-library.md`. The [Unreleased changelog](../../../CHANGELOG.md#unreleased) lists the user-visible changes. No release milestone was set.
