# Primary Dev Storage Guard Run Ledger

## 2026-12-22 — Initial Promotion, Implementation & Host Takeover

### Pre-repair live baseline (read-only audit)

- Checkout: `/home/hehao/orca/workspaces/ai-annotation-platform/dev`
- DB probe (`apps/api/.venv/bin/python scripts/ops/primary_dev_db_probe.py`): `ok=true`, `database_name=annotation`, `location_id=4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7`, `endpoint=172.17.0.1:9000`, `use_ssl=false`, `config_revision=1`, `gate=active/rev=1`, 9/9 `purpose_bindings` active (`generation=1`), 76 tasks (`7` `task_originals`, `69` `dataset_items`).
- Installed wrapper `--check` before repair exited `1` with exact predicted findings:
  - `identity_drift`: `aap-development-assets-source.service` (`ASSETS_SOURCE_S3_ENDPOINT` & `ASSETS_SOURCE_S3_PUBLIC_ENDPOINT` set to `http://127.0.0.1:9000` in `~/.local/state/ai-annotation-platform/development-runtime/assets-source/server.env`)
  - `identity_drift`: running `celery-*` containers missing `ML_BACKEND_STORAGE_HOST=172.26.1.23:9000`
  - `dependency_unavailable`: `RestartPolicy=no` on `postgres`, `redis`, `minio`, and all 9 `celery-*` containers
  - `yoao-lan-api-bridge.socket` and `yoao-lan-registry-bridge.socket` in `failed` state (lacked `FreeBind=yes`)

### Host takeover & live verification

1. `--install-host-guard`: upgraded `~/.local/lib/ai-annotation-platform/`, `~/.local/bin/ai-annotation-platform-dev-restart` (`guard_version=2026.12.22.1`), installed `FreeBind=yes` on all 4 `yoao-*-bridge.socket` units, updated `~/.local/state/ai-annotation-platform/development-runtime/infra.yml` with `restart: "unless-stopped"`, created `0600` `deployment-manifest.json`, and updated `aap-development-restart.service` (`--trigger timer`).
2. `--ensure-channels --json`: `ok=true`, `Linger=yes`, updated `redis`, `minio`, `postgres`, `mailpit` `RestartPolicy` to `unless-stopped` in-place (zero container recreation), recovered `yoao-lan-api-bridge.socket` and `yoao-lan-registry-bridge.socket` to `active`, verified all 4 sockets `http_ready=true` (`200`).
3. `--repair-storage-config`: published generation `20261222T040527Z-9b116a35d7c4`, backed up 10 files, cleaned 6 duplicate storage sources (preserving all secret keys and leaving repo `.env` untouched), installed `zz-storage-guard.conf` drop-ins with `ExecStartPre`, restarted `assets-source -> api -> web`, recreated only the 9 dev worker/beat containers (`postgres`/`redis`/`minio` untouched).
4. Defect caught during live repair receipt inspection: `run_worker_container_readonly_probe` one-liner had Python `SyntaxError` on `if ...: ...; ...` compound statement. Fixed with multiline `build_worker_readonly_probe_script` + compile unit test, re-installed host guard.
5. Post-fix live `--check`: exited `0` (`Storage guard v2026.12.22.1: OK`).
6. Post-fix live `--verify-stock-data --json` (receipt `20261222T040720Z-verify-stock-data.json`):
   - `assets_source_health`: `ok=true` (`200`)
   - All 6 storage workers (`celery-worker`, `celery-worker-maintenance`, `celery-worker-gpu`, `celery-worker-cpu`, `celery-worker-export`, `celery-worker-image-pyramid`): `ok=true`, `fresh_for_generation=true`, `probe="ok"` (in-container `storage_service.client` verified `http://172.17.0.1:9000` + `head_bucket('annotations')`)
   - Accurately returned `unverified` for `verification_samples` and `read_only_api_key_file` (awaiting operator registration of stock sample + `0600` `tasks:read` API key in `deployment-manifest.json`).

### Automated test suites

- `scripts/tests/test_development_restart.py`: 15/15 passed
- `scripts/tests/test_primary_dev_storage_guard.py`: 21/21 passed
- `scripts/tests/test_worktree_children.py`: 3/3 passed
- `apps/api/tests/test_storage_identity.py`: 8/8 passed
- `apps/storage-gateway/tests/test_config.py`: 17/17 passed

