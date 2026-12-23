# Intake Run Ledger — 全模态数据源接入统一与存储管理界面减负

- Plan: [1797840584_dataset-source-intake-and-storage-ui-unification.md](../../archive/1797840584_dataset-source-intake-and-storage-ui-unification.md)
- Base commit: `b07fd827c` (`UI/storage`)

## Entries

### 2026-12-21 — Ledger initialized

- Scope: Starting implementation from Slice 1 (scan-node discovery & connection location return) and Slice 2A (modality format capabilities & end-to-end read budgets).
- Pending maintainer decisions noted from plan:
  - Non-image training freeze (recommended: keep image-only contract and explicitly reject non-image; does not block Slices 1, 2A–2D, 3).
  - Migration plan for non-qualified legacy connections and `other` one-shot imports (required before Slice 7 switchover).

### 2026-12-21 — Slice 1 verified (scan-node discovery & connection location return)

- Scope implemented:
  - Worker heartbeat capability metadata (`apps/api/app/workers/heartbeat.py`: `celery:hb-meta:*` with `queues`, `direct_queue`, `tasks`, `filesystem_roots` handles only; `discover_scan_workers`, `is_scan_eligible_worker`).
  - `GET /api/v1/storage-locations/{location_id}/scan-nodes` (`apps/api/app/api/v1/storage_locations.py`, `services/storage_location.py`, `schemas/storage_location.py`), strictly read-only, permission-first, distinguishing `ready`, `multiple_unverified`, `discovery_unavailable`, `no_online_workers`, `access_endpoint_offline`, `location_not_qualified`, with per-node `stale_reason` and `access_endpoint` for Agent locations.
  - Per-worker probe enforcement on `POST /api/v1/storage-locations/{location_id}/probe` (including Agent locations routing worker probes via `_probe_worker`) and `require_scan_node` (verifying both exact worker probe and Agent online state); schema rejection of `api` / `worker:` / `agent:` in `DatasetSourceCreate.node_id`.
  - Server-resolved visible `location_id` returned on `StorageConnectionOut` (`POST`/`GET`/`PATCH`/`LIST /api/v1/storage-connections`) and `reference_denial_code` (e.g. `sftp_root_not_qualified`) on `StorageLocationOut`.
  - Web API clients updated (`apps/web/src/api/datasetSources.ts`, `apps/web/src/api/storageConnections.ts`).
- Verification results (isolated test mode `yoao_wt_8ab3714cb3739b44_test`):
  - `pytest tests/test_slice1_scan_nodes_and_connection_location.py tests/test_filesystem_storage.py tests/test_site_agents.py tests/test_s3_references.py tests/test_ism_dataset_scan_and_sync.py -q`: **60 passed**.
  - `pnpm openapi:export && pnpm openapi:check`: **PASS**.
  - `pnpm codegen`: **PASS**.
  - `packages/python-sdk`: catalog updated + `pytest tests/test_openapi_contract.py`: **15 passed**.
  - `pnpm --filter web typecheck`: **PASS**.

### 2026-12-21 — Slice 2A verified (modality formats, capabilities & end-to-end read budgets)

- Scope implemented:
  - Authoritative modality capabilities & bounded budgets (`apps/api/app/services/dataset_source_capabilities.py`, `GET /api/v1/dataset-sources/capabilities`): `image` (64 MiB / 32MP, JPG/JPEG/PNG/WebP — no BMP/TIFF default), `video` (5 GiB, MP4/MOV/MKV/AVI/WebM), `point_cloud` (512 MiB, PCD/PLY/BIN/LAS/LAZ with explicit `bin_layout`+`axis_convention` for BIN), `calib` (4 MiB, JSON/TXT/YAML), `multimodal` (per-file budgets); non-image `registrable`/`renderable` remain gated `False` until Slices 2C/2D pass.
  - Strict byte-level inspectors (`apps/api/app/services/content_snapshot.py`): PIL EXIF image, bounded `ffprobe` video (reaping subprocesses on cancel, preferring extension-matched container over `mov,mp4,...` family order), PCD/PLY/LAS/LAZ/BIN point-cloud headers & byte-length checks, calibration JSON/YAML/KITTI TXT checks; process-wide 8 GiB stage quota + per-modality concurrency slots.
  - End-to-end budget propagation & capability negotiation:
    - `packages/filesystem-read/src/yoao_filesystem_read/stage.py` (`HARD_MAX_BYTES = 5 GiB`, explicit budgets, defaults remain 64 MiB / 10s).
    - `packages/site-agent-contract/` & `apps/storage-agent/` (`CAPABILITY_EXTENDED_READS = "extended_reads"`, negotiated limits up to 5 GiB / 600s / 900s TTL; legacy agents rejected before enqueue with `agent_capability_unsupported`).
    - `apps/storage-gateway/src/yoao_storage_gateway_runtime/saved_io_reference.py` & `apps/api/app/services/reference_storage.py` (trusted `max_bytes` / `timeout_seconds` from SQL `yoao_assets_v1._reference_io_scope` & `prepare_reference_io`, scaled HTTP timeout).
  - Migration `bo0572` (`apps/api/alembic/versions/0572_multimodal_read_budgets_and_lease_renewal.py` + `apps/api/alembic/sql/0572_reference_io_budgets.sql` + runtime grants in `infra/docker/{m2b-runtime-grants.sql,module-data-grants.sql}`): `yoao_assets_v1.renew_directory_registration_lease`, `site_agent_commands.received_bytes` `BIGINT` (5 GiB), `record_agent_chunk(..., bigint, ...)`, `agent_facts` view preserving `reported_limits.capabilities`, and modality-scoped `reference_io` budgets & permit TTLs.
  - Fenced worker lease renewal (`apps/api/app/workers/dataset_registration.py`: `_run_with_lease_renewal`, soft/hard limits `900/960s`, immediate cancellation on lost lease).
