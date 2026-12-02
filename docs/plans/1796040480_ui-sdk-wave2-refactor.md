# Expand Vercel UI SDK Refactoring (Wave 2 & Workbench Tier 1 Pilot)

## Status and scope

Status: **Completed** (Waves 0–6 delivered and verified; deferred low-priority items documented in Outcome).

This plan executes the maintainer-approved expansion following the full `apps/web/src` audit and the completed Wave 1 baseline ([`1796005909_vercel-ui-sdk-adoption.md`](1796005909_vercel-ui-sdk-adoption.md)).

### Maintainer-approved boundaries

1. **CSS cascade prerequisite**: Declare `@layer ui-sdk;` at line 1 of `apps/web/src/styles/shadcn.css` (above `@import "tailwindcss";`) so SDK runtime-injected popup/drawer stylesheets never override Tailwind utility layers.
2. **Keep working Radix / `shadcn/ui`**: Replace only hand-rolled controls and controls with real keyboard/ARIA/interaction defects. Leave working Radix primitives (`Modal`, `Dialog`, `AlertDialog`, `Sheet`, `Tabs`, `Popover`, `Tooltip`, `Switch`, `FilterPanel`) intact.
3. **Workbench Tier 1 lazy pilot**: Permit refactoring hand-rolled, defective on-demand overlays/controls inside Workbench **strictly behind lazy/on-open boundaries** so cold `/projects/:id/annotate` and `/projects/:id/review` continue to load **0 bytes** of `@ui-sdk/*`.
4. **High-leverage shared primitives**:
   - Build a reusable async paginated Combobox (`@ui-sdk/react/combobox` + `@ui-sdk/react/async-options`) and replace the 14+ "`<select>` + separate pagination/load-more" anti-patterns.
   - Upgrade `ListPagination` with `@ui-sdk/react/pagination` (numbered page links + ellipsis when `total != null`, preserving cursor/infinite mode and page-size selector, keeping 0 bytes on cold Login and cold Workbench).
5. **Shell cold-path split**: Code-split `AppShell` (and/or its drawers/popovers) off the `/login` entry chunk before migrating Shell overlays (`SidebarDrawer`, `PreannotateJobsBadge`, `BugReportDrawer`, `PerfHud`, `ShellPopover`).
6. **Hard stop conditions (inherited)**:
   - Zero `@ui-sdk/*` modules in the static entry closure for `/login`, `/projects/:id/annotate`, and `/projects/:id/review`.
   - Zero regressions on `tsc -b`, `pnpm --filter web lint` (`lint:css-tokens` + `lint:filters`), `pnpm --filter web size`, and `vitest run`.
   - Auth pages (`/login`, `/register`, `/forgot-password`, `/reset-password`, `/verify-email`) remain native HTML.

## Delivery waves

### Wave 0 · Infrastructure & Cold-Path Split

- [x] Add `@layer ui-sdk;` above `@import "tailwindcss";` in `apps/web/src/styles/shadcn.css`.
- [x] Lazy-load `AppShell` in `apps/web/src/App.tsx` (extracted to `apps/web/src/components/shell/AppShell.tsx`) so `/login` statically pulls zero Shell / `@ui-sdk/*` modules.
- [x] Add guarded jsdom stubs needed by `@ui-sdk` popups (`showPopover`/`hidePopover`/`scrollIntoView`/`checkVisibility`/`CSS.supports`) in `apps/web/vitest.setup.ts` without breaking existing Radix tests.

### Wave 1 · High-ROI Management Quick Wins

- [x] `AdminPeoplePage.tsx`: `PersonDrawer` → `/drawer`, `SortOptions` → `/segmented-control`, drill-down rows → `/accordion`.
- [x] `ClassWhitelistRow.tsx`: hand-rolled combobox → `/combobox` (consistent with `ChipMultiSelectControl.tsx`, removing the `setTimeout(120)` blur hack).
- [x] `MarkdownEditor.tsx` mode bar → `/tabs`; `MarkdownLinkDialog.tsx` URL autocomplete → `/autocomplete`.
- [x] `ExportModal.tsx` (lazy): video frame mode → `/radio`, YOLO group → `/collapsible`, `CheckCard` targets → `/checkbox`.
- [x] `OffboardingDialog.tsx` mode cards → `/radio`; `InviteUserModal.tsx` `<datalist>` pickers → `/autocomplete` + `/combobox`.
- [x] `FilterBar.tsx` field picker → `/command`.
- [x] `RenderingConfigEditor.tsx` & `MlBackendsSection.tsx`: range sliders → `/slider` (`onValueCommit` eliminates drag PATCH spam).

### Wave 2 · Shared Async Combobox, Pagination & Core Primitives

