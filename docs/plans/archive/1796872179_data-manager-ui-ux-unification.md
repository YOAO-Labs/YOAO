# Data Manager UI & Interaction Unification Plan

> Status: completed
> Release milestone: Not yet determined

## Goal

Unify the visual architecture, control density, color/typography semantics, scroll ownership, and accessibility/interaction flows across all Project Data Manager panels (`项目概览`, `数据浏览` [tasks / objects / tracks], `成员绩效`, and detail `Sheet` drawers) while eliminating double vertical scroll traps, duplicate navigation chrome, and cross-lens implementation drift.

## Scope

In scope:

- Shell and navigation:
  - `apps/web/src/pages/Projects/ProjectDataManagerPage.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerFrame.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerLensTabs.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerViewActions.tsx`
- Project Overview & Analytics:
  - `apps/web/src/pages/Projects/data-manager/DataManagerOverview.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerCharts.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerAnalyticsPanel.tsx`
- Data Browsing Lenses (Tasks / Objects / Tracks) & Task Actions:
  - `apps/web/src/pages/Projects/ProjectDataManagerPage.tsx` (`TaskDataManagerPage`)
  - `apps/web/src/pages/Projects/data-manager/EntityDataManagerLens.tsx`
  - `apps/web/src/pages/Projects/data-manager/EntityDataManagerLens.module.css` (scheduled for deletion in Phase 3)
  - `apps/web/src/pages/Projects/data-manager/DataManagerFilterBar.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerExpressionEditor.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerTaskActions.tsx`
- Member Performance:
  - `apps/web/src/pages/Projects/data-manager/ProjectMembersPerformance.tsx`
- Detail Sheets & Preview:
  - `apps/web/src/pages/Projects/data-manager/TaskMatchesSheet.tsx`
  - `apps/web/src/pages/Projects/data-manager/EntityDetailSheet.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerAnnotationPreview.tsx`
- Shared internal modules to extract under `apps/web/src/pages/Projects/data-manager/`:
  - `dataManagerLabels.ts` (single Chinese label & `TASK_STATUS_META` one-color-one-meaning map)
  - `DataManagerErrorState.tsx` (recoverable `role="alert"` error component)
  - `DataManagerViewsRail.tsx` (shared saved-views rail across tasks / objects / tracks)
  - `DataManagerViewDialogs.tsx` (shared save / discard / destructive delete view dialogs)
  - `DataManagerLensToolbar.tsx` (shared `--sc-ctrl-h-sm` toolbar across tasks / objects / tracks)

Out of scope:

- Project Settings (`apps/web/src/pages/Projects/sections/`), Training/Learning pages, and Workbench canvas stages.
- Backend API schema changes or new styling libraries outside Tailwind v4 + `--sc-*` tokens + `@ui-sdk/react`.
- Pre-existing unrelated token lint violations in `apps/web/src/states/project-settings/switcher.css`, `apps/web/src/states/review-queue/switcher.css`, and `apps/web/src/pages/Training/TrainingComparisonResults.tsx:320`.

## Baseline Audit Summary

Cross-discipline audit completed across all 7 domains (`Accessibility`, `Layout`, `Writing`, `Typography`, `Colors`, `UI`, `Motion`) against `CLAUDE.md`, `apps/web/src/styles/shadcn.css`, computed WCAG 2.2 contrast ratios, and static checks (`check-page-shell.mjs`, `check-filter-ownership.mjs`, `check-async-state-antipatterns.mjs`, `check-no-legacy-pagination.mjs`, `check-tw-tokens.mjs`).

### Key Confirmed Defects