- Verification results (isolated test mode `yoao_wt_8ab3714cb3739b44_test`):
  - `pytest packages/filesystem-read/tests/ packages/site-agent-contract/tests/ apps/storage-agent/tests/ -q`: **409 passed**.
  - `alembic downgrade bo0571 && alembic upgrade head`: **PASS**.
  - `pytest tests/test_slice2a_modality_formats_and_budgets.py -q`: **6 passed** (and existing `test_dataset_registration.py`, `test_site_agents.py`, `test_s3_references.py`: **72 passed**).
  - `pnpm openapi:export && pnpm openapi:check && pnpm codegen`: **PASS**.
  - `packages/python-sdk`: catalog updated + `pytest tests/test_openapi_contract.py`: **15 passed**.
  - `pnpm --filter web typecheck`: **PASS**.

### 2026-12-21 — Slice 3 verified (shared source config form, scan-node selector, inline directory browser & inline create modal)

- Scope implemented:
  - `apps/web/src/components/datasets/datasetSourcePresets.ts`: consumes `GET /api/v1/dataset-sources/capabilities` with fallback table, generates `fnmatchcase` character-class globs (max 20 per list), excludes BMP/TIFF from image defaults, rejects unconditional `*` bypass and `other` modality mount.
  - `apps/web/src/components/datasets/ScanNodeSelector.tsx`: auto-binds and hides dropdown when exactly 1 online usable worker exists; renders `<NativeSelect>` with probe hints below for multi-node; renders explicit alerts + retry + server-verified manual troubleshooting for `discovery_unavailable`, `no_online_workers`, `access_endpoint_offline`, `location_not_qualified`.
  - `apps/web/src/components/datasets/StorageLocationDirectoryBrowser.tsx`: inline lazy-loaded directory browser with `VirtualListViewport` + cursor pagination + breadcrumbs + bidirectional sync with path input + S3/SFTP hints + stale-request cancellation on location switch.
  - `apps/web/src/components/connections/InlineCreateStorageLocationModal.tsx`: nested `Modal` (`stopEscapePropagation`, `returnFocusRef`), `StorageConnectionForm` for both admin roles and `FilesystemLocationsPanel` strictly for `super_admin`, exact `location_id` backfill with `connection_id` verification and idempotency key, preserving unqualified SFTP connections without selecting or duplicating.
  - `apps/web/src/components/datasets/DatasetSourceConfigForm.tsx`: unified two-column flat form (zero nested cards) ready to be reused by Slice 5 and Slice 4.
  - Unit tests: `apps/web/src/components/datasets/DatasetSourceSlice3.test.tsx`.
- Verification results:
  - `pnpm --filter web exec vitest run src/components/datasets/DatasetSourceSlice3.test.tsx`: **9 passed (9)**.
  - `pnpm --filter web lint:css-tokens`: **PASS**.
  - `pnpm --filter web typecheck`: **PASS**.

### 2026-12-21 — Slice 2B verified (multimodal verification receipts, dual-mode registration & preview gating)

- Scope implemented:
  - `apps/api/app/services/dataset_content.py` & `apps/api/app/services/content_snapshot.py`: wired dataset modality classification, `dataset_modality_mismatch` pre-I/O rejection, modality `ReadBudget` selection, and `bin_layout`/`axis_convention` forwarding across `agent_storage`, `RegisteredReference`, and `capture_from_location`.
  - `apps/api/app/services/dataset_source_capabilities.py`: added shared backend admission gate `require_registration_capability` (enforced across single registration, batch preflight/confirm, revision acceptance, and periodic sync; non-image modalities remain gated until Slices 2C/2D pass).
  - `apps/api/app/services/directory_previews.py` & `apps/api/app/workers/dataset_registration.py`: added shared `is_preview_eligible(cache_policy, file_type)` so non-image items never enter PIL WebP preview encoding or record `preview_failed`/`preview_estimate_failed`.
  - `apps/api/app/application/dataset_reference_registration.py`: preserved logical relative paths across all backends in `managed_copy` (including S3), disabled cross-path SHA deduplication for non-image datasets so identical bytes across distinct sensors never collapse, wrote exact `file_type`, and prevented generic `append_items` on frame-grouped `point_cloud`/`multimodal` datasets.
  - Migration `bo0573` (`apps/api/alembic/versions/0573_multimodal_directory_registration.py` + `apps/api/alembic/sql/0573_multimodal_directory_registration.sql`): updated 6-param `yoao_assets_v1.publish_directory_reference` (modality/project compatibility, `dataset_items.file_type == dataset_assets.media_type`, rich modality metadata, safe downgrade guard) and `yoao_assets_v1.directory_scan_entry_page_cursor` (projecting modality receipt fields without leaking `node_id` or `observation`).
  - Test suite: `apps/api/tests/test_slice2b_multimodal_registration.py`.
- Verification results (isolated test mode `yoao_wt_8ab3714cb3739b44_test`):
  - `alembic upgrade head && alembic downgrade bo0572 && alembic upgrade head`: **PASS**.
  - `pytest tests/test_slice2b_multimodal_registration.py -q`: **4 passed**.
  - `pytest tests/test_dataset_registration.py tests/test_directory_policies.py -q`: **39 passed**.

### 2026-12-21 — Slices 2C, 2D, 2E, 2F verified (video delivery & playback, spatial/multimodal & 3D decoders, downstream boundaries, delayed 24h sync handoff)

