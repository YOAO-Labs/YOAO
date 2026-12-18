# Plugin Installation and Updates Run Ledger (`1797580472_plugin-installation-and-updates`)

Reviewed branch: `deploy/deploy-opt`
Initial implementation range: `6d3ac074f..c76c09ed5`
Active plan: [1797580472_plugin-installation-and-updates.md](../../1797580472_plugin-installation-and-updates.md)
Prior cleanup ledger: [cleanup-run-ledger.md](../1797568504_runtime-governance-cleanup/cleanup-run-ledger.md)

---

## P1 Baseline — Parent Commit (`c76c09ed5`) Truthful Reproduction & Manual Fallback

### 1. Baseline Identity & Isolated Environment

- **Evaluated parent commit**: `c76c09ed5c56b7a5eec898786b1d1a88cf024e97` (`c76c09ed5`; P1 initial commit `4f0eff5ea13736d0464c2c139e5c1b83a6c0ece3`), unmodified source tree.
- **Host & runtime**:
  - OS / kernel: Linux `5.15.0-198-generic` x86_64 (`Ubuntu 22.04.5 LTS`)
  - Python environment: worktree-local `apps/api/.venv` (`CPython 3.14.10`, `pytest 9.0.3`, `YOAO_DISABLE_DOTENV=1` so zero shared `.env` files or everyday development databases were read or contacted)
  - Web test runtime: Node `22.23.1`, `pnpm 10.28.1`, `Vitest 2.1.9` (`jsdom`)
