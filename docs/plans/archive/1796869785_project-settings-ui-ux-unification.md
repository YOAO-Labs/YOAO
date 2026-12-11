# Project Settings UI & Interaction Unification Plan

> Status: implemented (verified locally)
> Release milestone: Not yet determined

## Goal

Unify the visual hierarchy, layout surfaces, accessibility semantics, and state/persistence behavior across all 12 Project Settings panels (`apps/web/src/pages/Projects/ProjectSettingsPage.tsx` and `apps/web/src/pages/Projects/sections/`), eliminating data-loss hazards, misleading error/empty states, and cross-panel fragmentation.

## Scope

In scope:

- Shell and navigation: `ProjectSettingsPage.tsx`, `projectSettingsNavigation.ts`, and the settings subgroup in `ProjectContextNav.tsx`.
- All 12 project settings sections and their companion editors/dialogs:
  - `GeneralSection.tsx`
  - `ProjectReadinessSection.tsx`
  - `ClassesSection.tsx`, `ClassEditor.tsx`, `AttributeSchemaEditor.tsx`, `ToolUnitTabs.tsx`, `PrefillFromBackendDialog.tsx`, `useProjectToolBindings.ts`
  - `MembersSection.tsx`
  - `DatasetsSection.tsx`
  - `BatchesSection.tsx`, `BatchesSection.module.css`, `BatchesKanbanView.tsx`, `BatchAuditLogDrawer.tsx`, `BulkRejectModal.tsx`, `UnbatchedTasksModal.tsx`
  - `MlBackendsSection.tsx`
  - `RenderingConfigSection.tsx`, `RenderingConfigEditor.tsx`
  - `VideoSamplingSection.tsx`
  - `AnnotationGuideSection.tsx`
  - `OwnerSection.tsx`
  - `DangerSection.tsx`
- Shared prerequisites required for acceptance:
  - Reduced-motion backdrop fix in `apps/web/src/styles/motion-overlays.css` (`Modal` backdrop blur interpolation).
  - Shared `useUnsavedSettingsGuard` extraction from `apps/web/src/pages/Settings/useUnsavedSettingsGuard.ts` for in-app section/route leave confirmation.
  - Shared settings primitives (`PanelQueryState`, `SettingsSaveBar`, `SelectableOptionList`, `batchWorkflow.ts`).
  - Targeted backend parity fixes directly required by acceptance (batch per-item audit allowlist for `bulk_batch_approve` / `bulk_batch_reject`, and truthful `AI 完成` progress query alignment where applicable).

Out of scope:

- System Settings (`apps/web/src/pages/Settings/`) visual redesign (only extracting shared `useUnsavedSettingsGuard`).
- Workbench canvas, Data Manager, or Training pages.
- Introducing new styling libraries or diverging from Tailwind v4 `--sc-*` tokens.

## Baseline Audit Summary

Source audit completed across all 7 disciplines (`Accessibility`, `Layout`, `Writing`, `Typography`, `Colors`, `UI`, `Motion`), verified against `CLAUDE.md`, `apps/web/src/styles/shadcn.css`, and static lints (`lint:css-tokens`, `lint:page-shell`, `lint:filters`).

### Key Confirmed Defects

1. **Accessibility & Reduced Motion (`HIGH`)**
   - `motion-overlays.css:95,108-111,280-284` + `Modal.tsx:33,78`: `.sc-dialog-backdrop` still interpolates `backdrop-filter: blur(...)` under `prefers-reduced-motion: reduce`.
   - Unbound field labels & missing programmatic state: `AttributeSchemaEditor.tsx:72,81,90,164,175,189`, `RenderingConfigEditor.tsx:87,105,113-124,143,180,206,267-288`, `DangerSection.tsx:53-60`, `DatasetsSection.tsx:190-195`, `PrefillFromBackendDialog.tsx:189-193,204`, `ToolUnitTabs.tsx:26-60`, `BatchesSection.tsx:565-577`.
   - `BatchesKanbanView.tsx:104-109,270-275`: drag-to-transition has no single-pointer click/tap menu alternative (WCAG 2.5.7).
   - `useProjects.ts:78` + `ProjectReadinessSection.tsx:83`: automatic 5s/30s polling updates checklist content with no pause or refresh control (WCAG 2.2.2).