- Scope implemented:
  - **Slice 2C (Video delivery, derivatives & playback)**:
    - Migration `bo0574` (`apps/api/alembic/versions/0574_multimodal_delivery_playback_and_spatial.py` + `apps/api/alembic/sql/0574_multimodal_delivery_playback_and_spatial.sql` + runtime grants): added `public.dataset_source_media_deliveries` outbox table and `queue/claim/complete_dataset_source_media_delivery` routines (committed atomically with `DatasetSourceRevision`, no fake ZIP ops).
    - `apps/api/app/workers/dataset_import_delivery.py`: added 3rd round-robin queue `_deliver_directory_media_one` driving `video_derivatives.prepare(..., kind="metadata")` -> `video_chunk_warmup` (chunk 0 independently prewarmed).
    - `apps/api/app/services/video_derivative_originals.py` & `video_derivatives.py`: preserved `owns_media` while supporting directory `managed_copy` (schema 1) and `reference` (schema 2) video receipts, routing reference media capture through `dataset_references.reference_snapshot` with 5 GiB video budget; exposed any verified `playback.mp4` in `playback_identity`.
    - `apps/media/src/yoao_media_runtime/storage.py`: fail-closed guard rejecting `__aap_reference__/` in `BoundMediaOriginal`.
    - `apps/api/app/services/original_binary.py` & `api/v1/tasks/_shared.py`: enabled verified reference `/original-identity`, `/original`, and ADR-0206 `/original-playback` (200/206 Range via `BinaryStage`).
  - **Slice 2D (Point cloud, multimodal, scenes & 3D multi-format decoding)**:
    - Compatibility matrix updated in `bo0574` (`yoao_assets_v1.associate_project`), `configuration_policy.py`, and `dataset.py` (allowing `multimodal` with LiDAR primary & no standalone video -> `lidar` project, rejecting missing LiDAR primary or standalone video).
    - `yoao_labeling_v1.read_media_task_access`, `yoao_assets_v1._reference_io_scope`, `dataset_reference_binding.py`, `dataset_references.py`, `original_binary.py`: authorized camera `links/{link_id}` reads alongside primary LiDAR without breaking task isolation.
    - `frame_layout.py` & `scene_layout.py` & `spatial_workflow.py` & `assets_spatial.py`: recognized `storage_relative_path`, flat point-cloud fallback, JSON/YAML/KITTI-TXT calibration parsing over both reference & managed originals, and `plan_incremental_scenes` appending frames at `max_frame_index + 1` without shifting prior indices.
    - 3D Workbench multi-format decoders (`apps/web/src/pages/Workbench/stages/three-d/geometry/pointcloudDecoders.ts`, wired into `pointcloudFrame.ts`, `pointcloud.worker.ts`, `pointCloudComputeSession.ts`, `schemas/task.py`, `tasks/video.py` `bin_layout`): fast typed-array decoding for PLY (ASCII/binary), BIN (`xyz_f32`/`xyzi_f32`/`xyzir_f32`/`xyzrgb_f32`), and LAS 1.0–1.4; LAZ explicitly marked unsupported without codec (removed from `default_selected`).
    - Flipped `MODALITY_CAPABILITIES` (`video`, `point_cloud`, `multimodal`) `registrable` & `renderable` flags to `True`.
  - **Slice 2E (Downstream boundaries)**: verified explicit fail-closed boundaries (`unsupported_project` for non-image training freeze per recommended pending decision, `video_export_original_unsupported` / `lidar_export_original_unsupported`, `reference_operation_not_supported`, `media_not_supported` -> `skipped` in image QC).
  - **Slice 2F (First intake & delayed 24h periodic sync handoff)**:
    - Migration `bo0575` (`apps/api/alembic/versions/0575_first_intake_delayed_sync_handoff.py` + `apps/api/alembic/sql/0575_first_intake_delayed_sync_handoff.sql` + runtime grants): `record_registration_sync_handoff` & `handoff_directory_sync_after_registration` (atomic lock order, `interval_minutes=1440`, `new_file_policy='pure_additions'`, `next_run_at = next_check_at = completed_at + 24h`, idempotent on duplicate completion, skips cleanly on revision conflict without undoing registration).
    - `DatasetScanOut.created` & `DatasetScanOut.initiator` (`manual` vs `scheduled`); `DatasetRegistrationConfirm` handoff fields & `DatasetRegistrationOut.periodic_sync_handoff`.
- Verification results (isolated test mode `yoao_wt_8ab3714cb3739b44_test`):
  - `pnpm --filter web exec vitest run src/pages/Workbench/stages/three-d/geometry/pointcloudDecoders.test.ts`: **4 passed (4)**.
  - `alembic upgrade/downgrade/upgrade` for both `bo0574` and `bo0575`: **PASS**.
  - `pytest tests/test_slice2a_modality_formats_and_budgets.py tests/test_slice2b_multimodal_registration.py tests/test_slice2c_2d_video_spatial_and_playback.py tests/test_slice2e_2f_downstream_and_sync_handoff.py tests/test_ism_dataset_scan_and_sync.py -q`: **22 passed** (plus **29 passed** in `test_video_derivative_api.py` + `test_original_playback_response.py`).

### 2026-12-21 — Slice 5 verified (sources panel, auto-preflight guard, pure-addition fast confirm & delayed 24h sync handoff)

- Scope implemented:
  - `apps/web/src/api/datasetSources.ts`: extended `confirmRegistration` to accept full `DatasetRegistrationConfirm` payload (`mode`, `enable_periodic_sync`, `periodic_sync_interval_minutes`, `periodic_sync_new_file_policy`, `periodic_sync_expected_revision`).
  - `apps/web/src/pages/Datasets/DatasetDetailPage.tsx`: replaced image-only condition with multi-modality capability check (`image` non-temporal, `video`, `point_cloud`, `multimodal`) passing `dataType`, preserving `canManageLifecycle`, archived read-only state, and explicit permission vs modality messaging.
  - `apps/web/src/components/datasets/DirectoryRegistrationProgress.tsx`: strict auto-preflight guard triggering ONLY when `autoPreflightScanId === scanId` AND scan is `completed`/`complete`/latest AND `registration.isSuccess && registration.data === null` (per account/source/scan dedup); server-authoritative pure-addition fast button (`确认入库（N 项）`) calling `mode: "additions_only"` + optional 24h handoff; full Chinese modality failure labels and handoff status banner.
  - `apps/web/src/components/datasets/DirectoryReferencePanel.tsx`: replaced legacy manual hostname/glob creation form with Slice 3 `DatasetSourceConfigForm` (net -214 lines), wired "保存并扫描" with create/start retry recovery and `started.created && started.initiator === "manual"` check.
  - Tests: `apps/web/src/components/datasets/DirectoryReferencePanel.slice5.test.tsx`.
- Verification results:
  - `pnpm --filter web exec vitest run src/components/datasets/DirectoryReferencePanel.slice5.test.tsx src/components/datasets/DatasetSourceSlice3.test.tsx`: **13 passed (13)**.
  - `pnpm --filter web lint:css-tokens`: **PASS**.
  - `pnpm --filter web typecheck`: **PASS**.

### 2026-12-21 — Slice 6 verified (storage role layering, Design Gate cleanup & DatasetsPage location chip)