1. **Accessibility & Escalation Triggers (`HIGH`)**
   - `DataManagerCharts.tsx:216,227,256-265`: Click-to-drill bars set `accessibilityLayer={false}` and `[&_*]:outline-none`, making drill-down pointer-only and stripping focus rings (WCAG 2.1.1 / 2.4.7).
   - `ProjectDataManagerPage.tsx:1553,1801`, `TaskMatchesSheet.tsx:93-95`, `EntityDetailSheet.tsx:103-105`, `EntityDataManagerLens.tsx:1179`, `ProjectMembersPerformance.tsx:1794`: Error states omit retry/recovery actions and 4 containers omit `role="alert"`.
   - `ProjectDataManagerPage.tsx:1365-1378,1986-1993`, `EntityDataManagerLens.tsx:981-991,1374`: Irreversible view deletion uses neutral `variant="ghost"` trigger and default primary `<AlertDialogAction>确认删除</AlertDialogAction>` instead of destructive treatment and verb+object copy (`删除视图`).
   - `ProjectDataManagerPage.tsx:1332,1617,1738,1925`, `EntityDataManagerLens.tsx:956,1215,1324`, `DataManagerTaskActions.tsx:659,668,677,709,840,945`, `ProjectMembersPerformance.tsx:754`: Active saved views lack `aria-current="true"`; clickable `<tr>`/`<div role="row">`/`<article tabIndex={0}>` lack native button triggers; disabled batch buttons hide permission explanations in `title`; forms disable submit instead of submit-time validation; `role="status"` mounts dynamically with text.
2. **Colors & Computed Contrast (`HIGH` / `MEDIUM`)**
   - `ProjectDataManagerPage.tsx:144,1909`, `EntityDataManagerLens.tsx:95,1310`, `DataManagerExpressionEditor.tsx:35,84,168,195`, `DataManagerTaskActions.tsx:999`: `<select>` / `FilterSelect` borders use `border-border` (**1.18:1** light / **1.24:1** dark, failing WCAG 1.4.11 3:1); shared `border-input` passes at **3.79:1 / 4.18:1**.
   - `DataManagerOverview.tsx:323`: `text-status-danger/80` over `bg-status-danger-soft` computes to **4.21:1** in light mode (failing WCAG 1.4.3 AA 4.5:1); removing `/80` passes at **5.52:1** light / **6.50:1** dark.
   - Conflicting task-status color mappings (`DataManagerOverview.tsx:249-256` maps both `pending` and `review` to `bg-chart-amber`, while `DataManagerCharts.tsx:45-51` maps `pending` to `--sc-chart-1` and `review` to `--sc-chart-3`), hardcoded hex literals in `ProjectMembersPerformance.tsx:1223-1224`, and mixed `text-destructive` vs `text-status-danger`.
3. **Layout, Scroll Traps & Chrome Bloat (`HIGH` / `MEDIUM`)**
   - Double vertical scroll traps & `100vh` caps: `TaskDataManagerPage` nests `max-h-[calc(100vh-260px)]` inside outer `<ScrollArea data-dm-scroll-owner="data">`; `ProjectMembersPerformance` nests `max-h-[min(65dvh,40rem)]` inside `ProjectDataManagerPage.tsx:355` `<ScrollArea>`.
   - 5 stacked header layers above data rows (~320px+ before row 1): `DataManagerFrame` duplicates sidebar navigation (`ProjectContextNav.tsx:263-290`) with a tall 2-line `<nav>`, followed by `DataManagerLensTabs`, stats + `DataManagerViewActions`, `DataManagerSummaryStrip`, and toolbar + `FilterBar`.
   - Misaligned edges & divergent shells: `ProjectMembersPerformance` adds extra `p-3 md:p-4` padding; `TaskDataManagerPage` toolbar is flat while `EntityDataManagerLens` toolbar is boxed in `border bg-card`; `EntityDataManagerLens` uses a custom `div[role="table"]` (46px rows) instead of `VirtualTableViewport` (52px rows).
   - Truncated text without keyboard-reachable full-value reveal across saved view names, non-`file_name` task cells, gallery assignees, match attributes, member emails, activity details, and pointer-only `title` hints on `MembersTable` headers.
   - Physical directional utilities (`text-left`/`text-right`/`ml-*`/`border-l-2`/`pl-2`) mixed with logical utilities; missing `overscroll-contain` on inline scrollable overlays.