2. **Colors & Contrast (`HIGH` / `MEDIUM`)**
   - Computed WCAG 2.1 contrast failures on hand-rolled `border-border bg-muted` inputs (`DangerSection.tsx:60`, `VideoSamplingSection.tsx:11,155,175,234`, `MlBackendsSection.tsx:42`): Light `1.18:1` / `1.11:1`, Dark `1.24:1` / `1.06:1` (fails 3:1; shared `Input` `border-input` passes at `3.79:1` / `4.18:1`).
   - `ToolUnitTabs.tsx:48`: selectable inactive tool tabs apply `opacity-50`, dropping text contrast to `2.11:1–3.40:1` (light) and `2.31:1` (dark) (fails 4.5:1).
   - `OwnerSection.tsx:101`: selected candidate indicated solely by `bg-selected` background tint (WCAG 1.4.1).
   - Non-semantic classes (`border-rose-500`, `bg-amber-500`, `accent-violet-500`, `border-amber-500`, `border-status-success`), mismatched `pre_annotated` badge variants across list/Kanban, and `appearance-none` `<select>` without dropdown indicator.
3. **Layout, Reflow & Visual Fragmentation (`HIGH` / `MEDIUM`)**
   - 320px overflow & unreachable actions: `BatchesSection.tsx:613,634-650` (unwrapped 3-button banner), `AnnotationGuideSection.tsx:637-650` (long unbroken filename pushes Delete past scroll edge), `DangerSection.tsx:54` / `OwnerSection.tsx:54,104-108` (missing `wrap-anywhere`), wide tables (`620–1080px`) hiding trailing actions behind `autoHide: "leave"` horizontal scroll.
   - Truncation without keyboard/touch reveal: `BatchesSection.tsx:965-971` (`slice(0, 80)`), `BatchesKanbanView.tsx:287-288`, `UnbatchedTasksModal.tsx:79`, `MembersSection.tsx:93,96`, `DatasetsSection.tsx:91`, `MlBackendsSection.tsx:98,108,420,427`.
   - Surface & heading inconsistency: 7 panels wrapped in shadowed `<Card>`, 1 custom `border-rose-500` card, 4 flat sections; double-padded `RenderingConfigSection`; nested cards in `AttributeSchemaEditor` / `MlBackendsSection` / `UnbatchedTasksModal`; 11 panels skipping `<h2>` to render duplicate `<h3>` titles; mixed `@/components/ui/Button` vs `@/components/shadcn/ui/button`; inline modal footers instead of `Modal.footer`.
4. **Persistence Integrity, Workflows & Copy (`HIGH`)**
   - 5 conflicting save patterns: `ClassesSection` loses drafts on section switch (`key` unmount with `beforeunload`-only guard) and on immediate rename invalidation (`useProjectToolBindings.ts:189`), while renaming unsaved classes 404s; `RenderingConfigSection` / `VideoSamplingSection` retain rejected drafts onscreen as if saved; `VideoSamplingSection` collaboration toggle submits `overlap_frames=1` before editable entry; confirmation modals leave Cancel/Escape active during pending mutations.
   - Missing confirmation/validation on destructive or overwriting actions: `AnnotationGuideSection` image delete, `BatchesKanbanView` drop into `rejected`, `ClassesSection` JSON attribute import, contradictory single vs bulk batch delete copy.
   - Query failures disguised as empty states across `Members`, `Datasets`, `Owner`, `Batches`, `UnbatchedTasksModal`, `PrefillFromBackendDialog`, `MlBackendsSection`.
   - Core management data bugs: 50-dataset hard limit in `DatasetsSection`, non-unique `backendName::model.id` key in `PrefillFromBackendDialog`, uncompleted AI-annotated tasks rendered inside completed bar in `GeneralSection`, omitted bulk approve/reject events in `BatchAuditLogDrawer`.