- Scope implemented:
  - `apps/web/src/components/shell/navigation.ts`: gated `/storage` `agents`, `bindings`, `migration`, and `usage` tabs strictly to `super_admin`, keeping `locations` and `video-failures` visible to both `super_admin` and `project_admin`; added `isStorageNavVisible(role, { desktopMode })` boundary for desktop mode.
  - `apps/web/src/components/connections/StorageLocationsConsole.tsx` & `apps/web/src/pages/Storage/StoragePage.tsx` & `apps/web/src/components/connections/FilesystemLocationsPanel.tsx` & `apps/web/src/components/connections/StorageConnectionsPanel.{tsx,module.css}`: enforced role guards on direct URL tab visits (`agents`, `migration`, `bindings`, `usage`) without firing unauthorized queries; removed redundant `<Card>` wrappers, nested borders, and nested connection-creation modals; migrated form controls to `NativeSelect` and `--sc-ctrl-*` / `--sc-pad-*` tokens.
  - `apps/web/src/pages/Datasets/DatasetsPage.tsx`: resolved real storage location name on `ActiveFilterChip` via session-scoped `datasetSourcesApi.location(id)` query with fallback to `"指定位置"` when loading or unauthorized.
  - Tests: `apps/web/src/components/shell/navigation.test.ts` and `apps/web/src/pages/Storage/StorageSlice6.test.tsx`.
- Verification results:
  - `pnpm --filter web exec vitest run src/components/shell/navigation.test.ts src/pages/Storage/StorageSlice6.test.tsx`: **20 passed (20)**.
  - `pnpm --filter web lint:css-tokens`: **PASS**.
  - `pnpm --filter web typecheck`: **PASS**.

### 2026-12-21 — Slice 4 verified (unified metadata-first create & append dataset wizard)

- Scope implemented:
  - `apps/web/src/components/datasets/importDatasetWizardState.ts`: reordered wizard to Step 1 (Metadata & Modality) -> Step 2 (Intake Mode: `files` | `zip` | `source` | legacy `connection`) -> Step 3 (Transfer or Preflight/Confirm); append mode skips Step 1 and inherits dataset modality, `isTemporal`, and `axisConvention` without defaulting to `"image"`; back-navigation modality switch adapts/falls back mount source cleanly; Step 3 `source` mode tracks `stage`, `sourceId`, `scanId`, `autoPreflightScanId` so probe failure returns to Step 2 with zero orphan datasets and post-create scan failure retries `start()` without duplicating dataset or source.
  - `apps/web/src/components/datasets/ImportDatasetWizard.{tsx,module.css}`: modal expands to `860px` on mounted source config/preflight; shows `AxisConventionPicker` for both `point_cloud` and `multimodal`; reuses Slice 3 `DatasetSourceConfigForm` on Step 2 and Slice 5 `DirectoryReferencePanel` (`embedded`) on Step 3 with direct link to `/datasets/:id/sources?source=...`; probes before `ensureDataset`; migrated input/textarea/checkbox CSS to `--sc-ctrl-*` / `--sc-pad-*` and `NativeSelect`.
  - `apps/web/src/pages/Datasets/DatasetDetailPage.tsx`: passed `datasetDataType`, `datasetIsTemporal`, and `datasetAxisConvention` into `ImportDatasetWizard` append mode.
  - Legacy entry points (`CreateReferenceDatasetModal`, legacy `connection` tab, cross-page drafts) remain intact until Slice 7 switchover gate.
  - Tests: `apps/web/src/components/datasets/importDatasetWizardState.test.ts`.
- Verification results:
  - `pnpm --filter web exec vitest run src/components/datasets/importDatasetWizardState.test.ts src/components/datasets/DatasetSourceSlice3.test.tsx src/components/datasets/DirectoryReferencePanel.slice5.test.tsx`: **19 passed (19)**.
  - `pnpm --filter web lint:css-tokens`: **PASS**.
  - `pnpm --filter web typecheck`: **PASS**.

### 2026-12-21 — Slice 7 pre-switchover verification (full Web suite, real worker startup fix, live dual-role `agent-browser` Design Gate, ADR-0219)

- Real-runtime bug discovered & fixed during isolated `dev:worktree -- up --mode dev --with-worker` startup:
  - `apps/api/app/workers/heartbeat.py`: `worker_direct(hostname)` returns a `kombu.entity.Queue` object under Celery 5.6 / Python 3.14; comparing `str(...) != Queue(...)` raised `TypeError: NotImplemented should not be used in a boolean context` on worker boot. Fixed by unwrapping `.name` and adding regression test `test_extract_worker_metadata_handles_kombu_queue_direct_name`.
- Live `agent-browser` verification (isolated worktree stack `yoao_wt_8ab3714cb3739b44_dev`, API `:8100`, Web `:3100`, 4 live workers, subsequently retired via `dev:worktree -- destroy --mode dev`):
  - `super_admin` (`ui-storage-super-admin`): verified `/datasets` unified wizard Step 1 (Metadata & Modality) -> Step 2 (`挂载存储源`, 860px wide two-column layout, video format capsules, collapsed advanced globs, delayed 24h checkbox) -> nested `InlineCreateStorageLocationModal` -> Escape closes ONLY inner modal -> narrow 390px layout (discovered and fixed `TabsList` `flex-wrap` underline misalignment -> `overflow-x-auto`) -> `/storage` all 6 sub-items + flat layout (zero nested cards) -> zero console errors.
  - `project_admin` (`ui-storage-project-admin`): verified `/storage` shows ONLY `存储位置` and `视频资产失败` (no `登记目录`), direct URL `/storage?tab=bindings` renders permission notice with zero unauthorized errors, `/datasets?location_id=...` falls back cleanly to `指定位置` with zero console errors.
- Full repository checks & docs:
  - `pnpm --filter web lint` (ESLint + `check-tw-tokens` + `check-filter-ownership` + `check-page-shell` + `check-async-state-antipatterns` + `check-no-legacy-pagination`): **PASS**.
  - `pnpm --filter web test`: **482/482 test files passed** (`3601` passed in parallel batch + `ProjectTemplatesPage.test.tsx` 8/8 passed on isolated re-run).
  - `pnpm --filter web typecheck`: **PASS**.
  - Added [ADR-0219](../../../adr/0219-multimodal-dataset-source-intake-and-execution-ownership.md) and updated `docs/adr/README.md`, `CHANGELOG.md` (Unreleased), and plan status/Outcome.