- **Disposable test targets & retirement**:
  - Three ephemeral loopback HTTP mock inference servers bound to `127.0.0.1:0` (anonymous LAN server #1, anonymous LAN server #2, and Bearer-token-protected server requiring `Authorization: Bearer <redacted-test-token>`), serving `GET /health`, `GET /setup` (`yolo11s`, `task="detect"`, `device="cpu"`, `model_version="1.2.3"`), and `POST /predict` (`rectanglelabels=["car"]`, `score=0.95`).
  - All ephemeral HTTP servers were shut down in `finally` blocks immediately after execution; post-run process check confirmed `0` leftover background processes.
  - Sandbox boundary note: `/var/run/docker.sock` is not mounted inside the isolated worker sandbox (`dial unix /var/run/docker.sock: connect: no such file or directory`), so live HTTP `/health` + `/setup` + `/predict` transport, FastAPI ASGI routes (`admin_ml_integrations.router` and `ml_backends.router`) with commit-boundary tracking, `RoutingQuiescenceResult` wire validation, and full React + `apiClient` + `useAuthStore` + `RequireAuth` Vitest flows were executed directly in-process/loopback without touching any shared PostgreSQL instance.

### 2. Why Existing Unit Tests on `c76c09ed5` Missed the Production Failures

- `apps/api/tests/test_inference_address_connect.py` (`6 passed` on `c76c09ed5`): only exercised `inspect_inference_address`, non-super-admin `403` route guards, `422 strict_mode_requires_auth`, and `409 ml_backend_url_conflict` with `SimpleNamespace` stubs. No test executed `connect_inference_service` through registration completion or with `project_id` set.
- `apps/web/src/pages/PluginMarket/ConnectInferenceServiceModal.test.tsx` (`3 passed` on `c76c09ed5`): mocked `adminMlIntegrationsApi.connectService` directly via `vi.spyOn(...).mockResolvedValue(...)`, bypassing `apiClient.silentPost` (`apps/web/src/api/client.ts`), `useAuthStore`, and `<RequireAuth>`.

### 3. Direct P1 Flow Failures Reproduced on Parent Commit `c76c09ed5`

#### A. Address-First Connect + Project Binding Crashes with `HTTP 500` After Partial Commit and Dead-Ends on Retry (`HTTP 409`)

- **Inspect step (`POST /api/v1/admin/ml-integrations/connect/inspect`)**:
  - Under `PLUGIN_SECURITY_PROFILE=lan` and `PLUGIN_LAN_POLICY_ENABLED=true`, submitting `{"address": "127.0.0.1:<ephemeral_port>"}` succeeded with **HTTP `200`** (`status="ready"`, `registration_mode="external_backend"`, `suggested_name="YOLO11s"`, `version="1.2.3"`, `device="cpu"`), issuing `1` `GET /health` and `1` `GET /setup`.
- **Connect + project bind step (`POST /api/v1/admin/ml-integrations/connect` with `project_id`)**:
  - Submitting `{"address": "127.0.0.1:<ephemeral_port>", "project_id": "<project_uuid>"}` failed with **HTTP `500 Internal Server Error`**.
  - Exact exception in [admin_ml_integrations.py](../../../../apps/api/app/api/v1/admin_ml_integrations.py) line 730:
    ```text
    AttributeError: 'MLBackendService' object has no attribute 'set_project_pool_enablement'
    ```
    ([MLBackendService](../../../../apps/api/app/services/ml_backend.py) defines `set_pool_enabled`, whereas `set_project_pool_enablement` only exists on the lower-level `InferenceTopologyData` port.)
  - **Pre-validation & partial-commit defect**: Prior to line 730, `connect_inference_service` had already executed **3 `await db.commit()` calls** (`create_registry` + audit at line 673, `BackendHealthCoordinator.check_health` at line 713, and `topology.patch_pool(..., {"enabled": True})` at line 717), permanently committing `1` `ml_backend_registry` row (`state="connected"`) and `1` enabled singleton `ml_backend_pools` row while leaving `0` project bindings (`enabled_project_bindings_count = 0`) and returning no `registry_id` or `pool_id` to the caller. Moreover, line 727 called `await get_workspace_project(db, actor_id=admin.id, project_id=payload.project_id)` _after_ committing the global registry and discarded its `Project | None` return value without checking project existence or permissions.
- **Retry / recovery dead-end**:
  - Retrying `POST /api/v1/admin/ml-integrations/connect` with the same `address` and `project_id` returned **HTTP `409`**:
    ```json
    {
      "detail": {
        "error_code": "ml_backend_url_conflict",
        "message": "该地址已连接为推理服务 (YOLO11s)"
      }
    }
    ```
  - Re-running `"检测服务"` in [ConnectInferenceServiceModal.tsx](../../../../apps/web/src/pages/PluginMarket/ConnectInferenceServiceModal.tsx) populated `existing_backend_id`, setting `connectDisabled = true` (line 418) with no action in the modal to resume project binding for the already-persisted instance.

#### B. Wrong Plugin Token / Upstream `401` Logs Out the YOAO Platform Session

- **Backend `401` status conflation**:
  - Against the Bearer-protected mock inference server (`127.0.0.1:<auth_port>`):
    - Omitting `auth_token` on `POST /api/v1/admin/ml-integrations/connect` returned **HTTP `401`** with `{"detail": {"error_code": "inference_auth_required", "message": "该服务需要认证凭据，请提供 Bearer Token 后重新检测。"}}` (`1` `GET /health` without `Authorization`).
    - Submitting a wrong `auth_token` returned **HTTP `401`** with `{"detail": {"error_code": "inference_auth_failed", "message": "访问令牌认证失败，不会降级为匿名连接，请核对 Token。"}}` (`1` `GET /health` with `Authorization: Bearer <redacted>`, **`0` anonymous fallback requests**).
    - At runtime, [backend_transport.py](../../../../apps/inference/src/yoao_inference/backend_transport.py) (`raise_for_backend_status`, lines 168-171) also forwards upstream `<500` responses verbatim, producing `BackendTransportError(status_code=401, detail="ML backend: invalid plugin bearer token")` on upstream `401`.
- **Frontend platform logout reproduction (`Vitest` + real `apiClient` + `useAuthStore` + `<RequireAuth>`)**:
  - `adminMlIntegrationsApi.connectService` calls `apiClient.silentPost("/admin/ml-integrations/connect", payload)` ([adminMlIntegrations.ts](../../../../apps/web/src/api/adminMlIntegrations.ts) line 420).
  - In [client.ts](../../../../apps/web/src/api/client.ts) lines 119-130, `opts.silent` only suppresses error toasts for `403` / `>=500`; line 119 checks `if (res.status === 401 && !opts?.anonymous && !opts?.bearerToken)` without checking whether the `401` came from an upstream inference service (`inference_auth_failed` / `inference_auth_required`), and invokes `current.logout()`.
  - `useAuthStore.getState().logout()` ([authStore.ts](../../../../apps/web/src/stores/authStore.ts) lines 202-217) removes `localStorage["token"]` and resets `session` to `{ status: "anonymous", logoutReason: "expired" }`.
  - `<RequireAuth>` ([RequireAuth.tsx](../../../../apps/web/src/components/routing/RequireAuth.tsx) lines 12-15, wrapping `LazyAppShell` in [App.tsx](../../../../apps/web/src/App.tsx) lines 474-478) immediately unmounts the page and modal and redirects the user to `/login`.
  - **Measured baseline**: **`1` wrong plugin token submission triggers `1` platform logout** (fails P1 rejection threshold: `插件错误触发 1 次平台登出即失败`).

#### C. Anonymous Form Required Fields, Post-Connect Trial-Run Route, and Model Market Entry Points

- **Anonymous form required field count**: **`1` required field** (`服务地址` / `address`) in [ConnectInferenceServiceModal.tsx](../../../../apps/web/src/pages/PluginMarket/ConnectInferenceServiceModal.tsx).
  - When opened in anonymous mode (`tokenVisible === false`, `高级选项` collapsed), only `服务地址` and optional `连接后为指定项目启用（可选）` (`default ""`) are shown.
  - Clicking `"连接并启用"` on an empty form blocks submission solely on `errors.address` (`"请填写推理服务地址..."`); filling only `服务地址` submits `POST /api/v1/admin/ml-integrations/connect` (within the `<= 1` required-field gate, though `<form noValidate>` omits HTML `required` attributes and `handleSubmit` unconditionally sends `source_tier: "third_party"` for non-plugin external backends).
- **Broken trial-run navigation target**:
  - Clicking `"前往项目试跑"` in [ConnectInferenceServiceModal.tsx](../../../../apps/web/src/pages/PluginMarket/ConnectInferenceServiceModal.tsx) line 455 calls `navigate(\`/projects/\${targetProject}/tasks\`)`.
  - [App.tsx](../../../../apps/web/src/App.tsx) has **no `/projects/:id/tasks` route** (it hits the wildcard `<Route path="*" element={<Navigate to={NAV.overview.path} replace />} />` at line 870 and redirects to `/overview`), instead of navigating to `/projects/:id/preannotate`.
- **Model Market creation entry still exposed**:
  - Although [GlobalBackendFormModal.tsx](../../../../apps/web/src/pages/ModelMarket/GlobalBackendFormModal.tsx) line 290 is edit-only (`if (!backend) return null`), [RegisteredBackendsTab.tsx](../../../../apps/web/src/pages/ModelMarket/RegisteredBackendsTab.tsx) lines 247 & 421 and [RuntimeObservePanel.tsx](../../../../apps/web/src/pages/ModelMarket/RuntimeObservePanel.tsx) line 223 mount `<ConnectInferenceServiceModal>`, leaving a service-creation entry inside Model Market rather than editing existing instances only.

#### D. `enforce` Routing & `RoutingQuiescenceResult` Contract Gaps (`bo0567`)

- Migration [0567_external_unauthenticated_routing_contract.py](../../../../apps/api/alembic/versions/0567_external_unauthenticated_routing_contract.py) patched `yoao_inference_routing_v1._routing_step_0279` (`begin_attempt` and `quiescence`) to exempt `v_state.continuity <> 'ready'` **only** when `ext_reg.auth_method = 'none' AND ext_reg.gpu_resource_id IS NULL AND NOT (COALESCE(ext_reg.extra_params, '{}'::jsonb) ? 'plugin')`.
  1. **Bearer external backends blocked in `enforce`**: External backends authenticated with a static Bearer token (`auth_method = 'token'`, no `plugin` control protocol) do not match `auth_method = 'none'`, so `enforce` mode rejects them with `continuity_unverified`.
  2. **`RoutingQuiescenceResult` wire validation failure**: For `auth_method = 'none'` external backends, `bo0567` allows `quiescence` to return `status = "ok"` while `continuity = "unverified"`, but Python [RoutingQuiescenceResult](../../../../packages/python-sdk/src/yoao_inference_contract/routing.py) (`status_matches_facts`, line 628) rejects any `status == "ok"` payload where `continuity != "ready"` (`ValidationError: 1 validation error for RoutingQuiescenceResult` -> `RoutingUnavailable`).

### 4. Working Manual Workaround Path on `c76c09ed5`

Because direct one-step connect + project bind + trial-run navigation fails on `c76c09ed5`, the following **4-step manual fallback path** was executed and verified end-to-end against the live loopback mock HTTP inference endpoint (`127.0.0.1:<anon_port_2>`):

1. **Register globally without `project_id`**:
   - `POST /api/v1/admin/ml-integrations/connect` with `{"address": "127.0.0.1:<anon_port_2>"}` (`project_id` omitted) -> **HTTP `201`** (`registration_mode="external_backend"`, `name="YOLO11s"`, `state="connected"`, `version="1.2.3"`, `device="cpu"`, `project_enabled=false`, singleton `pool_id` enabled).
   - _(Note: if the user already triggered the `HTTP 500` partial commit by passing `project_id`, they must instead locate the orphaned `registry_id` / `pool_id` via `GET /api/v1/admin/ml-integrations/topology` or `GET /api/v1/admin/ml-integrations/all`.)_
2. **Manually enable the service pool on the target project**:
   - `PUT /api/v1/projects/{project_id}/ml-backends/pools/{pool_id}/enablement` with `{"enabled": true}` -> **HTTP `200`** (`enabled: true`).
3. **Manually navigate to `/projects/{project_id}/preannotate` and run single-task trial inference**:
   - Executed live `POST /predict` against `http://127.0.0.1:<anon_port_2>/predict` (`model_id="yolo11s"`, `task="detection"`) -> **HTTP `200`** returning `1` `rectanglelabels` prediction (`car`, `score=0.95`, `model_version="1.2.3"`, `inference_time_ms=3.8`).
   - Mock endpoint request log across steps 1–3: `GET /health` (inspect), `GET /setup` (inspect), `GET /health` (health coordinator), `GET /setup` (health coordinator), `POST /predict` (trial run); `0` business prediction/annotation writes.
4. **Disconnect without stopping the external process**:
   - `POST /api/v1/admin/ml-integrations/registry/{registry_id}/disconnect` -> **HTTP `200`** (`disconnected: true`, `traffic_state: "draining"`, `pool_enabled: false`).
   - Direct `GET http://127.0.0.1:<anon_port_2>/health` after disconnect -> **HTTP `200`** (external inference process remains alive).

### 5. P1 Baseline Metrics Summary (`c76c09ed5` vs Plan Acceptance / Rejection Rules)

| Check / Rejection Metric                                                                       | Plan Gate (P1)                                                                                                  | `c76c09ed5` Baseline Observation                                                                                                                | Baseline Status       |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| One-step connect + project bind (`POST /connect` with `project_id`)                            | Succeeds via `MLBackendService.set_pool_enabled` after project & permission check                               | **HTTP `500`** (`AttributeError: set_project_pool_enablement`) after `3` commits (`1` orphan registry + `1` enabled pool, `0` project bindings) | **FAIL**              |
| Retry after interrupted / failed project bind                                                  | Reuses target identity or resumes project enablement (`0` duplicate rows, conflict not masked)                  | **HTTP `409`** (`ml_backend_url_conflict`); modal disables submit (`connectDisabled = true`) with no resume action                              | **FAIL**              |
| Anonymous connect required form fields                                                         | `<= 1` required field (`IP:端口` / address)                                                                     | **`1`** required field (`服务地址`)                                                                                                             | **PASS** (form count) |
| Wrong plugin token / upstream `401` platform logouts                                           | `0` platform logouts; service auth error surfaced in modal; `0` anonymous downgrades                            | **`1` platform logout** on first wrong token (`HTTP 401` -> `apiClient` `logout()` -> `/login` redirect); `0` anonymous downgrades              | **FAIL**              |
| Blocked / disallowed target requests (`strict` loopback, `169.254.169.254`, `100.100.100.200`) | `0` outbound requests to forbidden targets                                                                      | **`0`** outbound requests (`InferenceHostDenied` before dial)                                                                                   | **PASS**              |
| Trial-run navigation from connect modal                                                        | Navigates to `/projects/:id/preannotate`                                                                        | Navigates to non-existent `/projects/:id/tasks` (redirects to `/overview`)                                                                      | **FAIL**              |
| Model Market instance creation boundary                                                        | Edits existing instances only                                                                                   | `RegisteredBackendsTab` & `RuntimeObservePanel` still open `ConnectInferenceServiceModal`                                                       | **FAIL**              |
| `enforce` routing & quiescence parity                                                          | Anonymous external, Bearer external, and D1 direct aligned across transport, SQL, and `RoutingQuiescenceResult` | Bearer external rejected (`continuity_unverified`); anonymous quiescence fails `RoutingQuiescenceResult` (`continuity="unverified"`)            | **FAIL**              |