5. **Typography & Motion (`MEDIUM`)**
   - `AnnotationGuideSection` Markdown prose has no line-length cap (`1480px` shell); mixed ellipses (`...` vs `…`), inconsistent terms (`待审核`/`待审`, `审核员`/`质检员`, raw `project_admin`/`schema`), unlocalized `toLocaleString()`, missing `tabular-nums`.
   - `BatchesSection.module.css:3-20` animates `grid-template-columns` layout on high-frequency row hover; shared `Modal` spring (`680ms`, `scale(0.84)`, `rotateX(-16deg)`) is heavy for routine settings dialogs.

## Target Architecture & Contracts

### 1. Three Visual Archetypes (Flat-First, Design Gate Compliant)

| Archetype                  | Panels                                             | Layout & Surface Contract                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Form Config**         | `General`, `Classes`, `Rendering`, `VideoSampling` | No outer `<Card>`. Uniform full container width matching all sibling sections (`w-full min-w-0` inside `Page`), top hairline `border-t border-border`, subsections via `PageSection` (`<h2>`), single inset, `max-w-2xl` form-field column, labels above + hints below (`aria-describedby`), unified `Input`/`Select`, full-width bottom `SettingsSaveBar`.                                                                                    |
| **B. Resource Management** | `Members`, `Datasets`, `Batches`, `MlBackends`     | `Page layout="fill"` with no outer `<Card>`, uniform full container width. Flat toolbar at `h-(--sc-ctrl-h-sm)` (30px) with unified `text-sm` control typography (`SegmentedControl` + `Button size="sm"`) and `14px` icons, exactly one filled primary CTA (`Button variant="default"`), secondary `outline`/`ghost`. Data surface via `listStyles.surface` / `listStyles.table` and `PanelQueryState`. Centered `Modal` with `Modal.footer`. |
| **C. Status & Risk**       | `Readiness`, `AnnotationGuide`, `Owner`, `Danger`  | No outer `<Card>`, no raw colored outer box, uniform full container width. Flat `PageSection` (`<h2>`) + subtle dividers. `Readiness` uses real `<Link>` rows + manual refresh/pause; `AnnotationGuide` keeps the editor frame full width while capping Markdown prose measure at `max-w-[72ch]`; `Owner` and `Danger` use calm inline explanation + explicit action buttons (`default` / `destructive`).                                      |

For long batch inventories, keep the toolbar and bulk actions outside the scrolling rows. Search by batch name or number and filter by status in both views. Keep the table header visible, window long tables, and contain board scrolling within the panel. Select-all targets matching, actionable batches, including offscreen rows; changing filters clears the selection.
Use the dataset list as the batch-list reference: project actions and counts above the table; view switcher, `SearchInput`, and responsive `FilterPanel` in a single table toolbar. Show bulk results after an operation and rejection feedback on demand.

### Shell Header Contract (`ProjectSettingsPage.tsx`)

- All 12 sections share the exact same outer content width (`Page` standard width, no per-panel outer `max-w-3xl` / `max-w-4xl` / `max-w-5xl` shrink).
- Top-right cross-area quick actions (`审计追溯`, `Data Manager`, `打开标注/审核工作台`) render **only on `section === "general"`**, avoiding repeated header clutter on every sub-panel.
- Fix `Data Manager` action icon in `ProjectSettingsPage.tsx:125` from `Database` to `TableProperties` (matching `Icon.tsx:199` `dataManager: TableProperties` used in `ProjectContextNav.tsx`).

### 2. Three Explicit Persistence Models

1. **Staged Draft + In-App Navigation Guard (`General`, `Classes`, `Rendering`, `VideoSampling`)**
   - Separate `confirmed` (server snapshot) and `draft` state; never clobber dirty draft on background refetch.
   - Stable `SettingsSaveBar` footer: live status region (`未保存更改` / `保存中…` / `已保存` / inline recoverable `role="alert"` with retry), right-aligned `放弃更改` (`outline`) + `保存更改` (`default`).
   - Shared `useUnsavedSettingsGuard` intercepts both `section` switches in `ProjectSettingsPage` and router transitions.
   - Irreversible/cross-task actions (`Classes` persisted rename migration, JSON attribute overwrite) are explicit confirmed actions decoupled from inline blur.
   - The video demo exposes all five applicable tool units, their independent drafts, class inheritance, keypoint skeletons, typed attribute fields, selective model prefill, and JSON import/export. Saving and confirmed historical renames affect only the in-memory review session.