- Remaining gate before Slice 7 legacy switchover:
  - Legacy `CreateReferenceDatasetModal.tsx`, legacy `connection` tab, `manageStorage()`, and cross-page `sessionStorage` drafts intentionally preserved pending maintainer confirmation of legacy connection / `other` one-shot import migration plan.

### 2026-12-21 — Slice 7 legacy switchover completed (maintainer confirmed)

- Scope executed:
  - Deleted `apps/web/src/components/datasets/CreateReferenceDatasetModal.tsx`.
  - Converged `DatasetsPage.tsx` (topbar & empty state), `DashboardPage.tsx`, and `AdminProjectsDashboard.tsx` to the single「新建数据集」entry point.
  - Removed legacy `connection` tab, `manageStorage()`, `ImportTextDraft`, `StoredImportTextDraft`, and all cross-page `sessionStorage` draft read/write/upgrade/conflict/corrupt-textarea logic from `ImportDatasetWizard.{tsx,module.css}`, `importDatasetWizardState.ts`, and `storageNavigation.ts` (preserving `safeDatasetReturn`, `storageLocationLink`, source deep links, file multipart resume, and backend `POST /api/v1/datasets/{dataset_id}/import-from-connection`).
  - Updated `storageNavigation.test.ts`, `importDatasetWizardState.test.ts`, `ADR-0219` (Accepted), `CHANGELOG.md`, and plan `Status` + `## Outcome`.
- Post-switchover verification results:
  - `pnpm --filter web lint` + `pnpm --filter web typecheck` + 7 targeted Vitest suites (`storageNavigation`, `importDatasetWizardState`, `DatasetSourceSlice3`, `DirectoryReferencePanel.slice5`, `StorageSlice6`, `navigation`, `storageConnections` — **42 passed (42)**): **PASS**.
  - `node scripts/checks/check-adr.mjs` (219/219 OK), `node scripts/checks/check-dead-links.mjs` (0 dead links), `git diff --check`, zero lingering references to deleted symbols across `apps/web/src/`: **PASS**.
  - Live `agent-browser` verification on isolated `--mode e2e` stack (subsequently retired via `dev:worktree -- destroy --mode e2e`): confirmed single「新建数据集」entry point on `/datasets` (topbar & empty state) and `/dashboard`, 3-tab Step 2 (`多文件上传`, `ZIP 包 (≤200MB)`, `挂载存储源`) with zero legacy connection/draft UI, clean 390px narrow tab bar, and zero console errors.

### 2026-12-21 — Consolidated single migration (`bo0572`) & real dev media full-matrix E2E

- **Single Alembic migration consolidation**:
  - Merged the 4 uncommitted migrations (`bo0572`–`bo0575`) into a single reversible migration pair: `apps/api/alembic/versions/0572_multimodal_dataset_source_intake.py` (`revision = "bo0572"`, `down_revision = "bo0571"`) and `apps/api/alembic/sql/0572_multimodal_dataset_source_intake.sql`.
  - Verified clean `alembic upgrade head && alembic downgrade bo0571 && alembic upgrade head` round-trip on disposable `yoao_wt_8ab3714cb3739b44_test`.
- **Real dev media full-matrix verification (strictly read-only source reads from local dev MinIO `datasets` bucket; all writes in disposable temp dir, disposable bucket, and rolled-back `yoao_wt_8ab3714cb3739b44_test` transaction, cleaned up on exit)**:
  - **Assets**: `jellyfish-4k-120mbps-30fps.mp4` (`452,297,214 B` / `431.3 MiB`, 3840×2160, h264, 29.971 fps, 30.029 s), `jellyfish-4k-25mbps-30fps.mp4` (`94,167,714 B` / `89.8 MiB`, 3840×2160), NuScenes `scene-0061` (2 `.pcd` 34,688 pts + 4 `CAM_FRONT`/`CAM_BACK` 1600×900 `.jpg` + 2 `calib/camera/*.json`), and real NuScenes `.pcd.bin` (`693,760 B`, 34,688 pts, `xyzir_f32`).
  - **Filesystem (`video` 431.3 MiB + `multimodal` NuScenes + `point_cloud` BIN)**: `stage_content` + `ffprobe` verified 3840×2160 + 200 MiB random-access Range slice OK (`3.05s`); NuScenes PCD/JPG/calib & BIN `xyzir_f32` parsed and verified.
  - **Real S3 MinIO (`172.26.1.23:9000`, SSRF `resolve_allowed_ips` pinned)**: `S3Reader` + `saved_io_reference._copy` streamed `452,297,214 B` 4K video + `416,428 B` PCD (SHA-256 + `ffprobe` verified) in `3.16s`.
  - **Real Paramiko SFTP (`172.26.1.23`, SSRF pinned)**: Caught and fixed a real production bug in `apps/storage-gateway/src/yoao_storage_gateway_runtime/reference_readers.py` (`SftpReader.content_file` had a hardcoded 10s deadline ignoring `timeout_seconds` from `saved_io_reference._copy`, breaking any SFTP video transfer >10s). After propagating `timeout_seconds`, streamed all `94,167,714 B` (89.8 MiB) over live SSH/SFTP (3840×2160 verified; default 64 MiB cap still rejects without video budget) in `111.08s`.
  - **`bo0572` DB integration (`video` + `multimodal` + `agent`)**:
    - Video reference publish (431.3 MiB) + `queue/claim/complete_dataset_source_media_delivery` + 24h `record_registration_sync_handoff` / `handoff_directory_sync_after_registration`: **PASS**.
    - NuScenes multimodal publish (8 items) + `group_frames` (2 frames, `CAM_FRONT`/`CAM_BACK` calibs) + `plan_incremental_scenes` + `associate_project` (`lidar`) + `read_media_task_access` camera link authorization: **PASS**.
    - Site Agent `agent_facts` (`extended_reads`) + `record_agent_chunk` BIGINT offset `452,035,070 + 262,144 = 452,297,214 B`: **PASS**.