- [x] Create `apps/web/src/components/ui/AsyncPaginatedCombobox.tsx` (`@ui-sdk/react/combobox`) and migrate paginated `<select>` anti-patterns across `DatasetSceneFilter`, `TrainingDatasetInsights`, `AuditPage`, `SiteAgentsPanel`, and `TrainingRecipeLibrary`.
- [x] Upgrade `apps/web/src/components/ui/ListPagination.tsx` with `@ui-sdk/react/pagination` (numbered pages + ellipsis for offset/client mode, cursor/infinite mode preserved, zero cold Login/Workbench bleed).
- [x] `ImportDatasetWizard.tsx` & `PredictionImportWizard.tsx` upload zones → `/file-input` (restores keyboard accessibility).
- [x] `BatchesKanbanView.tsx` → `@ui-sdk/core` `definePrimitive` + `createTransfer` (keyboard-accessible column moves enforcing `VALID_TRANSITIONS` & `isOwner`).
- [x] `TrainingDatasetDetectionCharts.tsx` Heatmap & `AvatarPickerDialog.tsx` preset grid → keyboard grid navigation / `@ui-sdk/core` `createGridFocus`.
- [ ] `AttributeOptionsEditor.tsx` → `/token-input` (deferred: existing inline click-to-edit dual `value`/`label` and bulk textarea editor already work without keyboard/ARIA regressions).

### Wave 3 · Management Navigation, Trees, Segmented Controls, Listboxes & Menus

- [x] Hand-rolled Tabs → `/tabs`: `EmployeeDashboard.tsx`, `SettingsPage.tsx` (vertical manual, URL-controlled with `useUnsavedSettingsGuard`), `StorageLocationsConsole.tsx`, `TemplateEditModal.tsx`, `ImportDatasetWizard.tsx`, `BatchesSection.tsx`, `UnitTabs.tsx`, `ToolUnitTabs.tsx`, `TrainingDatasetInsights.tsx`.
- [x] 2-level Project→Batch sidebars → `/tree`: `AnnotateSidebar.tsx`, `ReviewSidebar.tsx`.
- [x] Hand-rolled Segmented Controls & Radios → `/segmented-control` / `/radio`: `SystemSettingsSection.tsx`, `BugsPage.tsx`, `AdminDashboard.tsx`, `DatasetDetailPage.tsx`, `StorageFaultsPanel.tsx`, `ModelDirectoryPanel.tsx`, `ProjectBindingsSection.tsx`, `ProjectDataManagerPage.tsx`, `TrainingQueuePanel.tsx`, `TrainingDatasetCharts.tsx`, `TrainingDatasetDetectionCharts.tsx`, `PreannotateConfigForm.tsx` (deleted legacy `TabRow.tsx`), `ProjectDetailPanel.tsx`, `AssignMemberModal.tsx`, `ProjectDistributeBatchesModal.tsx`, `Step5Datasets.tsx`, `BatchesSection.tsx` (also `/slider`).
- [x] Hand-rolled fake radio/multi-select lists → `/listbox` / `/radio`: `AssignMemberModal`, `BatchAssignmentModal`, `ProjectDistributeBatchesModal`, `Step5Datasets`, `OwnerSection` (remaining lower-priority checkbox/radio cards in `Step1DataTypeAndTools`, `Step6Members`, `BulkReassignModal`, `DatasetsSection`, `PrefillFromBackendDialog`, `SampleEvaluationGallery`, `TrainingStudyPanel` deferred to follow-up).
- [x] Non-Workbench `DropdownMenu` callers → `/menu`: `BackendInstancesSection.tsx`, `ServicePoolsSection.tsx`, `ClassesSection.tsx`.
- [x] `AuditPage.tsx` actor picker → `AsyncPaginatedCombobox`; `HistoryTable.tsx` collapsible project group rows → accessible group toggle + indeterminate header checkbox (`ProjectFilterPanel.tsx` kept on existing filter primitive).

### Wave 4 · Lazy-Isolated Shell Overlays & Drawers

- [x] `SidebarDrawer.tsx` → `/drawer` (`side="left"`, fixes closed-drawer Tab/a11y tree leak).
- [x] `PreannotateJobsBadge.tsx` → `/popover` + `/progress` (fixes missing Escape/ARIA and replaces bare `violet-500` with semantic `brand`).
- [x] `BugReportDrawer.tsx` → `/drawer` (already lazy, preserves `data-bug-drawer` & nested `alertdialog` Escape guard).
- [x] `PerfHud.tsx` → `/meter` + `/collapsible`.
- [x] `ShellPopover.tsx` → lazy `ShellPopoverPanel.tsx` (`/popover` portaled to `document.body`, preserving zero cold Workbench cost for `NotificationsPopover` and `shell:popover-open` mutual exclusion).