2. **Document Autosave + Durable Failure Recovery (`AnnotationGuide`)**
   - Retain proven debounced autosave, serialized writes, in-memory unconfirmed draft retention, and copyable error retry.
   - Decouple asset deletion into a confirmed dialog showing Markdown references.
3. **Modal Operation Lifecycle (`Members`, `Datasets`, `Batches`, `MlBackends`, `Owner`, `Danger`)**
   - All actions in `Modal.footer` (never scrolling away).
   - While mutation is pending: lock Escape, backdrop dismiss, close button, Cancel button, and form inputs; display pending label and inline modal error on failure (no silent dismiss).
   - Single-choice modals (`Owner`, `Datasets`, `PrefillFromBackendDialog`) share `SelectableOptionList` built on `@ui-sdk/react` `RadioGroup` with visible radio indicator, stable ID keys, and mutually exclusive loading/error/empty states.

## Implementation Phases

### Phase 0: Throwaway Review Demo (Current Step)

- Build an isolated throwaway `state-machine` workbench at `apps/web/src/states/project-settings/` wired behind a dev-only route `/states/project-settings` in `apps/web/src/App.tsx`.
- Production settings panels remain untouched during design review.
- Covers all 3 archetypes and 12 representative product-data states (`form-general`, `form-dirty`, `form-save-error`, `form-classes-tabs`, `list-datasets`, `list-batches`, `list-loading`, `list-error`, `list-empty`, `status-readiness`, `risk-owner-danger`, `doc-guide`) with interactive controls (dirty/discard/retry, searchable 128-dataset pagination modal, Kanban single-pointer menu + reject confirmation, pending modal lock, guide delete confirmation).
- One-step cleanup on sign-off: delete `apps/web/src/states/project-settings/` and remove the single dev route in `apps/web/src/App.tsx`.

### Phase 1: Persistence Integrity, Data Correctness & Reduced-Motion Fixes (P0)

- `apps/web/src/styles/motion-overlays.css`: fix backdrop blur interpolation under `prefers-reduced-motion: reduce`.
- Extract shared `useUnsavedSettingsGuard` and wire into `ProjectSettingsPage.tsx`.
- Introduce shared `SettingsSaveBar`, `PanelQueryState`, `SelectableOptionList`, and `batchWorkflow.ts`.
- Fix `ClassesSection` / `ClassEditor` / `useProjectToolBindings` draft loss, rename 404 on unsaved classes, and JSON import validation/confirmation.
- Fix `RenderingConfigSection` / `VideoSamplingSection` optimistic false-saved state and collaboration setup dead end.
- Fix `GeneralSection` `AI 完成` metric separation and unified save/error state.
- Fix `DatasetsSection` 50-item truncation (paginated searchable picker), `PrefillFromBackendDialog` backend-ID keying and partial capability error handling, `BatchesSection` / `BatchesKanbanView` unified rejection/reverse-transition workflow and delete copy, `BatchAuditLogDrawer` bulk approve/reject feed, and `AnnotationGuideSection` asset delete confirmation.
- Lock pending dismissal across all confirmation modals.

**Acceptance:** Every `HIGH` data-loss, false-empty, and broken-workflow defect has deterministic unit/component test coverage and passes manual reproduction checks.

### Phase 2: Accessibility Semantics & Contrast Compliance

- Bind all labels (`htmlFor`/`id`) and hints (`aria-describedby`) in `AttributeSchemaEditor`, `RenderingConfigEditor` (`<fieldset><legend>`), `DangerSection`, `VideoSamplingSection`, `MlBackendsSection`, `BatchesSection`, `BulkRejectModal`.
- Replace hand-rolled `border-border bg-muted` inputs with shared `Input`/`Select` (`border-input` ≥ 3:1).
- Remove `opacity-50` from `ToolUnitTabs` (replace with accessible status cue) and associate `TabsPanel` properly; migrate `BatchesSection` view switch to `SegmentedControl` or real `TabsPanel`.
- Add single-pointer card action menu to `BatchesKanbanView` (WCAG 2.5.7).
- Add pause/manual refresh control to `ProjectReadinessSection` (WCAG 2.2.2) and convert nav rows to real `<Link>`s.
- Add visible radio indicators in `OwnerSection` / `DatasetsSection` / `PrefillFromBackendDialog` (WCAG 1.4.1).