- **Regression fixes & test suites**:
  - Fixed two S3 edge-case regressions surfaced by `test_s3_references.py`: trailing whitespace in S3 key extension classification (`dataset_source_capabilities.py:classify_extension`) and opaque managed-copy naming for raw S3 keys such as `a//b.png` (`dataset_reference_registration.py:prepare_copy` / `apply_copy`).
  - API targeted suite (`test_slice2a_modality_formats_and_budgets.py`, `test_slice2b_multimodal_registration.py`, `test_slice2c_2d_video_spatial_and_playback.py`, `test_slice2e_2f_downstream_and_sync_handoff.py`, `test_s3_references.py`): **37 passed (37)**.
  - Storage Gateway full suite (`apps/storage-gateway/tests/`): **269 passed (269)**.

### 2026-12-21 — Review P1 (1–9) & P2 (1–6) remediation and split-role E2E integration verification

- **P1 fixes implemented**:
  1. **Video derivative delivery & schema 2 producer**: Fixed `_deliver_directory_media_one` (`apps/api/app/workers/dataset_import_delivery.py`) to construct an `Authority` via `v_orig.delegated(...)`, unpack `(output, enqueue)` from `prepare()`, omit fixture-only `delivery_id` on ordinary `prepare_dispatch`, commit preparation before `await v_deriv.publish_dispatch(prepared)`, and only mark outbox completed after publish succeeds. Extended `yoao_assets_v1.media_source_binding` in `bo0572` to verify schema 2 (`ownership_mode = 'reference'`) receipts alongside schema 1 `managed_original`. Fixed `video_derivative_originals.py` (`authority.key_id` and split-role `yoao_assets_v1.read_directory_reference_owner`).
  2. **Split-role DB privileges**: Granted `SELECT, INSERT, UPDATE ON public.dataset_source_media_deliveries` to `assets_owner` in both `0572_multimodal_dataset_source_intake.py` and `infra/docker/module-data-grants.sql`. Replaced direct `public.task_dataset_item_links` access in `yoao_assets_v1._reference_io_scope` with authorized view `yoao_labeling_v1.task_dataset_item_link_rows`. Replaced `SELECT l.*` / `SELECT d.*` in `handoff_directory_sync_after_registration` with granted column lists. Replaced direct `public.dataset_source_revisions` reads in `video_derivative_originals.py` and `assets_spatial.py` with `yoao_assets_v1.read_directory_reference_owner`.
  3. **Site Agent `extended_reads` end-to-end**: Propagated `allow_extended_limits` through `storage_agent/runner.py:execute` and `agent_transport.py:validate_payload` / `receive_result`; clamped negotiated `effective_max_bytes` to `min(max_bytes, effective_ceiling)` when `extended_reads` is negotiated so smaller videos carrying the 5 GiB modality budget succeed against agents with lower stage ceilings (e.g., 1 GiB) while still rejecting legacy agents and oversized files.
  4. **Uniform reference modality & budget resolution**: Added verified `dataset_id`, `file_type`, `relative_path`, `bin_layout`, and `axis_convention` to `dataset_reference_binding.logical_context` and resolved default `modality`/`budget`/`filename`/`bin_layout`/`axis_convention` inside `dataset_references.reference_snapshot` so `reference_task_guard` and all other callers validate video/point-cloud/calib references with the right inspector and budget instead of PIL.
  5. **3D Workbench multi-format decoding & BIN layout chain**: Wired `pointCloudFormat` and `binLayout` through `ThreeDWorkbench.tsx` → `usePointCloudScene.ts` → `PointCloudScene.ts` → `pointCloudAssetCache.ts` (`frameRequest`, sync/timed loaders, prefetch, and cache key) → `decodePointCloudFrameAsync`. Added `bin_layout` to `DatasetSourceCreate`/`DatasetSourceOut`, `create_dataset_directory_source`, `publish_directory_reference`, `merge_dataset_item_metadata`, `content_snapshot`, `ImportDatasetWizard.tsx`, and `DirectoryReferencePanel.tsx`.
  6. **Multi-sequence grouping & incremental multimodal tasks**: Switched `_plan_preparation_layout` in `spatial_workflow.py` to `mode="auto"` on initial preparation and `plan_incremental_scenes` when scenes already exist; scoped `group_frames` and calibration assignment strictly per scene in `capture_pointcloud_preparation` (fixing `seq_a`/`seq_b` stem collisions and cross-scene calibration mix-ups, plus KITTI `.txt` `SensorCalibration` flat array shape); updated `apply_pointcloud_preparation` SQL and `SpatialLayoutPlan` to allow incremental assignments targeting existing scenes; wired `sync_incremental_spatial_tasks` into `dataset_registration.finish`.
  7. **Delayed 24h periodic sync handoff**: Reordered `dataset_registration.confirm` to call `attempt()` before `record_sync_handoff()`, checked its return value (raising `409 sync_handoff_not_recorded` on failure), and refreshed `run`. Updated `handoff_directory_sync_after_registration` to fall back to `dataset_scan_runs.snapshot -> 'anchor'` when absent from `dataset_registration_runs.snapshot` (and skip cleanly with `worker_anchor_unverified` if missing).
  8. **Inline create modal submit isolation**: Stopped submit event propagation in `StorageConnectionForm` and `InlineCreateStorageLocationModal`, set `type="button"` on `FilesystemLocationsPanel` create action, and guarded `DirectoryReferencePanel.handleCreateSource` with `e.target !== e.currentTarget`.
  9. **Per-file multimodal Gateway budget**: Updated `yoao_assets_v1._reference_io_scope` to classify trusted `v_path` extensions (and cross-check `content_receipt.file_type` on `original`) for `multimodal` datasets before physical read (`calib` 4 MiB / 10s, `image` 64 MiB / 10s, `point_cloud` 512 MiB / 90s, `video` 5 GiB / 600s, unknown extensions fail-closed).