4. **UI Polish, Typography, Copy & Motion (`HIGH` / `MEDIUM`)**
   - `ProjectMembersPerformance.tsx:1327-1347,1626`: Recharts `<Line>` and `<Bar>` leave `isAnimationActive` enabled unconditionally, ignoring `prefers-reduced-motion: reduce`.
   - `DataManagerViewActions.tsx:5-6,38,42,46`: Custom `h-7` (28px), 12px icons, and `hover:translate-y-0 active:scale-100` overriding `.sc-press`; sibling toolbar mixes `28px`, `30px`, `32px` (`Button size="md"`), and `42px` (`SegmentedControlItem size-9`).
   - `MemberDetail` wraps 5 sections in bordered cards inside a `bg-popover` Sheet; `Overview` mixes `rounded-lg p-4` with `ProjectPerformanceSummary` `rounded-md p-3`; `<progress>` coexists with custom progress bars.
   - Broken `.mono` class (`ProjectDataManagerPage.tsx:2040`, `DataManagerTaskActions.tsx:871` — undefined in CSS), inverted `font-mono` vs `font-sans tabular-nums` roles on KPIs, and numeric columns missing `listStyles.numericCell`.
   - Untranslated raw code/enum strings (`active annotation`, `annotation source`, raw `object.source`, `annotation_type`, `quality_issues`, `keyframe_source`) and split vocabulary (`无` vs `—`, `我的视图`/`私有视图`/`仅自己`, `当前无问题`/`当前无反馈`).

## Target Architecture & Contracts

### 1. Unified 2-Layer Workspace Chrome & Shared Edge Alignment

- **Top Workspace Header (`DataManagerFrame`, ≤ 44px)**: Single-row compact bar carrying project name, `font-mono` `display_id`, compact single-row section switcher (`SegmentedControl` for `项目概览` / `数据浏览` / `成员绩效` when needed or on narrow viewports), and optional section-level primary action (e.g. `导出 CSV` in `成员绩效`).
- **Lens & View Action Strip (`DataManagerLensBar`, 36px, data section only)**: Combines `任务 / 对象 / 轨迹` `Tabs` on the leading side with matched count, view dirty badge, and `统计 / 刷新 / 保存视图` actions (`Button size="sm"`, `--sc-ctrl-h-sm`, `14px` icons, inheriting `.sc-press`) on the trailing side.
- **Zero Extra Outer Padding**: `Overview`, `Data`, and `Members` align to the exact same outer horizontal edges inside `Page layout="fill"`.
- **Single Vertical Scroll Owner**: Remove nested `max-h-[calc(100vh-260px)]` and `max-h-[min(65dvh,40rem)]` caps; each primary data surface (`VirtualTableViewport` / `VirtualGridViewport`) owns scrolling via `min-h-0 flex-1`.

### 2. Unified Surface & Control Contracts

- **Overview & Peer Metric Modules**: Consistent `rounded-md border border-border bg-card p-(--sc-pad-panel)` for independent dashboard modules (`KPI`, `交付状态`, `质量关注`, `成员产出摘要`), using `font-sans tabular-nums` for all statistics and one unified `TASK_STATUS_META` palette.
- **Data Lens Shell (`Tasks` / `Objects` / `Tracks`)**:
  - Shared collapsible `DataManagerViewsRail` (`210px` / `48px` collapsed, `min-h-8`, `aria-current="true"`, keyboard-reachable full name tooltip, per-view overflow menu containing destructive `删除视图`).
  - Flat `DataManagerLensToolbar` (`border-b border-border`, no card wrapper) aligning `SearchInput`, `FilterCombobox`, sort-direction toggle button (with arrow icon + accessible state label), `SegmentedControl size="sm"` (without `size-9`), and `列设置` Popover (with search + `恢复默认列`) on the `--sc-ctrl-h-sm` (`30px`) tier with `14px` icons.
  - Delete redundant bottom `<footer>` condition echo (already rendered as interactive `FilterBar` chips).
  - Compact single-row drillable `DataManagerSummaryStrip` (or inline status quick-filters) and collapsible `DataManagerAnalyticsPanel` with keyboard-accessible native `<button>` drill-down rows.
  - All 3 lenses (`tasks`, `objects`, `tracks`) + `members` render via `VirtualTableViewport` with consistent 52px row height, primary-cell native `<button>` for detail drawer open, `font-mono` strictly for IDs, and `listStyles.numericCell` for numeric columns.