### Remaining boundaries (explicitly not substituted by proxy tests)

- True headless host reboot validation for Gate C requires an authorized host reboot window (not simulated by restarting Docker alone).
- Live stock task original & `/minio` browser proxy readback on the primary dev host awaits operator registration of a non-sensitive stock sample and `0600` read-only `tasks:read` API key in `~/.local/state/ai-annotation-platform/development-runtime/deployment-manifest.json`.
- External docs (`YOAO-Labs/YOAO-Docs`: `ops/deploy/development` and `dev/how-to/worktree-environments`) are not checked out in this workspace (`third-party/YOAO-Docs` absent) and require follow-up update in `YOAO-Labs/YOAO-Docs`.

## 2026-12-22 — Live Stock Readback Acceptance, Cold-Boot Hardening & YOAO-Docs Sync

### Gate D live stock readback acceptance (passed)

- Provisioned least-privilege read-only `tasks:read` API key (`name=primary-dev-storage-guard-readonly`, ordinary non-admin `employee` user `qa` / `46edf99d-15ba-4f43-b823-ac972bffcb93`, `scopes=["tasks:read"]`) into `0600` file `~/.local/state/ai-annotation-platform/development-runtime/storage-guard/verify-readonly.key`.
- Registered non-sensitive public stock sample `coco8-legacy-000000000009` (`task_id=71c75af0-cba0-584b-90d9-0277b32b2bcf`, `content_id=7915e67e-cca8-58de-9eb5-a26164769875`, `size_bytes=45073`, `sha256=be0ecc9c...`, `has_storage_ref=false`, `browser_proxy_mode=thumbnail`, `browser_expected_size_bytes=13354`, `browser_expected_sha256=d7e7ae86...`) in `~/.local/state/ai-annotation-platform/development-runtime/deployment-manifest.json`.
- Executed `~/.local/bin/ai-annotation-platform-dev-restart --verify-stock-data --json` (receipt `20261222T044346Z-verify-stock-data.json`, exit code `0`, `ok=true`, `findings=[]`):
  - `assets_source_health`: `ok=true` (`200`)
  - `coco8-legacy-000000000009`: `identity_ok=true`, `original_ok=true` (`45073` bytes SHA-256 verified), `browser_proxy_ok=true` (`http://127.0.0.1:3000/minio/media-cache/.../thumbnail.webp` HTTP `200`, `13354` bytes SHA-256 verified)
  - All 6 storage workers (`celery-worker`, `celery-worker-maintenance`, `celery-worker-gpu`, `celery-worker-cpu`, `celery-worker-export`, `celery-worker-image-pyramid`): `ok=true`, `fresh_for_generation=true`, `probe="ok"`.

### Gate C cold-boot pre-reboot audit & hardening

- Verified `Linger=yes`, `docker.service` / `containerd.service` `enabled`, all 13 primary Compose containers (`postgres`, `redis`, `minio`, `mailpit`, 9 `celery-*`) on `restart=unless-stopped`, all 4 `yoao-*-bridge.socket` units `enabled` in `sockets.target.wants/` with `FreeBind=yes`, and all 3 `aap-development-{assets-source,api,web}.service` units `enabled` in `default.target.wants/`.
- Found and fixed a cold-boot resilience gap: `aap-development-api.service` had `StartLimitIntervalSec=120 / StartLimitBurst=5 / RestartSec=5`, which could hit `start-limit-hit` if Docker/Postgres/MinIO take >25s after a cold boot. Hardened managed `zz-storage-guard.conf` drop-in (`StartLimitIntervalSec=0`, `RestartSec=10s`), reloaded systemd, and passed `systemd-analyze --user verify` with zero warnings.
- Recorded pre-reboot host `boot_id`: `73d17eed-17b2-429a-9b85-cb582cdd845d`. Actual host reboot could not be triggered non-interactively (`sudo -n -l` requires a password; no VM hypervisor installed; rebooting live host would terminate this session). Post-reboot verification command handed off to operator.

### External documentation sync (`third-party/YOAO-Docs`)

- Cloned `https://github.com/YOAO-Labs/YOAO-Docs.git` (`--depth 1`) into `third-party/YOAO-Docs`.
- Updated `third-party/YOAO-Docs/ops/deploy/development.md` (`#development-restart`) and `third-party/YOAO-Docs/dev/how-to/worktree-environments.md`; verified with `git -C third-party/YOAO-Docs diff --check`.