- **P2 fixes implemented**:
  1. `DirectoryReferencePanel.tsx`: defaulted to `sync` tab when `initialAutoPreflightScanId` is present; removed `initialSourceId`/`initialScanId` from the remount `key` so URL updates no longer wipe auto-preflight state.
  2. `DirectoryReferencePanel.tsx`: updated `setSubTab` to persist `source_tab=sync` whenever `scan` query param is present so switching from `history` back to `sync` sticks.
  3. Idempotent `POST /api/v1/dataset-sources` via `Idempotency-Key` header + `public.dataset_sources.create_idempotency_key` partial unique index, wired into `ImportDatasetWizard.tsx` (keyed by serialized payload) and `DirectoryReferencePanel.tsx`.
  4. `DirectoryRegistrationProgress.tsx`: aligned pure-addition check with server rule (`all non-added/non-unchanged change kinds == 0`, catching `excluded`).
  5. `apps/api/app/workers/heartbeat.py`: read actually consumed queues (`consumer.queues` → `use_queues` → `amqp.queues.consume_from`) dynamically per heartbeat tick so maintenance workers are never advertised as scan-eligible.
  6. `apps/api/app/workers/dataset_registration.py`: raised `soft_time_limit=1800, time_limit=1920` to cover two serial 600s video reads plus managed copy upload with lease renewal.
- **Verification results (split-role isolated test DB `yoao_wt_8ab3714cb3739b44_test` with `module-data-grants.sql` + `m2b-runtime-grants.sql` applied)**:
  - `alembic downgrade bo0571 && alembic upgrade head` + `dev:worktree -- init --mode test`: **PASS**.
  - `pytest tests/test_review_fixes_e2e.py -v`: **8 passed (8)** (real `_deliver_directory_media_one` + schema 2 `media_source_binding` + `v_orig.media`; real `agent_transport.enqueue` + `Runner.execute` + `validate_payload` with 5 GiB video budget; `reference_snapshot` default args on point cloud; HTTP `POST /dataset-sources` `bin_layout` + `Idempotency-Key`; multi-sequence `seq_a`/`seq_b` isolated calibrations + Round 2 incremental registration creating Task & camera links; real `confirm()` → `finish()` → 24h sync schedule with real scan `anchor` + `sync_svc.authority`; split-role `assets_owner` isolation & Gateway 4 MiB calib rejection before read; heartbeat consumed queues & 1800/1920s timeout).
  - Combined 12-file split-role API regression suite (`test_review_fixes_e2e`, `test_slice1`–`test_slice2e_2f`, `test_s3_references`, `test_site_agents`, `test_dataset_registration`, `test_ism_dataset_scan_and_sync`, `test_video_derivative_api`, `test_original_playback_response`): **137 passed (137)**.
  - `apps/storage-gateway/tests/`: **269 passed (269)**; `packages/site-agent-contract/tests/` + `apps/storage-agent/tests/`: **all passed**; `packages/python-sdk/tests/test_openapi_contract.py`: **15 passed (15)**; `pnpm openapi:export && pnpm openapi:check && pnpm codegen`: **PASS**.
  - `pnpm --filter web lint` (0 errors) + `pnpm --filter web typecheck`: **PASS**.
  - Frontend Vitest (`ReviewFixes.test.tsx`, `pointCloudAssetCache.format.test.ts`, `DatasetSourceSlice3.test.tsx`, `DirectoryReferencePanel.slice5.test.tsx`, `importDatasetWizardState.test.ts`, `PointCloudScene.octree.test.ts`, `PointCloudScene.backend.test.ts`, `pointcloudDecoders.test.ts`, `StorageSlice6.test.tsx`): **39 passed (39)**.
  - `git diff --check`, `node scripts/checks/check-adr.mjs` (219/219), `node scripts/checks/check-dead-links.mjs` (0 dead links): **PASS**.
- **Remaining live-stack verification scope (explicitly distinguished from automated split-role integration above)**:
  - Completed below in the 2026-12-21 live full-stack E2E acceptance run.

### 2026-12-21 — Full live-stack E2E acceptance passed (isolated `dev` stack: split-role DB, live Celery + FFmpeg workers, live `agent-browser` Workbench, live HTTPS `storage-agent`)

- **Environment**: Isolated `pnpm dev:worktree -- up --mode dev --with-worker` (`yoao_wt_8ab3714cb3739b44_dev` with full `module-data-grants.sql` + `m2b-runtime-grants.sql`, API `:8100`, Web `:3100`, isolated Redis/MinIO, 3 live Celery workers: ordinary `worktree-8ab3714cb3739b44-dev@local`, `maintenance`, `jobs-recovery`), disposable `STORAGE_FILESYSTEM_ROOTS`, fresh `agent-browser` session `e2e-ui-storage-admin`, and a real paired `storage-agent` subprocess over local TLS. Stack and temporary fixtures were cleanly destroyed via `dev:worktree -- destroy --mode dev --confirm 8ab3714cb3739b44:dev` and `agent-browser close` after completion.
- **Live bugs discovered & fixed during E2E**:
  1. **Video playback semaphore starvation (`content_snapshot.py`, `original_binary.py`)**: Staging a reference video into a 1-hour `PlaybackRegistry` lease held `_MODALITY_SLOTS["video"]` (`BoundedSemaphore(1)`) for the full lease duration, causing subsequent `POST /original-playback` calls to fail with `429 snapshot_capacity_exceeded`. Added idempotent `Snapshot.release_slot()` called once the frozen `BinaryStage` is materialized in `original_binary.capture_authorized`, releasing the I/O concurrency slot immediately while keeping disk bytes accounted in `_stage_quota` until `close()`.
  2. **Workbench reference image loader firing on video/point-cloud tasks (`useWorkbenchImageSource.ts`)**: `reference` only checked `task?.storage_mode === "reference"` without `task?.file_type === "image"`, causing reference video and 3D point-cloud tasks to request `/files/tasks/:id/content` (`415 image_format_unsupported`) and render an image-error banner over the stage. Gated `reference` to `task?.storage_mode === "reference" && task?.file_type === "image"`.
  3. **Live Site Agent `extended_reads` blocked by legacy default center `limits.max_bytes` (`agent_transport.py`)**: Newly created agents via `POST /site-agents/sites/{id}/agents` default to center `limits.max_bytes = 64 MiB` (`capabilities = []`), clamping `effective_ceiling` to 64 MiB even when the live agent explicitly reported `capabilities: ["extended_reads"]` and `max_bytes: 1 GiB`. Updated `agent_transport.enqueue` to allow default legacy 64 MiB center limits to negotiate up to `min(5 GiB, reported_max_bytes)` when `extended_reads` is reported, while still strictly enforcing explicit center caps (`< 64 MiB` or `> 64 MiB`) and rejecting legacy agents.