**Acceptance:** Keyboard-only walkthrough completes every panel without mouse; computed contrast meets WCAG AA (4.5:1 text / 3:1 UI boundaries) in both light and dark themes.

### Phase 3: Visual Skeleton Flattening & Control Convergence

- Remove outer `<Card>` wrappers and custom `border-rose-500` box across the 8 carded panels; remove nested cards (`AttributeSchemaEditor`, `MlBackendsSection`, `UnbatchedTasksModal`) and double `p-4` padding (`RenderingConfigSection`).
- Adopt `PageSection` (`<h2>`) consistently and remove redundant `<h3>` headings duplicating `<h1>`.
- Migrate remaining `@/components/ui/Button` usages in `Projects/sections/` to `@/components/shadcn/ui/button`.
- Move all modal action rows into `Modal.footer`.
- Replace `BatchesSection.module.css` hover `grid-template-columns` animation with stable primary action + overflow menu.
- Replace raw color classes (`border-rose-500`, `bg-amber-500`, `accent-violet-500`, `border-status-success`) with `--sc-*` semantic tokens and share batch status badge mapping.
- Align `ProjectSettingsPage.tsx` shell header: restrict top-right quick-entry buttons to `section === "general"` only, fix `Data Manager` icon (`Database` → `TableProperties`), and remove per-panel outer width overrides (`GeneralSection.tsx:88` `max-w-4xl`) so all 12 panels share identical edges.

**Acceptance:** `pnpm --filter web lint:css-tokens`, `lint:page-shell`, `lint:filters`, and `CLAUDE.md` Design Gate (zero nested cards / redundant container chrome) pass cleanly.

### Phase 4: Narrow-Width Reflow, Typography, Copy & Verification

- Fix 320px wrapping in `BatchesSection` unbatched banner, `AnnotationGuideSection` asset rows, `DangerSection` / `OwnerSection` long names, and table narrow-width action discoverability.
- Provide keyboard/touch-reachable full-text view for truncated batch rejection feedback (`>80` chars), long filenames, emails, and URLs.
- Cap Markdown editor prose width (`max-w-[72ch]`) without constraining toolbar/tables.
- Normalize terminology (`待审核`, `审核员`, no raw `project_admin`/`schema`), Chinese ellipsis (`…`), `Intl.DateTimeFormat("zh-CN")`, and `tabular-nums`.
- Run full live browser verification (`agent-browser`) across light/dark, 320px, 200% zoom, and `prefers-reduced-motion: reduce`.

## Current Status

- Phases 0–4 implemented across all Project Settings panels, shared settings primitives, reduced-motion modal backdrop fix, and batch audit log backend parity.
- `OwnerSection` and `DangerSection` consolidated into `GeneralSection` (`基本信息`), removing two standalone navigation entries while preserving `?section=owner` and `?section=danger` deep-link fallback to `general`.
- Throwaway Phase 0 review demo (`apps/web/src/states/project-settings/` and its dev route) retired after sign-off.

## Resolved Decisions

- Routine settings `Modal` entrance motion kept scoped safely: fixed `backdrop-filter: blur(...)` under `prefers-reduced-motion: reduce` globally in `motion-overlays.css` without altering standard modal spring defaults.
- Desktop-first admin `Input` stays at `text-sm` (`14px`) matching existing web conventions.
- `GeneralSection` adopted the unified staged draft + `SettingsSaveBar` + `useUnsavedSettingsGuard` flow matching the approved demo.

## Outcome

- Landed commits: `fa6473821` on `dev`
- Release milestone: Not yet determined
- User documentation: Existing `YOAO-Labs/YOAO-Docs:user-guide/projects/index.md`
- Developer documentation: `YOAO-Labs/YOAO-Docs:dev/reference/design-system.md`
- ADR: None
- CHANGELOG: Unreleased `Changed` entry added
- Remaining work: None.