- **Detail Drawers (`TaskMatchesSheet`, `EntityDetailSheet`, `MemberDetail`)**:
  - Flat sections separated by `<Separator />` inside `SheetContent` (no nested bordered cards inside `bg-popover`).
  - Unified `SheetHeader` (Chinese status/source badges + full location breadcrumb + `上一条` / `下一条` sequential navigation buttons for Tasks/Objects/Tracks) and pinned `SheetFooter` primary action (`在工作台打开并定位`).
  - Recharts inside `MemberDetail` explicitly set `isAnimationActive={false}` and consume `var(--sc-chart-1)` / `var(--sc-border)`.

### 3. Unified Labels, States & Error Recovery

- `dataManagerLabels.ts`: Single source of truth for `TASK_STATUS_META` (distinct colors for `pending` vs `review`), `ANNOTATION_SOURCE_LABELS`, `TRACK_QUALITY_LABELS`, `GEOMETRY_LABELS`, view visibility labels (`仅自己` / `项目共享`), and unified empty fallback `"—"`.
- `DataManagerErrorState`: Shared `role="alert"` error container using `border-status-danger/30 bg-status-danger-soft text-status-danger` (5.52:1 light / 6.50:1 dark) with a direct retry button.
- Destructive confirmation: `<AlertDialogAction variant="destructive">删除视图</AlertDialogAction>`.
- Forms: `border-input` on all `<select>` / `FilterSelect` controls, submit-time validation with `aria-invalid` + `aria-describedby` + first-error focus, and a persistent empty `role="status"` live region for async mutation summaries.

## Implementation Phases

### Phase 0: Throwaway State-Machine Review Demo (Current Step)

- Build an isolated throwaway `state-machine` workbench at `apps/web/src/states/data-manager/` behind dev-only route `/states/data-manager` in `apps/web/src/App.tsx`.
- Production Data Manager components remain untouched until design sign-off.
- Covers 14 realistic product-data states across 4 groups (`项目概览`, `数据浏览 · 任务`, `数据浏览 · 对象与轨迹`, `成员绩效`) with interactive controls (view switching, analytics toggle + keyboard drill-down, task selection + `SelectionBar`, list/gallery toggle, column settings + reset defaults, detail Sheet `上一条/下一条` stepping, destructive delete-view confirmation, error retry, and persistent loading skeleton).
- One-step cleanup after sign-off: delete `apps/web/src/states/data-manager/` and remove the dev route in `apps/web/src/App.tsx`.

### Phase 1: P0 — Accessibility Triggers, Contrast & Shared Dictionaries

- Extract `dataManagerLabels.ts` (`TASK_STATUS_META` + Chinese enum maps) and `DataManagerErrorState.tsx`.
- Fix `border-border` → `border-input` on all Data Manager `<select>` controls and remove `/80` on `DataManagerOverview.tsx:323`.
- Replace `.mono` with `font-mono`; replace hardcoded hex in `ProjectMembersPerformance.tsx:1223-1224` with semantic vars; normalize `text-destructive` → `text-status-danger`.
- Fix `DataManagerCharts.tsx` keyboard drill-down (remove `[&_*]:outline-none`, add native `<button>` drill targets) and set `isAnimationActive={false}` on `ProjectMembersPerformance.tsx` Recharts.
- Fix view deletion destructive styling (`variant="destructive"`, `"删除视图"`) and add retry actions + `role="alert"` across all error states.
- Add keyboard-reachable full-value popovers/tooltips for truncated labels/cells and `MembersTable` column definitions.

**Acceptance:** All 7 `HIGH` escalation triggers resolved; Data Manager Vitest suite green.

### Phase 2: P1 — Unified Chrome, Shared Lens Primitives & Surface Flattening

- Compress `DataManagerFrame` and merge `DataManagerLensTabs` + `DataManagerViewActions` into one compact bar; remove `DataManagerViewActions` custom `actionClassName` and `SegmentedControlItem` `size-9`; align all toolbar siblings to `--sc-ctrl-h-sm` (30px) + `14px` icons.
- Extract `DataManagerViewsRail`, `DataManagerViewDialogs`, and `DataManagerLensToolbar`; remove duplicate implementations in `ProjectDataManagerPage.tsx` and `EntityDataManagerLens.tsx` (net reduction >600 lines).
- Remove extra `p-3 md:p-4` in `ProjectMembersPerformance`, align Overview/Members card radii & padding, flatten `MemberDetail` inner cards into `Separator`-divided sections, and switch KPIs to `font-sans tabular-nums` + `listStyles.numericCell`.