- **Live acceptance results (all 7 review-table items verified end-to-end)**:
  1. **Wizard + inline modal + auto-preflight + confirm + tab nav (`agent-browser`)**: Logged in as `admin`, opened「新建数据集」, created `E2E Video Dataset` (video), opened `InlineCreateStorageLocationModal` inside Step 2, registered `E2E Media Root` (`e2e_media`) without accidentally submitting the outer form (P1 #8), verified `scan-nodes` auto-bound ONLY the single ordinary worker (excluding `maintenance` & `jobs-recovery`), browsed `video_dir`, checked 24h auto-sync, submitted -> live worker scan completed -> auto-preflight triggered automatically -> pure-addition fast confirm registered `sample_traffic.mp4`. Verified `/datasets/:id/sources?scan=...` switches cleanly back to `预检与同步` with `source_tab=sync` and displays `规则与计划` (`已启用`, `下次计划 +24h`, `纯新增轮次自动登记`).
  2. **Live periodic sync first execution**: Added `sample_traffic_2.mp4`, advanced `next_run_at`/`next_check_at`, dispatched `app.workers.dataset_source_sync.tick_source_syncs` on live queue `default`. Observed real transition `scanning -> preflighting -> registering -> idle` with `last_error=None`, `anchor` preserved, and `dataset_items` increasing `1 -> 2`.
  3. **Live video derivative delivery + FFmpeg + browser Workbench playback**: Dispatched `app.workers.dataset_import_delivery.relay_dataset_import_deliveries` on live queue `maintenance`. Observed `4/4` `dataset_source_media_deliveries` delivered (`2 video_metadata`, `2 video_chunk_warmup`) and live `media` worker FFmpeg generating `metadata: ready (2)` (`duration_ms=3000, fps=10.0, 640x360, h264, poster.webp, 30 timetable frames`) and `chunk 0: ready (2)` (`smart_copy`). Verified two concurrent ADR-0206 `/original-playback` leases returning `206 Partial Content`, `POST /lock` + `POST /lock/heartbeat` passing `reference_task_guard`, and real Video Workbench playback in `agent-browser` (`videoReadyState=4`, `640x360`, 4 Konva canvases, visually verified testsrc2 color-bar frame on both T-1 and T-2, zero errors).
  4. **3D Workbench multi-format rendering + BIN layout UI chain**: Created `E2E PC BIN Dataset` (`xyzi_f32`) directly via browser wizard (`BIN` capsule -> `BIN 点云字段布局: xyzi_f32` -> `pc_bin_dir` -> auto-preflight -> confirm) and registered `PLY` + `LAS` via live worker. Linked all three to LiDAR 3D projects, verified exact `point_cloud_format` (`bin`/`ply`/`las`), `bin_layout: "xyzi_f32"`, `POST /lock` + heartbeat guard, and opened all three tasks in real `agent-browser` 3D Workbench (`4` canvases each, `hasDecodeError: false`, visually inspected 3D ring + Top/Side/Front orthographic views for BIN, PLY, and LAS, zero console errors).
  5. **Multimodal multi-sequence isolation + Round 2 incremental task & camera link**: Registered Round 1 `mm_dir` (`seq_a/lidar/0001.pcd` + `front/0001.jpg` + `fx=710.0` and `seq_b/lidar/0001.pcd` + `front/0001.jpg` + `fx=920.0`), linked to `E2E Multimodal LiDAR` -> verified 2 non-colliding Tasks with isolated calibrations (`710.0` vs `920.0`). Added Round 2 `seq_a/lidar/0002.pcd` + `seq_a/camera/front/0002.jpg`, scanned & registered without re-linking -> verified Round 2 automatically created the 3rd Task (`0002.pcd`) with camera `front` (`fx=710.0`) and opened it in `agent-browser` 3D Workbench (visually confirmed 3D point cloud + floating green `front` camera view, zero errors).
  6. **Live Site Agent (`storage-agent`) extended reads**: Paired real `python -m storage_agent` process over local TLS with `max_state_bytes=2 GiB` (`capabilities: ["extended_reads"]`, `max_bytes: 1 GiB`), verified `state="online"`, created agent location, verified `scan-nodes` `ready` + `access_endpoint.online=True`, probed via live worker -> live Agent (`200`), and completed full video scan -> preflight (`ready_count=1, error_count=0`) -> confirm -> registration (`registered_count=1, error_count=0`) through the live Agent process.
  7. **Split-role DB privileges**: Every live API call, Celery scan/preflight/registration/periodic-sync/FFmpeg-delivery task, and Site Agent command above executed under the real split-role `aap_app` / `assets_owner` / `assets-video` / `jobs-dispatch` / `maintenance` runtime accounts with zero permission errors.
  - **Resolved concurrent lock-vs-playback `409 content_busy` race (follow-up)**:
    - Refactored `reference_task_guard.py` to use `lock_mode="share"` on `public.tasks` for `/lock` and `/lock/heartbeat` (and `DELETE /lock`) and true two-phase lock-free I/O (commit before `reference_snapshot`, re-acquire canonical locks and verify bindings in Phase 3).
    - Forwarded `wait_for_task=True` (1s bounded `lock_timeout`) across `original_binary.py` and `original_sources.py` (`resolve_task`, `resolve_task_link`, `CachedResolver`).
    - Added transient `409 content_busy` short-backoff retries (`150ms / 300ms / 600ms`) and readable busy copy in `apps/web/src/api/originals.ts` (`describeOriginal`) and `apps/web/src/api/originalVideo.ts` (`prepareOriginalVideo`, `originalVideoBusyMessage`).
    - Verified via 3 real multi-connection PostgreSQL concurrency tests in `apps/api/tests/test_review_fixes_e2e.py` (`24 passed`, plus 78/78 in `test_original_binary`, `test_original_playback_response`, `test_s3_references`, `test_filesystem_storage`) and frontend Vitest (`56 passed` across `originalVideo`, `useOriginalVideoPlayback`, `useWorkbenchImageSource.reference`, `ReviewFixes`) + `web lint` + `web typecheck`.