### Wave 5 · Workbench Tier 1 Lazy Pilot (Zero Cold Workbench Bytes)

- [x] Lazy-loaded modals/drawers: `ConflictModal.tsx` (`/alert-dialog`), `IssueCreateModal.tsx` (`/dialog` + `/segmented-control`), `VideoKeyframesPropagateDialog.tsx` (`/dialog` + `/segmented-control`), `VideoTrackComposeDialog.tsx` (`/dialog` + `/radio`), `OfflineQueueDrawer.tsx` (`/drawer`).
- [x] Lazy-loaded on-demand tabs/radiogroups: `HotkeyCheatSheet.tsx` stage filter (`/segmented-control`), `CrossFrameJobCenter.tsx` (`/tabs`), `PointCloudQualityPanel.tsx` (`/tabs`), `SamOutputModeTabs.tsx` (`/segmented-control`), `TrackOperationsPanel.tsx` (`/segmented-control`).
- [x] Lazy-loaded on-demand popovers/color picker: `AttributeForm.tsx` `AttributeDescriptionPopover.tsx` (`/popover` + lazy Markdown, deleted `apps/web/src/hooks/usePopover.ts`), `VideoTrackColorPicker.tsx` (`/popover` + `createGridFocus`), `FramePicker.tsx` (`/popover` virtual point anchor).
- [x] Lazy-split `PreannotateConfigForm` inside `apps/web/src/pages/Workbench/shell/AIInspectorPanel.tsx` so cold `WorkbenchPage` and cold `ThreeDWorkbench` carry zero static `@ui-sdk` dependencies while preserving mounted draft state across phase switches.

### Wave 6 · Verification & Documentation

- [x] `pnpm --filter web build`, `pnpm --filter web size`, `pnpm --filter web lint`, `pnpm --filter web test`.
- [x] Verified production bundle static import closures: 0 `@ui-sdk` chunks in cold entry / `/login`, cold `WorkbenchPage` (`/projects/:id/annotate` & `/projects/:id/review`), and cold `ThreeDWorkbench`.
- [x] Updated `CHANGELOG.md` Unreleased section and recorded this `## Outcome`.

## Outcome

### Verification evidence

- `pnpm --filter web build` (`tsc -b && vite build`): exited 0 (5,113 modules transformed).
- `pnpm --filter web size`: exited 0 (`[size-limit] ✓ all bundles within budget`).
- `pnpm --filter web lint` (`eslint .`, `check-tw-tokens.mjs`, `check-filter-ownership.mjs`): exited 0 (0 errors; 26/26 filter ownership surfaces verified after updating `OfflineQueueDrawerContent.tsx`).
- `pnpm --filter web test` (`vitest run`): exited 0 — **711 / 711 test files passed (7,543 / 7,543 tests passed)**.
- `git diff --check`: exited 0.

### Cold-path bundle isolation proof

Static `import` closure inspection on `apps/web/dist/assets/*.js` (401 JS chunks, 7 `@ui-sdk` chunks):

| Entry / Route                                                  | Static deps | `@ui-sdk` hits | Status                          |
| -------------------------------------------------------------- | ----------: | -------------: | ------------------------------- |
| Cold entry & Auth routes (`index-*.js`)                        |           2 |          **0** | Clean                           |
| Cold Workbench (`WorkbenchPage-*.js`, `/annotate` & `/review`) |          77 |          **0** | Clean                           |
| Cold 3D Workbench (`ThreeDWorkbench-*.js`)                     |          82 |          **0** | Clean                           |
| Lazy authenticated shell (`AppShell-*.js`)                     |          47 |              4 | Expected (post-auth lazy chunk) |

### Scope notes & deferred items

- Working Radix / `shadcn/ui` primitives (`Modal`, `Dialog`, `AlertDialog`, `Sheet`, `Tabs`, `Popover`, `Tooltip`, `Switch`, `FilterPanel`) were intentionally preserved per maintainer direction while observing upstream `ui-sdk` / `shadcn` convergence.
- Deleted obsolete hand-rolled helpers: `apps/web/src/components/ui/TabRow.tsx` and `apps/web/src/hooks/usePopover.ts`.
- Low-priority items deferred to follow-up: `AttributeOptionsEditor.tsx` (`/token-input`), remaining secondary radio/checkbox card pickers (`Step1DataTypeAndTools`, `Step6Members`, `BulkReassignModal`, `DatasetsSection`, `PrefillFromBackendDialog`, `SampleEvaluationGallery`, `TrainingStudyPanel`), and `ProjectFilterPanel.tsx`.
- Live browser interactive QA was not executed in this automated pass; all verification above reflects local build, bundle analysis, lint, and Vitest jsdom runs.