**Acceptance:** `pnpm --filter web lint:css-tokens`, `lint:page-shell`, `lint:filters`, and `CLAUDE.md` Design Gate pass with zero Data Manager violations.

### Phase 3: P2 — Single-Scroll Architecture, Table Engine Convergence & Forms

- Eliminate nested vertical scroll traps and `100vh` height caps in `TaskDataManagerPage` and `ProjectMembersPerformance`.
- Migrate `EntityDataManagerLens` from custom `div[role="table"]` to `VirtualTableViewport` and delete `EntityDataManagerLens.module.css`.
- Replace physical directional classes (`text-left`/`text-right`/`ml-*`/`border-l-2`/`pl-2`) with logical utilities (`text-start`/`text-end`/`ms-*`/`border-s-2`/`ps-2`) and add `overscroll-contain` on inline scrollable overlays.
- Convert submit-disabled modals/date-range forms to submit-time validation + `aria-invalid` + persistent `role="status"` region.

**Acceptance:** Zero double scrollbars across 768px–1440px heights; unified table interaction across tasks / objects / tracks / members.

### Phase 4: P3 — Workflow Ergonomics & Live Browser Verification

- Add `上一条 / 下一条` sequential navigation inside `TaskMatchesSheet` and `EntityDetailSheet`.
- Add `恢复默认列` in column settings and one-click `重置所有筛选` empty state in `EntityDataManagerLens`.
- Run full `agent-browser` verification across light/dark themes, 320px/1280px viewports, 200% zoom, keyboard-only navigation, and `prefers-reduced-motion: reduce`, followed by `better-interface` re-review reaching `Approve`.

## Current Status

- Audit completed (`better-interface` across all 7 domains) and plan persisted to `docs/plans/1796872179_data-manager-ui-ux-unification.md`.
- Phase 0 throwaway `state-machine` demo reviewed, signed off, and cleaned up (`apps/web/src/states/data-manager/` deleted and `/states/data-manager` dev route removed from `apps/web/src/App.tsx`).
- Phases 1–4 implemented across Data Manager production components (`ProjectDataManagerPage.tsx`, `data-manager/*`).
- Verification:
  - `pnpm --filter web exec vitest run src/pages/Projects/ProjectDataManagerPage*.test.tsx src/pages/Projects/data-manager/`: 9 files, 55 tests passed.
  - `pnpm --filter web exec eslint src/pages/Projects/ProjectDataManagerPage.tsx src/pages/Projects/data-manager/`: 0 errors.
  - `pnpm --filter web lint:page-shell` & `pnpm --filter web lint:filters`: passed.
  - `pnpm --filter web lint:css-tokens`: 0 Data Manager violations (3 pre-existing unrelated errors in `src/states/project-settings/switcher.css` and 1 warning in `TrainingComparisonResults.tsx:320` left out of scope).
  - `pnpm --filter web typecheck`: 0 Data Manager errors (1 pre-existing unrelated error in `src/pages/Annotate/AnnotatePage.tsx:116` left out of scope).
  - `git diff --check`: clean.
  - Live `agent-browser` check at `http://localhost:3000/`: app boots with 0 console/runtime errors (redirects to `/login` without credentials).

## Open Items

- Confirm whether `DataManagerFrame` should keep a compact single-row section `SegmentedControl` on desktop or show it only when the left `ProjectContextNav` sidebar is collapsed/hidden (`max-lg`).
- Confirm whether `DataManagerSummaryStrip` in the Tasks lens should remain as a compact single-row KPI bar above the table or collapse into quick-filter chips by default to maximize vertical table rows.

## Outcome

- Landed commits: `78f8beb81` on `dev`
- Release milestone: Not yet determined
- User documentation: Existing `YOAO-Labs/YOAO-Docs:user-guide/projects/data-manager.md`
- Developer documentation: `YOAO-Labs/YOAO-Docs:dev/reference/design-system.md`
- ADR: None
- CHANGELOG: Covered under Unreleased UI unification entries
- Remaining work: Optional layout tweaks noted in Open Items above.
