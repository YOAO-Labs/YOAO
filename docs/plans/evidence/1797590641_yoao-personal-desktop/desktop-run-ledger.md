# YOAO-P 个人桌面版 — 执行台账

- Plan: [1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 上游关联台账：
  - [宿主前置与 P0 / D0a–D0d 台账](../1797580472_plugin-installation-and-updates/plugin-run-ledger.md)
  - [W3 个人版本机交接台账](../1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3-个人版本机交接补齐linux-x86_64零-docker-断网复验)
  - [U4a 统一渲染台账](../1797818587_webgpu-unified-rendering-and-desktop-readiness/unify-run-ledger.md)

## D0 闭环复验（Linux x86_64 本机前置汇合）

2026-12-25，Linux x86_64，本地 `dev` 基线 `8daa0f3c8`（含 `641f4e171` W3 修复及本轮 D0 收口修复，Alembic 单头 `0004_plugin_icon_owner_boundaries.py`，已同步至 `origin/dev` `8f71cbfd6`）。本轮在统一候选提交上核对并闭环 D0 全部本机前置（本机 P0、D0a、D0b、W3 及模型回流一致性缺口），为并行启动 D1a / D2a / D3a 建立基线。

### 本轮发现并修复的 D0 剩余缺陷

1. **D0a `plugin-deployer` 沙箱回归**（`scripts/ops/yoao_host.py`）：
   - 原 `service_argv` 对 `plugin-deployer` 使用 `bwrap --unshare-user --cap-drop ALL --bind / /` 但未挂载 `/dev` 与 `/proc`，导致 Linux `bwrap` 用户命名空间下 Python 无法读取 `/dev/urandom`（`Fatal Python error: _Py_HashRandomization_Init`），阻断非仓库目录平铺包重启与同 UID 隔离测试。
   - 已补齐 `--proc /proc --dev-bind /dev /dev`，保持 `derived_capabilities_dir` 与 `keys`/`training`/`infra`/`host/celery` 隔离不变。
2. **D0a 无 Docker 宿主引导 `S3` 桥接地址遗留**（`scripts/dev-bootstrap.py`）：
   - 原 `--mode host` 仅更新 `S3_ENDPOINT=127.0.0.1:<s3_port>`，未更新 `ML_BACKEND_STORAGE_HOST` 与 `S3_PROXY_TARGET`，导致 `.env.example` 中面向 Docker 桥接的 `ML_BACKEND_STORAGE_HOST=172.17.0.1:9000` 遗留在无 Docker 宿主环境，使本机 `uv_venv` 推理插件读图失败且自定义 `--s3-port` 无法直连 Web 代理。
   - 已抽取 `build_bootstrap_env_updates` 并在 `mode="host"` 下同步写入 `ML_BACKEND_STORAGE_HOST=127.0.0.1:<s3_port>` 与 `S3_PROXY_TARGET=http://127.0.0.1:<s3_port>`（`compose` 模式不受影响），补充单测 `test_build_bootstrap_env_updates_sets_loopback_s3_hosts_in_host_mode`。
3. **D0 / D2c 模型回流可用性缺口**（`apps/api/app/services/{inference_project_availability,ml_backend,trained_models}.py`）：
   - `trained_models.enabled_backend` 原调用 `is_registry_available_for_project` 时未传入 `has_active_removal`，使处于异步移除中（`queued`/`draining`/`removing`/`uncertain`）的推理实例仍可能通过回流前置校验。
   - 已在 `inference_project_availability.py` 提取共享辅助函数 `active_removal_installation_ids`，由 `ml_backend.py` 与 `trained_models.py` 共用，并补充 `test_enabled_backend_rejects_registry_with_active_removal_in_personal_edition` 验证个人版下无活跃移除时放行、存在活跃移除时返回 `404`。

### 单元测试与隔离数据库验证（统一候选提交）

- **D0a 宿主监督、初始化与无 Docker 引导**：`scripts/tests/{test_yoao_host,test_yoao_init,test_dev_bootstrap}.py` **45 passed + 25 subtests passed**（包含实跑非仓库目录平铺包 `configure/init/check/up/down`、改端口重启与 Runner 重配对、同 UID `bwrap` 5 角色凭据隔离、无 Docker 宿主自定义 S3 端口配置）。
- **D0b SDK `uv_venv` 与制品缓存**：`packages/python-sdk/tests/{test_plugin_uv,test_plugin_artifact_cache}.py` **22/22 passed**。
- **D0 / D0b / D2c / W3 全量数据库集成套件**（一次性隔离原生 PostgreSQL 16 `:15451` `annotation_test`，`alembic upgrade head` 至 `0004`）：
  - `apps/api/tests/{test_plugin_target_artifacts,test_plugin_offline_bundle,test_plugin_updates,test_plugin_deployments,test_training_node_provisioning,test_trained_models,test_plugin_availability_and_removal}.py` **140/140 passed**（0 failed，0 errors）；结束后临时 PG16 与 `/tmp/yoao-d0-verify` 已完整清理。

### D0b 官方目录按设备解析与跨版本权重复用复验

- 对接真实官方目录缓存（13 个官方插件），调用 `resolve_plugin_target_artifact` 核对 `uv_venv` 目标矩阵：
  - `rapidocr`：`linux/amd64/cpu` 命中 `rapidocr-0.1.0-linux-amd64-cpu.zip`（`sha256=6f3e23f44595...`，与 W3 实机运行制品一致）、`linux/amd64/cuda` 命中 `1d70209e9ca3...`、`linux/arm64/cpu` 命中 `ff4cfd6bb7c7...`；`darwin/arm64/mps` 与 `windows/amd64/cpu` 显式抛出 `TargetUnsupportedImageError` 并列出已发布目标（不提示填写源码目录）。
  - `yolo`：`linux/amd64/cpu` 命中 `8f7a24beffb5...`、`linux/amd64/cuda` 命中 `961a1504afaf...`；`linux/arm64/cpu`、`darwin/arm64/mps`、`windows/amd64/cpu` 显式拒绝并列出支持目标。
- 空缓存真实本地 HTTP 下载与跨版本共享权重复验（`PluginArtifactCache`）：
  - `rapidocr@0.1.0` 冷拉取 1 次（`http_downloads=1`, `cache_hit=False`），关闭源服务后 `rapidocr@0.1.1` 以 `offline=True` 直接命中同一内容寻址 blob（`cache_hit=True`, `ref_count=2`）；
  - 释放 `rapidocr@0.1.0` 引用后在用权重保留（`preserved_while_in_use=True`, `ref_count=1`），释放全部引用后自动回收（`pruned_unreferenced=True`）。

### W3 个人版本机交接与交付结论

- W3 个人版本机交接（零 Docker 隔离 `YOAO_EDITION=personal` 工作区：工作台浏览器新旧项目试跑与回读、零批量绑定、模态排除、显式禁用 404、官方 `labelme-json` 导入导出往返、官方 `yoao.trainer.ultralytics` 缺权重拦截与完整试训周期、断外网冷重启复用）已完成闭环，详见证据 [plugin-opt-run-ledger.md](../1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3-个人版本机交接补齐linux-x86_64零-docker-断网复验)。
- **D0 结论**：**Linux x86_64 本机 D0 全部通过，解除 D1a / D2a / D3a 并行启动门禁。**
- **剩余平台边界**：Windows x64、macOS Apple Silicon（MPS）、Rust 原生监督与受控目录（D1a/D1d）、宿主本地会话（D2a）、三端可分发基础设施验证（D3a）与 Electron 壳（D4a–D4c）均未实施，按计划分阶段实机验收。

## D1a / D2a / D3a 并行首轮实施与集成复验（Linux x86_64）

2026-12-25，Linux x86_64，基于本地 `dev` 基线 `f9147d228`，在三个独立隔离工作树并行完成 D1a、D2a、D3a 首轮交付并无冲突合入 `dev`（提交 `72b9e0a77`、`1fa7ab89e`、`0e7a41f56` 及 OpenAPI/SDK 契约同步）。

### D1a 跨平台进程与文件操作（`72b9e0a77`）

- **D1a-1**：新建 `native/` Rust Cargo workspace，交付 `native/crates/yoao-os`（跨平台排他/共享文件锁、非阻塞冲突、`O_CLOEXEC`/子进程继承控制、原子写+刷盘、私有目录权限、按角色最小环境、非 symlink 工具定位、进程创建身份与 `pidfd`）及 `native/crates/yoao-native-py` PyO3/maturin wheel（`yoao_native-0.1.0-cp312-cp312-manylinux_2_34_x86_64.whl` 已在隔离 venv 实装并通过 `NATIVE_AVAILABLE is True` 复验）；同步更新 `scripts/ops/yoao_runtime_config.py`。
- **D1a-2**：交付 `native/crates/yoao-host` 原生监督器（`check/up/status/logs/down`）与 `scripts/ops/yoao-host.py export-plan`，校验受管服务/参数/端口/单实例与跨角色凭据边界，持有 `supervisor.lock` 与 `receipt.json`，实现 `boot_id` / 服务槽 / 启动代次 / 进程创建身份核对（防 PID 复用误杀、身份不明时保持 `locked_unverified`）。Windows Job Object（`KILL_ON_JOB_CLOSE`）与 macOS `proc_pidinfo`/`kern.boottime` 路径已按平台条件编译。
- **D1a-3**：新增 `packages/python-sdk/src/yoao_inference_contract/os_primitives.py` 跨平台外观，迁移 `scripts/ops/`、`packages/python-sdk/`、`apps/api/app/services/`（含 `mask_formats/stdio_runner.py` 移除顶层 `import resource` 且无隔离时 fail-closed 拒绝）及 `apps/training-executor/` 可达路径的 POSIX-only 假设。
- **集成验证**：
  - `cargo test --workspace --exclude yoao-native-py`：**8/8 passed**（`yoao-os` 6 + `yoao-host` 2）
  - `scripts/tests/test_yoao_host.py` + `scripts/tests/test_d1a_native_and_host.py`：**18 passed, 1 skipped, 20 subtests passed**（隔离 venv 安装 wheel 环境下 `test_d1a_native_and_host.py` 7/7 passed）
  - `packages/python-sdk/tests/test_plugin_uv.py`：**13/13 passed**
  - `apps/training-executor/tests/{test_host_supervisor_guards,test_assignment_state}.py`：**5/5 passed**

### D2a 宿主本地会话与 K2a 验证（`1fa7ab89e`）

- **后端**：`apps/api/app/config.py` 与 `.env.example` 新增 `YOAO_RUNTIME=host|compose|desktop`（不隐式授予 personal 或 `super_admin`）；`apps/api/app/services/personal_local_session.py` 与 `apps/api/scripts/bootstrap_personal_local.py` 实现唯一持久本地 `super_admin` 幂等初始化（拒绝接管团队库/已有业务库）与 HMAC-SHA256 单次启动凭据换取短期会话（`POST /api/v1/auth/local-session/exchange`，原子消费 `jti`、拒绝 URL 传参/过期/重放、脱敏日志）；`apps/api/app/core/local_origin_guard.py` 及 `deps.py`/`ws.py`/`original_playback.py`/`media_cache.py` 强制 HTTP/WS/媒体 `Origin` 与 `Host` 校验，不因回环放行。
- **前端**：`apps/web/src/api/localSession.ts`、`authStore.ts`、`RequireAuth.tsx`、`originals.ts` 接入内存单次换取与自动续期，团队版登录流不变。
- **契约与验证**：
  - 隔离一次性测试库 `apps/api/tests/{test_personal_local_session,test_auth_refresh,test_auth_and_audit_integrity,test_shortcut_preferences}.py`：**43/43 passed**（含 K2a `workbench.shortcuts.matchMode` `character -> physical -> 重启回读 -> character` 验证）
  - Web `RequireAuth.test.tsx` + `localSession.test.tsx`：**8/8 passed**；`pnpm --filter web typecheck` 与 `pnpm --filter web lint` 通过
  - 已同步 `apps/api/openapi.snapshot.json`、`packages/python-sdk/api-coverage.toml` 与 `_operation_catalog.generated.json`，`export_openapi.py --check` 与 `packages/python-sdk/tests/test_openapi_contract.py` **15/15 passed**

### D3a 三端可分发基础设施验证（`0e7a41f56`）

- 交付三端制品清单、许可审阅与 Linux x86_64 实测报告：[d3a-runtime-matrix.md](d3a-runtime-matrix.md)。
- `apps/api/app/workers/celery_app.py` 守卫仅限 `prefork` 的 `worker_max_memory_per_child=512_000`（不静默改 `threads` 或同步执行），`test_celery_app.py`（22）+ `test_worker_signals.py`（19）共 **41/41 passed**。
- Linux x86_64 隔离实测通过：PostgreSQL 16.16（`initdb`/`pgcrypto`/`btree_gist`/6 受限角色/迁移/`pg_dump`+`pg_restore`/`SIGKILL` 恢复 0 丢失）、RustFS 1.1.0（精确 `VersionId`/条件写/预签名/Range/分片/生命周期/`SIGKILL` 恢复及 `apps/storage-gateway/tests/test_storage.py` **9/9 passed**）、Redis 8.12.2 AOF + 真实 Celery Worker/Beat、FFmpeg/libvips+ICC/pycocotools/DuckDB 与离线非 editable wheel 导入。

### 剩余未闭环项与平台边界（Linux 首轮结束时）

- **Windows x64（阻断/未验证）**：Redis/Valkey 缺少官方原生 Windows 发行版且禁止用 WSL/容器替代；Celery Windows 缺少原生 `prefork` 硬超时/内存回收等价执行池；D1a Windows Job Object / 受限令牌 / AppContainer 需在实机 Windows 验证。
- **macOS arm64（详见下方两轮实机复验与修复记录）**：已完成 Apple M4 Pro 首轮验证与全部已暴露 D1a/D3a 运行时缺陷修复闭环；安装包 `@rpath` 重写、LGPL FFmpeg、CC0 ICC 与 Developer ID 签名公证留待发行打包阶段。
- **分发许可待替换项**：安装包分发不可打包 RSALv2/SSPLv1/AGPLv3 的 Redis 7.4+/8.x（macOS 已完成 Valkey 9.2.2 替代实测，Linux 待补测 Valkey），FFmpeg 需锁定 LGPL 构建。
- **D2a 实机浏览器复验（Linux x86_64，2026-12-25，已完成闭环）**：
  - 在独立一次性环境（PostgreSQL 16 `:15462` `yoao_d2a_personal`、Redis `:16392`、RustFS 1.1.0 `:19012`、FastAPI `:18062` `YOAO_EDITION=personal YOAO_RUNTIME=host YOAO_DISABLE_DOTENV=1`、Vite `:15162`）下，使用全新命名 `agent-browser` 会话完成实机复验：
    - **冷启动免密进入（手输密码 = 0 次）**：`bootstrap_personal_local.py` 初始化唯一本地 `super_admin`（`local@yoao.personal`，`users` 计数 = `1`）并写出 `0600` 单次启动凭据；授权会话 `d2a-auth` 通过宿主预加载桥接 `window.__YOAO_LOCAL_SESSION_BOOTSTRAP__` 自动调用 `POST /api/v1/auth/local-session/exchange`（`200`）直入 `/overview`，零密码输入。
    - **原图、标注写入与实时通知**：经界面创建项目 `D2a-Personal-Live`（向导正确显示「个人版下已启用的兼容推理服务将自动可用」）、创建数据集 `D2a-Dataset` 并上传 `sample-d2a.png`（`320×240`）、关联项目后打开标注工作台；`GET /api/v1/files/tasks/.../original-image` 返回 `200`、画布渲染正常（3 canvases）；真实拖拽矩形框触发 `POST /api/v1/tasks/.../annotations` 返回 `201`，PostgreSQL `yoao_labeling_v1.annotation_rows` 活跃计数 = `1`；实时 WebSocket `/ws/notifications`、`/ws/prediction-jobs`、`/ws/batches/project/...`、`/ws/projects/.../preannotate` 均 `[accepted]`。
    - **K2a 快捷键模式偏好 + 刷新 + 续期 + 重启回读（重启新增用户 = 0）**：快捷键面板默认 `字符模式`；停用 `image.tool.select` 并切换至 `物理键位模式`，验证偏好持久化为 `{"schemaVersion":1,"matchMode":"physical","common":{},"image":{"image.tool.select":[]},"video":{}}`；带 Bearer 调用 `POST /api/v1/auth/refresh` 返回 `200` 且签发新令牌（匿名刷新返回 `401`）；页面 `reload` 不再触发 `local-session/exchange` 且停留在同一任务、原图 `304`；随后重启 FastAPI 并重跑 `bootstrap_personal_local.py`，确认 `users` 表仍为 `1` 条；新会话 `d2a-auth-restarted` 用新单次凭据免密进入同一项目与任务，原图与标注完好、快捷键面板回读 `物理键位模式` 选中，切回 `字符模式` 后 `image.tool.select: []` 停用项保持不变。
    - **无授权浏览器直访拒绝（匿名请求获准 = 0）**：独立无预加载会话 `d2a-unauth` 直访任务页被重定向至 `/login`，`GET /api/v1/auth/me`、`/api/v1/projects/...`、`/api/v1/files/tasks/.../original-image` 均返回 `401`，浏览器 `ws://127.0.0.1:15162/ws/notifications` 连接被拒（`opened: false, code: 1006`）；直连 API 端口 `:18062` 跨源 `Origin: http://evil.example` 与错误 `Host: evil.example` 对 HTTP 及 WebSocket 均返回 `403`；重放已消费启动凭据返回 `401 bootstrap_token_replayed`。
  - 复验结束后已关闭全部浏览器会话、停止隔离进程并删除 `/tmp/yoao-d2a-live-verify`，确认零残留进程。

## macOS arm64（Apple M4 Pro）D1a / D2a / D3a 首轮实机复验

2026-12-25，macOS 27.2.1（Darwin 27.2.0 `arm64`，Apple M4 Pro 14 核 / 48 GiB），本地 `dev` 基线 `a208e22fc`（Alembic 单头 `0004`）。所有验证均在零 Docker 隔离临时目录与独立回环端口（`15461–15464`、`16391–16394`、`19011–19014`、`18088`、`13088`）执行，不触碰日常开发库与运行中的 8000 端口服务；结束后全部临时进程、数据库、对象目录与浏览器会话均已清理。

### 首轮 D1a macOS arm64 发现的缺陷与隔离阻断

- **首轮通过项**：`cargo test -p yoao-os`（6/6）、`yoao_native-0.1.0-cp312-cp312-macosx_11_0_arm64.whl` 离线安装与导入、`yoao-host` 直接 `--plan` 托管 Python 进程基本生命周期、`D1aOsPrimitivesTests`（4/4）、`apps/training-executor`（5/5）及 18 个可达模块导入。
- **首轮暴露的 5 项缺陷与阻断（均在下方修复轮次闭环）**：
  1. **`BUG-MAC-D1a-1`（`yoao-host` 尾 `exec` 竞态）**：`supervisor.rs::up` 在启动宽限期前抓取 `exe_path`，macOS `/bin/sh -c "...; sleep 30"` 原地尾 `exec` 为 `/bin/sleep` 导致 `verify_owned_process` 误判 `PidReused`，`cargo test -p yoao-host` 失败（1 passed, 1 failed）。
  2. **`BUG-MAC-D1a-2`（macOS `setsid` 孙进程泄漏与缺父退出监视）**：`yoao-os/src/process.rs` 的 `find_launch_descendants()` 非 Linux 返回空，受管子进程 `setsid` 孙进程在 `yoao-host down` 后仍存活，且缺少 `kqueue`（`EVFILT_PROC`/`NOTE_EXIT`）父退出监视。
  3. **`BUG-MAC-D1a-3`（`yoao_host.py` 硬读 `/proc`）**：`_process_start_ticks` 仅读 `/proc/{pid}/stat`，导致 macOS `start_ticks` 恒空、`sup.up()` 失败并遗留孤儿进程（`test_yoao_host.py` 首轮 8 passed, 1 failed, 1 error, 2 skipped）。
  4. **`BLOCKER-MAC-D1a-4`（缺失 macOS 隔离助手）**：`yoao_host.py` 与 `stdio_runner.py` 仅实现 Linux `bwrap`/`unshare`，macOS 无可用沙箱后端（fail-closed 阻断）。
  5. **`BLOCKER-MAC-D1a-5`（SDK `_plugin_uv.py` 依赖 Linux `/proc` 与 `bwrap`）**：`test_plugin_uv.py` 5 个沙箱/PID 复用/进程树用例在 macOS 跳过。

### D2a + K2a macOS arm64 自动化与 `agent-browser` 实机浏览器端到端复验

- **自动化套件**：在一次性 macOS PostgreSQL 16.16 `annotation_test` 上运行 `apps/api/tests/{test_personal_local_session,test_auth_refresh,test_auth_and_audit_integrity,test_shortcut_preferences}.py` **43/43 passed**；Web `RequireAuth.test.tsx` + `localSession.test.tsx` **8/8 passed**。
- **实机浏览器端到端验证（`agent-browser` 独立会话，隔离 PG16 `:15464` + Valkey 9.2.2 `:16394` + RustFS 1.1.0 `:19014` + `YOAO_EDITION=personal` / `YOAO_RUNTIME=desktop` API `:18088` + Vite `:13088`）**：
  - **无授权回环访问拒绝（会话 `mac-d2a-unauth`）**：无 preload 浏览器访问 `http://127.0.0.1:13088/` 被重定向至 `/login`；浏览器内 `fetch /api/v1/auth/me` 与 `/api/v1/projects` 均 `401`，`ws://127.0.0.1:13088/ws` 被拒（`opened: false, code: 1006`）；直连 API 复核未认证 `401`、跨源 `Origin: https://evil.example` `403`、非法 `Host: evil.example:18088` `403`、URL 查询参数传 `bootstrap_token` `422`、以及 3 组未授权/跨源/非法 Host WebSocket 握手全部 `HTTP 403` 拒绝。
  - **授权冷启动与凭据卫生（会话 `mac-d2a-auth` + `--init-script` 内存单次 preload）**：零次手输密码完成 `POST /api/v1/auth/local-session/exchange`（`200 OK`），自动进入 `/overview`（`local@yoao.personal`、`super_admin`、`edition: "personal"`）；URL、`localStorage`、`sessionStorage` 与 `api.log` 均零 `yoao_lbt` 凭据残留；第二次调用 preload 返回 `null`；重放已消费启动凭据返回 `401 bootstrap_token_replayed`。
  - **业务主链路与实时通知**：真实界面新建项目 `Mac D2a Verify Project`、新建数据集并经 RustFS 1.1.0 上传 `sample-mac.png`、关联项目进入工作台；`GET /api/v1/files/tasks/.../original-image` 返回 `200 OK`，真实画布拖拽绘制 `car` 矩形框并持久化（`annotations=1`），4 条认证 WebSocket 均正常 `[accepted]`。
  - **K2a 快捷键模式与重启持久化（会话 `mac-d2a-auth` / `mac-d2a-auth2`）**：默认 `字符模式`；停用 `image.tool.mask` 并将 `image.tool.select` 改绑为 `Alt + Shift + Y`，切至 `物理键位模式`（服务端持久化 `workbench.shortcuts.matchMode="physical"`）。两次重启 API 并重跑 `bootstrap_personal_local.py` 后，数据库 `users=1`（零新增用户、`annotations=1`）；刷新原浏览器及全新冷启动浏览器 `mac-d2a-auth2` 均免密直入同一任务并完整回读 `物理键位模式`、改绑与停用项；切回 `字符模式` 后改绑与停用项完整保留。
  - **令牌轮换**：经认证 `POST /api/v1/auth/refresh` 返回 `200 OK` 与新 JWT，新令牌可用，旧令牌立即返回 `401`。全流程零页面错误。
- **D2a + K2a 结论**：**macOS arm64 自动化与 `agent-browser` 实机浏览器端到端全部通过。**

### 首轮 D3a macOS arm64 实测

- 实测报告与三端矩阵已回填 [d3a-runtime-matrix.md](d3a-runtime-matrix.md)（§1、§2.3、§3.3、§4）：PostgreSQL 16.16、官方 RustFS 1.1.0（SHA256 核验、零第三方 dylib）、Valkey 9.2.2（BSD-3-Clause）、Celery 5.6.3 `prefork`/Beat（含 `soft_time_limit`、硬超时 `SIGKILL`、`revoke(terminate=True)` 与 `worker_max_memory_per_child` 回收，0 ObjC `fork()` 崩溃）、FFmpeg 9.1（含 VideoToolbox 硬编硬解）、libvips 8.19.0 + ICC、pycocotools 2.0.11、DuckDB 1.5.2 与离线非 editable wheel 全部运行通过（`test_celery_app.py` + `test_worker_signals.py` **41/41 passed**，`test_storage.py` **9/9 passed**）；同时暴露 `scripts/dev-bootstrap.py` 未设置 `DYLD_FALLBACK_LIBRARY_PATH` 导致 `pyvips` 默认加载失败。

## macOS arm64 D1a 与 D3a 缺陷修复、安全复核与全量复验

2026-12-25，同步最新 `dev`（`2a4243983`）后完成上述 5 项 macOS D1a 缺陷/阻断与 D3a `DYLD_FALLBACK_LIBRARY_PATH` 引导缺陷的完整修复，并通过一轮独立对抗性安全与正确性复核（首轮暴露 11 项安全/正确性加固点并逐项修复实证，复审结论 `APPROVED`）。

### 修复与安全加固清单

1. **Rust 原生原语与监督器（`native/crates/yoao-os/src/process.rs`、`yoao-native-py/src/lib.rs`、`yoao-host/src/{supervisor,main}.rs`）**：
   - macOS `host_boot_id()` 改读内核 `kern.bootsessionuuid` 返回规范小写 RFC 4122 UUID（兼容下游 `UUID` 强类型插件退出回执），异常时以确定性 v8 UUID 从 `kern.boottime` 派生；`start_ticks` 统一为纯整数微秒以匹配 `^[0-9]+$` 契约。
   - 新增 macOS `libproc` + `sysctl(KERN_PROCARGS2)` 的 `process_cmdline`、`process_env_var`、`list_processes`、`collect_process_tree_descendants`、`find_launch_descendants` 与 `kqueue`（`EVFILT_PROC`/`NOTE_EXIT`）`wait_for_pid_exit` + `yoao-host watch-parent`。
   - `supervisor.rs::up` 在持有 `Child` 句柄期间改用 `inspect_process_no_reap`（避免 `waitpid` 抢收导致 `ECHILD`），在启动宽限期后核验 `try_wait()` 与 `start_ticks` 不变并仅刷新 `exe_path`/`pgid`（根治尾 `exec` 竞态且阻断 PID 复用 TOCTOU）；`down()` 先抓传递进程树再终止父进程以回收 `setsid` 孙进程，且对无法验证 `start_ticks` 的孙进程 fail-closed 锁定回执而不误杀。
2. **共享 macOS Seatbelt 沙箱模块与跨平台外观（`packages/python-sdk/src/yoao_inference_contract/{macos_sandbox,os_primitives}.py`）**：
   - 新建单一权威模块 `macos_sandbox.py`：仅接受受 SIP 保护的 `/usr/bin/sandbox-exec`（移除 `PATH` 回退）；离线探针验证文件拒读与回环 `bind`/`connect` 的 `errno.EPERM`；`strict_allowlist` 模式强制 `(deny default)`、`(signal (target same-sandbox))`、移除 `/dev` 宽读（阻断 `/dev/ttys*`）、GPU 改用 Apple 内置 `(system-graphics)` 替代通配 `iokit-open`、`safe_macos_runtime_ro_paths` 仅放行 `/opt/homebrew`/`/usr/local` 运行库子目录并拒绝 `var`/`etc`/`~`/`~/.local`；`deny_secrets` 模式支持 `read_only_root=True`（匹配 Linux `--ro-bind / /`）、在 `deny_read_write_paths`/`hard_deny_paths` 同时阻断 `network-outbound`（阻断 `AF_UNIX` `connect(2)` 到 Docker 套接字）并在末尾锁定全部祖先目录 `file-write*`（阻断 `os.rename(ancestor, ...)` 逃逸）。
   - `os_primitives.py` 补齐 macOS `ctypes` 显式 `.argtypes`/`.restype`（修复 arm64 `size_t` 传参 ABI）、`kern.bootsessionuuid`、`process_cmdline`、`process_env_var`、`list_processes`、`find_launch_descendants`。
3. **调用方接入与 `DYLD_FALLBACK_LIBRARY_PATH` SIP 桥接（`apps/api/app/assembly/runtime_manifest.py`、`scripts/ops/yoao_host.py`、`apps/api/app/services/mask_formats/stdio_runner.py`、`packages/python-sdk/src/yoao/_plugin_uv.py`、`scripts/dev-bootstrap.py`）**：
   - `yoao_host.py` 委托 `os_primitives` 核对 `start_ticks`/`launch_id`、`check_host_environment()` 在 macOS 走 `probe_macos_sandbox()`、`_macos_service_argv()` 对非 `plugin-deployer` Worker 启用 `read_only_root=True` 并屏蔽 `/var/run/docker.sock`/`~/.orbstack`/`~/.colima`/`~/.rd`/`DOCKER_HOST`；`runtime_manifest.py` 在 macOS 为各 Worker 分配独立 `TMPDIR`/`XDG_CACHE_HOME`/`YOAO_CACHE_DIR`/`PYTHONPYCACHEPREFIX` 并镜像 `YOAO_DYLD_FALLBACK_LIBRARY_PATH`，由沙箱内非 SIP `cfg.python -S` `execvp` 恢复 `DYLD_FALLBACK_LIBRARY_PATH` 以跨越 `/usr/bin/sandbox-exec` SIP 剥离（实测沙箱化 `celery-worker-image-pyramid` 内 `import pyvips` 成功）。
   - `stdio_runner.py` 接入 `official_macos_sandbox`/`third_party_macos_sandbox`（`network="none"`，按 Python 入口最小放行运行库，缺沙箱 fail-closed 503）；`_plugin_uv.py` 接入 `strict_allowlist`（`network="loopback"`、`allow_gpu`、私有 `TMPDIR`）并补充 `VIRTUAL_ENV`/`__PYVENV_LAUNCHER__` 回退以兼容 macOS Framework Python `argv[0]` 重写。
   - `scripts/dev-bootstrap.py` 补齐 Homebrew `postgresql@16`/`valkey`/`lib` 探测与 macOS `DYLD_FALLBACK_LIBRARY_PATH` 写入及 `detect_libvips` 查找。

### 修复后全量复验结果（macOS arm64）

- **Rust workspace**：`cargo test --workspace --exclude yoao-native-py` **10/10 passed**（`yoao-os` 7 + `yoao-host` 3，含尾 `exec`、`setsid` 孙进程回收与 `kqueue` 父退出实测）；`cargo clippy -p yoao-host --all-targets -- -D warnings` 0 警告；重新编译 `yoao-host` release 与 `yoao_native-0.1.0-cp312-cp312-macosx_11_0_arm64.whl` 并安装验证 `NATIVE_AVAILABLE=True`。
- **宿主与原生测试**：`scripts/tests/test_d1a_native_and_host.py` **7/7 passed**（native wheel 与纯 Python `ctypes` 回退双跑均通过，1 项 Linux `bwrap` 跳过；实证阻断密钥读取、祖先目录重命名、Docker `AF_UNIX` `connect`、非授权写入并验证 `check_host_environment` 与 `DYLD_FALLBACK_LIBRARY_PATH` 透传）；`scripts/tests/test_yoao_host.py` **10/10 passed**（0 error，0 孤儿进程，2 项 Linux `bwrap` 跳过）；`scripts/tests/test_dev_bootstrap.py` **10/10 passed**。
- **SDK 与执行器**：`packages/python-sdk/tests/{test_plugin_uv,test_plugin_artifact_cache}.py` **24/24 passed，0 skipped**（native wheel 与纯 Python 回退双跑均通过，原先 5 项 macOS 跳过用例全部转实跑通过）；`apps/training-executor/tests/{test_host_supervisor_guards,test_assignment_state}.py` **5/5 passed**。
- **格式适配器与沙箱内 `pyvips`**：在一次性隔离 PG16（`:15466`）上运行 `apps/api/tests/test_format_adapter_stdio.py` **10/10 passed，0 skipped**（实证文件拒读、离线回环 `EPERM`、禁止信号杀宿主进程、禁读 `/dev/ttys000` 与 `/opt/homebrew/var`）；沙箱化 `celery-worker-image-pyramid` 实跑 `import pyvips` 返回 `PYVIPS_IN_SANDBOX_OK 8 16`。
- **静态检查**：`uvx ruff==0.15.22 check` 与 `format --check` 全量修改 Python 文件 0 错误。
- **仍未闭环边界**：Windows x64 实机验证与队列/Celery 阻断项未变；macOS 发行包仍需在 D3b/D4c 阶段完成 `@rpath` 可重定位构建、LGPL+VideoToolbox FFmpeg、CC0 sRGB ICC、RustFS strip 体积评估及全部 Mach-O 制品 Developer ID 签名与 Apple 公证。

## D1d / D2b / D2c 并行实施、集成回归与 Linux x86_64 实机复验

2026-12-25，Linux x86_64，基于本地 `dev` 基线 `2a4243983`，在三个独立隔离 worktree（不重叠写域、零 Alembic 迁移）并行完成 D1d、D2b、D2c 并无冲突合入 `dev`（提交 `aa401b433`、`44bbee4cb`、`796180d95` 及集成修复提交）。

### D1d 文件夹授权后直接读取原图（`aa401b433`）

- **D1d-1 受控根**：新增 `native/crates/yoao-os/src/safe_root.rs` 并经 `yoao-native-py` 暴露至 `packages/filesystem-read`（Linux `openat2` `RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_XDEV`、macOS 逐段 `openat+O_NOFOLLOW+st_dev`、Windows 逐段 `NtCreateFile` 拒绝重解析点/设备路径/ADS 并核验卷与 File ID，不支持时明确报错 `safe_open_unsupported`，绝不回退普通 `open()`），跨平台根校验已接入 `RootSpec` 与 `config.py`，直接依赖仍限定在 `apps/api` 与 `apps/storage-agent`。
- **D1d-2 动态授权**：新增 `native/crates/yoao-host/src/grants.rs`（`yoao-host grants {grant,relocate,revoke,list,reverify}` 原子持久化至私有 `0600` `folder-grants.json`，不持久化裸 fd）与 `apps/api/app/services/folder_grants.py`（`STORAGE_DYNAMIC_GRANTS_FILE` 热加载、锚点比对失配暂停、撤权立即拒旧修订并排空活跃读取/驱逐 `_PlaybackReadGrant` 缓存）；接入 `filesystem_storage.py`、`storage_location.py`、`workers/heartbeat.py`、`dataset_scans.py`、`dataset_source_sync.py`、`dataset_reference_binding.py` 与 `original_binary.py`。
  - **集成实机捕获并修复**：实机 PG16 创建动态文件系统位置时发现 `yoao_assets_storage_v1._location_config` 白名单键为 `root_revision` 而非 `grant_revision`，已统一通过 `filesystem_storage.config_grant_revision` 与 `storage_location.py` 持久化至 `root_revision`，零迁移闭环。
- **D1d-3 媒体输入**：在 `apps/api/app/services/media_process.py` 统一 `verified_media_input`（Linux `/proc/self/fd` 零拷贝借用 + 跨平台限额私有可回收单件暂存、`.exe` 工具定位与协议限制），替换 `content_snapshot.py`、`ordinary_thumbnails.py`、`workers/image_pyramid.py` 与 `workers/media.py` 全部硬编码 `/proc/self/fd` 路径。

### D2b 自动保存、一键完成与个人确认（`44bbee4cb`）

- **路由与 Beat 守卫**：`apps/api/app/assembly/builders.py` 新增 `is_team_edition(settings)`，配合 `apps/api/app/core/edition_guard.py`（`require_team_edition`）在个人版关闭用户/组/邀请/审核/绩效/审计查询路由及对应 Beat 调度，保留个人资料、事务写审计与维护/恢复任务；同步前端 `App.tsx`、侧栏、项目设置导航、`AccountMenu`、`CreateProjectWizard`（个人版 5 步，跳过成员步骤）与 `ReviewPage` 拦截。
- **工作台与锁护栏**：`TaskLockService` 接管时轮换 `unique_id` 护栏令牌并校验 `X-Task-Lock-Token`（防双窗口旧心跳/迟到写入/误删锁）；`TaskLifecycleWorkflow.complete_task_personal` 实现个人一键完成、幂等重复完成与重开，严格保持 `reviewer_id=None` / `reviewed_at=None` / `review_outcome=None`（零伪造审核）；前端 `useWorkbenchTaskFlow` 完成前等待待落盘保存确认，失败保留草稿可重试、绝不假报完成，仅展示「待标注」与「已完成」。
- **个人训练选样**：`training_datasets.py`、`ProjectLearningDataPage.tsx` 与 `TrainingCreatePage.tsx` 在个人版禁用 `mode="reviewed"`（`422 personal_confirmation_required`），要求 `manager_confirmed` 显式选定已完成任务、负样本单独勾选确认，并在 `finalize_selection` 行锁下复核资格；团队版审核与不可自审保持不变。

### D2c 兼容模型对新旧项目默认可用（`796180d95`）

- 对齐 `inference_project_availability.py`、`_ModelExecutionGateway`、`yoao_inference/routing.py`、`model_catalog.py`、`ml_backend.py`、`trained_models.py`、`mask_repair_model.py`、`video_prediction_references.py`、`video_tracking/runner.py`、`admin_preannotate.py`、`admin_ml_integrations.py`、`plugins.py` 与 `MlBackendsSection.tsx`：统一 `_IMAGE_TASKS` 与模态回退，补充 `needs_reauth` / 活跃移除 / 升级兼容漂移在网关选路前后的双重拒收（防不兼容或撤权后改投其他模型），确保项目列表、试跑、批量派发、后台执行与模型回流规则一致且个人版零批量写绑定、显式禁用优先。

### 集成自动化测试与 Linux x86_64 实机浏览器复验

- **Rust workspace**：`cargo test --workspace --exclude yoao-native-py --offline` **13/13 passed**（`yoao-os` 10 + `yoao-host` 3）。
- **OpenAPI 与 Python SDK 契约**：`scripts/ops/export_openapi.py --check` 一致，`packages/python-sdk/tests/test_openapi_contract.py` **15/15 passed**。
- **非数据库 Python 套件**：`packages/filesystem-read/tests/test_stage.py`（6）+ `apps/inference/tests/test_routing.py`（39）+ `apps/storage-agent/tests/test_pairing.py`（40）+ `apps/api/tests/{test_personal_edition_workflow,test_filesystem_storage,test_media_input_staging}.py`（20）= **105/105 passed**。
- **Web 质量与构建**：修复 2 处 `react-hooks/exhaustive-deps` 后，`pnpm --filter web typecheck`、`pnpm --filter web lint`（0 errors / 0 warnings，含 `check-tw-tokens` 等 5 项守卫）、`pnpm --filter web build` 与受影响 Vitest（6 文件 **35/35 passed**）全部通过。
- **隔离原生 PostgreSQL 16 数据库套件（18 文件）**：
  - `test_personal_edition_workflow.py`、`test_task_lock.py`、`test_task_lock_dedup.py`、`test_batch_review_evidence_guard.py`、`test_training_datasets.py`（不含需常驻 S3 的既有 `test_real_storage_materialization_retry_preserves_originals`）、`test_plugin_availability_and_removal.py`、`test_inference_address_connect.py`、`test_admin_preannotate.py`、`test_trained_models.py`、`test_ml_backend_predict_test.py`、`test_ml_backend_tracker_routing.py`、`test_ml_routing_pool_api.py`、`test_filesystem_storage.py`、`test_media_input_staging.py`、`test_dataset_scan_lease_recovery.py`、`test_dataset_sync_schedule.py`、`test_original_binary.py`、`test_dataset_scan_nodes_and_locations.py`：**189/189 passed**。
- **Linux x86_64 隔离实机复验（PG16 `:15475` + Redis `:16395` + RustFS 1.1.0 `:19025` + FastAPI `:18075` `YOAO_EDITION=personal YOAO_RUNTIME=host` + Vite `:15175` + `yoao-host` + `agent-browser`）**：
  - **D1d 免重启授权与撤权**：`yoao-host grants grant` 立即出现在 `GET /api/v1/storage-locations/roots` 并创建绑定 `root_revision=1` 的位置且可浏览/探测；`yoao-host grants revoke` 后 `roots` 即刻移除且读取返回 `409`；重授升至 `grant_revision=3` 且旧 `root_revision=1` 绑定仍被拒绝（`409`），全程零重启、零原图拷贝入 S3。
  - **D2b 个人工作流与浏览器实测**：D2a 单次凭据免密直入 `/overview`（`users=1`）；侧栏隐藏用户/审核/审计/绩效入口，`AccountMenu` 显示「个人版」；直访 `/users`、`/audit`、`/review`、`/projects/:id/review` 均重定向 `/unauthorized`，对应 API 返回 `403`/`404`；新建项目向导为 5 步（无成员步骤）；任务完成写入 `status='completed'` 且 `reviewer_id/reviewed_at/review_outcome` 均为 `NULL`，重复完成幂等；工作台完成态显示「已完成 · 任务已锁定」（无审核横幅），点击「继续编辑」重开回到待标注态且主按钮为「完成」；训练数据页与 API 验证 `mode="reviewed"` 被拒（`422`）、`manager_confirmed` 排除未确认负样本且勾选「确认为无目标」后预检 `ready=true`。
  - **D2c 个人版默认模型可用与禁用**：在已有老项目后注册推理服务并新建项目，`project_ml_backend_pool` 绑定行数为 `0`，新老项目在 `GET /projects/:id/ml-backends`、`/admin/preannotate-summary` 与设置页均自动显示 `1 / 1` 在线；对新项目显式禁用后，新项目列表清空、预标注摘要移除、试跑返回 `404`，浏览器设置页刷新保持 `0 / 1` 并展示个人版弹窗说明，而老项目不受影响。
  - 复验结束后已关闭 `agent-browser`、停止全部隔离进程、清理 `/tmp/yoao-d1d-d2bc-live` 并回收 3 个并行 subagent worktree，确认零残留端口与进程。

### 本轮剩余平台与集成边界（Linux 第二批结束时）

- **Windows x64 / macOS arm64 第二批实机未覆盖**：macOS arm64 第二批实机验证与修复见下方记录；Windows x64（`NtCreateFile` 卷/junction/盘符变化与 D1a/D3a 跨端运行库）仍需在目标平台实机验证。
- **独立推理路由服务联合试跑**：最小实机栈未拉起独立 `apps/inference` 路由 sidecar，D2c 完整路由 sidecar 与批量预标注实机链路将在 D3b 完整运行时整合时联合验收。

## macOS arm64（Apple M4 Pro）D1d / D2b / D2c 实机验证、缺陷修复与浏览器复验

2026-12-25，macOS 27.2.1（Darwin 27.2.0 `arm64`，Apple M4 Pro 14 核 / 48 GiB），本地 `dev` 基线 `f6eda643c`（已合并第一批 macOS 修复 `9160feea7` 与第二批 Linux 交付 `aa401b433`、`44bbee4cb`、`796180d95`、`197c6362d`，Alembic 单头 `0004`）。所有数据库与端到端复验均在零 Docker 隔离目录与独立回环端口（`15481`、`15482`、`16398`、`19028`、`18082`、`15182`、`18099`）执行，不触碰日常开发库与运行中的 8000 端口服务；结束后全部临时进程、端口、数据库与浏览器会话均已清理。

### 基线暴露的 5 项 macOS 缺陷与修复清单

1. **D1d-1 / D1d-2 macOS SIP 顶层符号链接拒收（`native/crates/yoao-os/src/safe_root.rs`、`native/crates/yoao-host/src/grants.rs`、`packages/filesystem-read/src/yoao_filesystem_read/roots.py`、`apps/api/app/services/folder_grants.py`）**：
   - 基线 `cargo test --workspace --exclude yoao-native-py` 在 macOS 失败 2 项（`grants::tests::grant_relocate_revoke_and_reverify_lifecycle` 与 `safe_root::tests::open_rejects_escape_and_symlinks`）：Darwin 将 `/tmp`、`/var`、`/etc` 作为 SIP 根属符号链接指向 `private/{tmp,var,etc}`，`std::env::temp_dir()` 返回 `/var/folders/...`，从 `/` 逐段 `openat(..., O_NOFOLLOW)` 直接报 `symlink_rejected`。
   - 修复：在 `/` 到 `root_fd` 的顶层段解析中新增仅限 macOS 的 SIP 校验路径（仅当 `fstatat(slash_fd, comp, AT_SYMLINK_NOFOLLOW)` 为 `st_uid == 0` 符号链接且 `readlinkat` 精确命中 `private/{tmp,var,etc}` 时改走 `private/<comp>`）；`root_fd` 下方及一切用户符号链接仍严格拒绝。`yoao-host grants grant/relocate` 与 `folder_grants.py` 同步规范化 `canonical_root` 为 `/private/...` 以对齐 `realpath` 与 Seatbelt 规则；规范化前先执行 `validate_absolute_root` 并使用单前缀去斜杠与保留尾斜杠，确保 `/tmp/`、`///tmp/foo`、`//var/foo` 与 `/tmp/foo/` 仍由 `RootSpec` 拒绝（独立复审发现并收口）。补充 Rust 与 Python 测试覆盖悬空符号链接、根内同名 `var` 符号链接及非法斜杠输入拒收。
2. **D1d-1 纯 Python 回退缺少 Darwin `host_identity()`（`packages/filesystem-read/src/yoao_filesystem_read/roots.py`、`packages/filesystem-read/README.md`）**：
   - 基线在未安装 `yoao_native` wheel 时，`roots.py::host_identity()` 在 macOS 返回 `None`，与 Rust `yoao-os` 的 `kern.bootsessionuuid` 不一致。
   - 修复：新增带显式 `.argtypes`/`.restype` 的 Darwin `ctypes` `sysctlbyname("kern.bootsessionuuid")` 实现，与 `yoao_native` wheel 输出逐字节一致的 64 位十六进制 SHA-256 `host_id`；同步更新 `packages/filesystem-read/README.md` 过期 Linux-only 描述，补充 `test_macos_sip_root_prefix_and_host_identity_parity`。
3. **D1d-3 视频派生与导出探针残留 `/proc/self/fd` 硬编码（`apps/api/app/workers/media_derivatives.py`、`apps/api/app/services/exporting/video_probe.py`、`apps/api/app/services/media_probe.py`、`apps/api/app/workers/{media,media_frames,media_chunks}.py`）**：
   - 基线在 macOS 实跑真实 H.264 MP4 时，`media_derivatives._samples` 报 `FFProbeError: /proc/self/fd/3: No such file or directory`，`exporting/video_probe.inspect` 报 `video_export_probe_failed`，且非 Linux 下 `pass_fds == ()` 会跳过 `run_process` 策略参数校验、`is_imkh_video` 存在空 `fds[0]` 越界。
   - 修复：统一改为 `with verified_media_input(stage) as media_input:`，将可选 `verified_input` 透传至 `media_probe`、`media`、`media_frames`、`media_chunks` 与 `video_probe._capture` 保持统一解码策略与单测调用兼容，并修复 `is_imkh_video` 空 `fds` 保护。补充 `test_video_derivatives_and_export_probe_use_verified_staging_without_proc_fd`。
4. **D1d-3 macOS ColorSync sRGB ICC 路径缺失（`apps/api/app/workers/image_pyramid.py`）**：
   - 基线 `_resolve_srgb_profile()` 仅检查 Linux `/usr/share/color/icc/...`，对含内嵌 ICC 的图片在 macOS 抛出 `ImagePyramidError("color_profile_unavailable")`。
   - 修复：增加 `/System/Library/ColorSync/Profiles/sRGB Profile.icc` 候选并实测通过带空格路径的 `pyvips` `icc_transform` 转换，补充 `test_image_pyramid_resolve_srgb_profile_includes_macos_colorsync`。
5. **OpenAPI 快照同步（`apps/api/openapi.snapshot.json`）**：
   - 第一批 macOS 修复提交 `9160feea7` 为格式适配器新增 `official_macos_sandbox` 与 `third_party_macos_sandbox` 枚举后快照未同步，导致 `export_openapi.py --check` 失败；已重新导出并校验通过。

### 修复后自动化测试与原生内核挂载验证（macOS arm64）

- **Rust workspace 与原生 wheel**：`cargo test --workspace --exclude yoao-native-py --no-fail-fast` **16/16 passed**（`yoao-os` 12 + `yoao-host` 4，1 ignored 辅助休眠用例）；`cargo clippy -p yoao-host --no-deps --all-targets -- -D warnings` 0 警告（注：`yoao-os` 在 Rust 1.100 下存在 11 项既有 `div_ceil`/`unnecessary_cast`/`unnecessary_sort_by` clippy 提示，均非本轮引入）；重新编译 `native/target/release/yoao-host` 与 `yoao_native-0.1.0-cp312-cp312-macosx_11_0_arm64.whl` 并实装验证。
- **真实 macOS `hdiutil` 内核镜像跨卷与拔盘实测**：挂载两张真实 HFS+ 磁盘镜像（独立 `st_dev`），验证授权卷内符号链接/跨卷路径均触发 `path_boundary_rejected`（native wheel 与纯 Python 回退一致）；验证 `yoao-host grants grant` -> `hdiutil detach` -> `reverify` 转入 `paused_offline` -> 重新挂载 -> `reverify` 恢复 `active`。
- **真实 H.264 MP4 与内嵌 ICC PNG 媒体复现**：验证 `image_pyramid._resolve_srgb_profile()` 命中 ColorSync 并完成 `pyvips` ICC 转换、`content_snapshot._inspect_video`、`exporting/video_probe.inspect`、`media_derivatives.{_samples,_metadata,_chunk}` 与 `extract_video_frame_image` 在 macOS 无 `/proc/self/fd` 下全部通过，且结束后暂存配额 `quota.used_bytes == 0`。
- **非数据库 Python（native wheel 与纯 Python 回退双跑）**：`packages/filesystem-read/tests/test_stage.py`（7/7）、`apps/api/tests/{test_media_input_staging,test_video_probe,test_video_recorder_playback}.py`（24/24）、`apps/inference/tests/test_routing.py`（39/39）。
- **OpenAPI 与 Python SDK 契约**：`scripts/ops/export_openapi.py --check` 通过，`packages/python-sdk/tests/test_openapi_contract.py` **15/15 passed**；全量改动 Python 文件 `uvx ruff==0.15.22 check` 与 `format --check` 零错误。
- **隔离原生 PostgreSQL 16.16 数据库套件（24 文件，含 `yoao_native` wheel）**：18 个第二批核心 DB 套件（同 Linux 台账口径以 `-k "not test_real_storage_materialization_retry_preserves_originals"` 排除 1 项需常驻 S3 的既有测试）+ `test_video_probe`、`test_video_recorder_playback`、`test_video_export_authority`、`test_video_derivative_task_fence`、`test_native_pyramid_read_permits`、`test_original_playback_response` 共 **224/224 passed**（0 failed，0 errors）。
- **Web 质量与全量单测（本轮未改动 `apps/web`，于基线验证）**：`pnpm --filter web typecheck`、`pnpm --filter web lint`（含 5 项设计/样式守卫）与全量 Vitest（**519 文件，3,898 tests passed**）全部通过。

### 隔离零 Docker 实机端到端与 `agent-browser` 复验（macOS arm64）

独立环境：PostgreSQL 16.16 `:15482`（`yoao_mac_b2_personal`，Alembic `0004`）+ Valkey 9.2.2 `:16398` + 官方 macOS arm64 RustFS 1.1.0 `:19028`（版本化桶 `yoao-mac-b2`）+ 本地 Protocol v2.2 模拟推理 HTTP 服务 `:18099` + FastAPI `:18082`（`YOAO_EDITION=personal YOAO_RUNTIME=host`）+ Celery `prefork` Worker（`mac-b2-worker@local`，队列 `default,media,image-pyramid,cleanup`，心跳间隔 2s）+ Vite `:15182` + `yoao-host` + `agent-browser --session mac-b2-personal`：

- **D1d 免重启授权、真实 Celery 扫描/视频派生与撤权/重授**：
  - `yoao-host grants grant --handle mac_photos --path /tmp/yoao-mac-b2-live/user_photos_中文` 自动规范化为 `/private/tmp/...`；未重启 FastAPI/Celery 即在 `GET /storage-locations/roots` 返回 `['mac_photos']`，Valkey `celery:hb-meta:mac-b2-worker@local` 上报 `filesystem_roots: ["mac_photos"]`、`filesystem_root_revisions: {"mac_photos": 1}` 且零宿主绝对路径泄漏。
  - 经真实 Celery Worker 完成目录探测（`list/read/range=verified`）、扫描与 `reference` 模式登记（`icc_photo_中文.png` `640×480`、`large_pyramid_中文.png` `4096×4096`、`clip_中文.mp4` `320×240` 12 帧）；验证原图直读 `200`（SHA-256 精确一致）、目录预览缩略图 `200`（WebP）、真实 Celery `media_derivatives` 生成视频清单（`10.0 fps / 12 frames / 1200 ms`）与分片二进制（`11,140 B`），RustFS 对象桶零原图副本且零 `yoao-media-stage-*` 泄漏。
  - 未重启服务执行 `yoao-host grants revoke --handle mac_photos`：API `roots` 立即清空、原图直读立即返回 `409 root_grant_revoked`、Valkey 心跳 3.5s 内移除 `mac_photos`；随后重授同一句柄升至 `grant_revision=3`，旧位置（绑定 `root_revision=1`）读取仍返回 `409 root_revision_changed`，心跳更新为 `{"mac_photos": 3}`。
- **D2b 个人工作流、浏览器工作台与训练选样**：
  - 免密冷启动（`users=1`）；`AccountMenu` 显示「个人版」，侧栏隐藏成员/审核/审计/绩效入口，直访 `/users`、`/audit`、`/review`、`/projects/:id/review` 重定向 `/unauthorized`，对应团队 API 返回 `404`。
  - 真实走通 5 步建项向导（无成员步骤，第 4 步显示个人版默认模型提示）；在标注工作台打开引用原图（3 canvases）与引用视频（`video` + 4 canvases，零控制台错误）；经 `agent-browser network route --abort` 模拟保存失败时界面提示「保存失败，任务未完成 — 当前仍有未保存草稿，请先保存后再完成」且数据库保持 `pending`；恢复网络保存 `car` 矩形框并点击「完成」后数据库写入 `status='completed'` 且 `reviewer_id/reviewed_at/review_outcome` 均为 `NULL`；完成态展示「已完成 · 任务已锁定」（无审核横幅），点击「继续编辑」重开并再次完成，重复 `POST /tasks/{id}/submit` 幂等 `200`。
  - 浏览器打开「训练数据」->「准备新版本」：标注纳入方式锁定为「个人确认（仅已完成任务）」（禁用 `reviewed`，API 传入 `mode="reviewed"` 返回 `422 personal_confirmation_required`）；勾选含框正样本与无标注图片时，未勾「确认为无目标」触发排除（正样本 1 / 负样本 0 / 排除 1），勾选「确认为无目标」后预检即时通过（正样本 1 / 负样本 1 / 排除 0，零页面错误）。
- **D2c 个人版默认可用、模态过滤、显式禁用与漂移守卫**：
  - `POST /api/v1/admin/ml-integrations/connect/inspect` 实连本地 Protocol v2.2 服务（含 `X-YOAO-GPU-Health-Challenge` 响应头回显）返回 `200 ready`；经 `InferenceTopologyData` 登记兼容图像服务 `Mac Local YOLO11s` 与不兼容点云服务 `Mac PointCloud 3D` 后新建 `Mac New Project`（注：该最小实机栈未拉起独立 `apps/inference` 路由 sidecar，与 Linux 第二批同口径）。
  - 数据库 `project_ml_backend_pool` 初始绑定为 `0` 行；建于注册之前的 `Mac Old Project` 与之后的 `Mac New Project` 均自动仅见 `Mac Local YOLO11s`（自动排除点云服务，对点云服务调用 `predict-test` 返回 `404`），`/admin/preannotate-summary` 同步覆盖新老项目。
  - 浏览器打开 `Mac New Project` 设置页「模型服务」显示 `1 / 2`（注：因最小实机栈未拉起独立 `apps/inference` `backend_control` sidecar，详情探测请求 `GET .../setup` 在禁用前返回 `502`，禁用后即时变为 `404`），点开「管理模型服务」弹窗展示个人版说明并取消勾选 `Mac Local YOLO11s`，刷新页面保持 `0 / 2`；此时新项目 `GET /ml-backends` 为空、`predict-test` 返回 `404`、摘要移除、绑定表仅记一条 `enabled=false`，而 `Mac Old Project` 保持 `1 / 1` 不受影响。
  - 将 `Mac Local YOLO11s` 的能力漂移为 `point_cloud` 后，`Mac Old Project` 立即停止列出该服务、`predict-test` 返回 `404` 且从预标注摘要移除。
- **附记（本次范围外观察）**：个人版界面个别文案仍残留非阻塞团队字样（全局搜索占位符含「成员」、项目列表筛选与项目基本信息状态下拉仍含「待审核」、基本信息页右上角仍显示「审计追溯」链接但路由本身已拦截），以及 `apps/storage-agent/tests/test_pairing.py` 的 6 项失败系文档明确的 Linux-only `renameat2(RENAME_NOREPLACE)` 站点 Agent 边界；上述均保持不扩 scope，留待后续清理。
- 复验结束后已停止全部隔离进程与 Vite 后台任务、关闭 `agent-browser` 并删除临时目录，核查全部测试端口、进程与会话均零残留。

### 剩余平台与阶段边界（第二批结束时）

- **macOS 阶段边界**：D1d 安全作用域书签（security-scoped bookmarks）真实持久化将在 D4a Electron 壳层闭环；发行包 `@rpath`、LGPL FFmpeg、CC0 ICC 与签名公证留待 D3b/D4c。
- **Windows x64（尚未实机验证）**：`NtCreateFile` 卷/junction/盘符变化、以及 D1a/D3a 原生队列与 Celery `prefork` 阻断项仍需在实机 Windows 验证。

## D3b-1 与 D1b 并行实施、集成修复与 macOS arm64 复验

2026-12-25，macOS 27.2.1（Darwin 27.2.0 `arm64`，Apple M4 Pro 14 核 / 48 GiB），基于本地 `dev` 基线 `79e23063d`，在两个隔离 worktree（`worktree-agent-d3b1` 与 `worktree-agent-d1b`，写域完全正交、零 Alembic 迁移）并行完成 **D3b-1**（`c47364c8e`）与 **D1b**（`c615336d7`）并无冲突合入 `dev`，随后完成 OpenAPI/SDK/前端类型同步、实机发现的 3 处集成缺陷修复与全量复验，并回收临时工作树与分支。

### D3b-1 一条命令启动并回收完整运行时（`c47364c8e` + 集成修复）

- **原生协议探针、有序启停与回滚**（`native/crates/yoao-host/src/{probe,plan,receipt,supervisor,main}.rs`）：
  - 新增 `probe.rs` 实现真实协议就绪探针（PostgreSQL v3 SSLRequest `'S'/'N'`、Redis/Valkey RESP `AUTH`+`PING` -> `+PONG`、HTTP 状态码、TCP 与进程存活）及子进程早退快速失败；
  - `LaunchPlan` schema v2 支持 `infra_services` -> `init_steps` -> `services` 依赖拓扑、`loopback_only`、`data_ownership`（拒绝接管团队库与开发默认密钥/`dev-bootstrap.py`）与数据驱动的 `PrivilegeManifest`（Rust 直接校验 Python 导出的权限清单，不维护第二张权限表）；
  - 启动任一步骤失败均按精确逆序排空回滚，保留用户数据并写出脱敏 `last-failure.json`；`yoao-host down` 按精确逆序停止并报告 `stopped_order` 与零残留进程。
- **单一事实源导出与统一回环网关**（`apps/api/app/assembly/runtime_manifest.py`、`apps/api/app/core/loopback_gateway.py`、`apps/api/app/main.py`、`scripts/ops/{yoao_runtime_config,yoao_host,yoao-host}.py`）：
  - `export_subscription_and_privilege_plan()` 从 `runtime_manifest.py`、`queue_routes.json` 与版本化 Beat 计划统一导出队列覆盖、角色凭据与最小权限，并将 `LOCAL_SESSION_BOOTSTRAP_SECRET` 严格限定在 `api`；
  - `loopback_gateway.py` 在 `YOAO_RUNTIME in {"host", "desktop"}` 下统一托管 SPA 静态资源与 S3/媒体反向代理（保留原始 percent-encoded 路径、查询串与预签名 `Host` 头，拒绝双重解码路径穿越且不劫持 `/api`/`/ws`/`/health`/`/metrics`）。
- **实机联调捕获并修复的缺陷**：
  1. `scripts/ops/yoao_host.py` 原为 `api` 配置 `/health` 就绪探针，但 `/health` 会等待尚未启动的 Celery Worker（`celery-worker` 依赖 `api`），在真实栈上形成启动死锁；已改为 `/health/db`（实测 FastAPI + PostgreSQL 连接池就绪且不依赖 Worker）。
  2. `native/crates/yoao-host/src/probe.rs` 原固定单次 `io_timeout = 500ms`，冷启动 HTTP 探针易触发 `EAGAIN (os error 35)`；已调整为受总 `deadline` 约束的 `min(remaining, 2000ms)`。
  3. `scripts/tests/test_d3b1_full_runtime.py` 中 `worker-crash` 桩脚本原用 Python 解释器启动，负载高时可能晚于 400ms 宽限期退出导致偶发抖动；已改为确定性 `#!/bin/sh` 快速退出脚本。

### D1b 按真实设备安装和运行模型（`c615336d7` + 集成修复）

- **CPU / CUDA / MPS 契约与防伪造边界**（`packages/python-sdk/src/yoao_inference_contract/plugin.py`、`apps/api/app/schemas/training_hub.py`、`apps/api/app/services/{plugin_installation_observation,training_runs,training_node_registry,training_node_provisioner,training_adapters}.py`、`apps/api/app/api/v1/{admin_plugin_deployments,training_runs}.py`）：
  - 统一 `InferenceComputeDevice = Literal["cpu", "cuda", "mps"]`，在探测、目录解析、节点槽位与插件摘要中同时上报 `configured_device`、`available_devices` 与 `effective_device`；
  - 强约束 MPS 禁止伪造 `GPU-*` CUDA UUID、CUDA 显存预算与容器执行模式，拒绝 CUDA/MPS 静默降级至 CPU（`cpu_fallback_supported=True` 或 `effective_device="cpu"` 均拒收）；冻结训练任务按设备类型严格隔离领取且不篡改已冻结设备身份。
- **macOS Apple Silicon 实机硬件探测与执行器隔离**（`apps/training-executor/training_executor/{worker,plugin_runner,observability}.py`）：
  - `TRAINING_DEVICE_KIND` 扩展支持 `mps`/`cuda`/`cpu`，`_probe_apple_mps()` 通过真实 macOS `sysctl` 探测芯片型号与统一内存并校验 `torch.backends.mps`（非 Darwin/arm64 fail-closed）；`ProcessSampler` 在 MPS/CPU 下不调用 `nvidia-smi`；`plugin_runner.py` 为 MPS 注入 `PYTORCH_ENABLE_MPS_FALLBACK=0` 与 `YOAO_TRAINING_DEVICE=mps`。
- **安装前兼容提示与轮子清单核查**（`packages/python-sdk/src/yoao/plugin_artifact_cache.py`、`apps/api/app/services/{plugin_image_resolver,plugin_deployment_candidates}.py`、`apps/web/src/{api/adminTrainingNodes.ts,api/adminMlIntegrations.ts,pages/PluginMarket/*,utils/mlBackendCompute.ts}`）：
  - 不支持目标错误结构化返回 `requested_device`、`available_devices` 与 `requires_explicit_fallback_consent`；同步 `openapi.snapshot.json` 与 `pnpm --filter web codegen` 后补齐 `adminMlIntegrations.ts` 的 `mps` 枚举与 `FormatAdapterInstallModal.tsx` 的 macOS Seatbelt 隔离后端标签。
  - 核查结论：`.github/actions/stage-inference-wheels/manifest.json` 位于外部 `YOAO-Plugins` 仓库；本仓内 `packages/requirements-plugin-runtime.txt` 与 `packages/python-sdk/uv.lock` 均锁定同一 `yoao-plugin-sdk==0.1.0` SHA-256（`c9dc5fc71b05...`），无漂移。

### 集成测试与 macOS arm64 实机验证结果

- **Rust workspace**：`cargo test -p yoao-host -- --test-threads=1`（**10/10 passed**）与 `cargo test -p yoao-os`（**12/12 passed**，1 ignored）；`cargo clippy -p yoao-host --no-deps --all-targets -- -D warnings` 0 警告；已编译 `native/target/release/yoao-host`。注：`yoao-host` 多线程并发运行测试时偶发 `yoao-os/src/process.rs` 跨线程 `reap_zombie_child` 抢收子进程 `ECHILD`，单线程测试稳定 10/10，后续可单独收敛 `find_launch_descendants` 不回收非目标子进程。
- **OpenAPI / SDK / 前端**：`scripts/ops/export_openapi.py --check` 通过；`packages/python-sdk/tests/{test_plugin_device_contract,test_plugin_artifact_cache,test_plugin_receipt,test_plugin_runtime_evidence,test_trainer_plugins,test_openapi_contract}.py` **42/42 passed**；`pnpm --filter web codegen`、`typecheck`、`lint` 与 PluginMarket Vitest（4 文件 **51/51 passed**）全部通过。
- **训练执行器、API 与宿主测试**：`apps/training-executor/tests/`（7 核心文件 **34/34 passed**；另有既有 `test_remote_sync_and_reconnect.py` 1 项 Linux `/proc` 用例在 macOS 失败，属既有范围外）、`apps/api/tests/{test_plugin_device_models,test_plugin_protocol_identity}.py`（**9/9 passed**）、`scripts/tests/{test_d3b1_full_runtime,test_d1a_native_and_host,test_yoao_host,test_yoao_init,test_dev_bootstrap}.py`（**59 passed, 3 skipped, 20 subtests passed**）。
- **隔离原生 PostgreSQL 16.16 数据库套件（8 文件）**：`test_plugin_device_models`、`test_plugin_target_artifacts`、`test_plugin_deployments`、`test_plugin_availability_and_removal`、`test_training_node_provisioning`、`test_training_runs`、`test_inference_address_connect`、`test_trained_models` 共 **139/139 passed**。
- **Apple M4 Pro 实机验证**：
  - **D1b 真实 MPS/CPU 探测与小训**：`_probe_apple_mps()` 实测返回 `{'mps_device_id': 'mps:0', 'mps_chip_name': 'Apple M4 Pro', 'unified_memory_mb': 49152, 'mps_torch_verified': False}`（无 `torch` 的执行器 venv）；`apps/yolo-backend/.venv`（PyTorch 2.12.0，`mps_built=True, mps_available=True`）实跑 CPU 与 `mps:0` 小型线性回归训练均收敛（CPU loss `5.3669 -> 0.0062`，MPS loss `3.5494 -> 0.0144`）。
  - **D3b-1 真实 `yoao-host` 零 Docker 全生命周期**：在空临时目录 `/private/tmp/yoao-d3b1-live-smoke` 下经单条 `yoao-host up` 依次拉起真实 PostgreSQL 16.16（PG SSLRequest 探针）、Valkey 9.2.2（RESP `AUTH+PING` 探针），执行 `create-db` + `alembic upgrade head`（`0001 -> 0004`），再拉起 FastAPI（`/health/db` `200 / 2.0ms`、`/health/redis` `200 / 1.9ms`、统一回环网关 SPA `/` `200`）；`yoao-host down` 按精确逆序 `["api", "queue", "postgres"]` 回收，`leftover_owned_processes=[]` 且全部端口零残留；并实证了启动失败时的自动逆序回滚（PG16 收到 smart shutdown 完成 checkpoint 退出）。

- **Linux x86_64 + NVIDIA CUDA 实机对照（`dell`，Ubuntu 22.04，NVIDIA GeForce RTX 4060 Laptop GPU `GPU-58863733-f399-e302-3980-de3a0ead6df1` / 8188 MiB / Driver 580.196.07，基线 `23eca3307`，零触碰日常 5432/6379/9000/8000 服务）**：
  - **Rust workspace**：`cargo test --workspace --exclude yoao-native-py -- --test-threads=1` **21/21 passed**（`yoao-host` 10 + `yoao-os` 11，1 ignored）；`cargo clippy -p yoao-host --no-deps --all-targets -- -D warnings` 0 警告；`cargo build --release -p yoao-host` 编译通过。
  - **Python 与隔离 PG16 套件**：SDK 6 文件 **42/42 passed**；训练执行器全部 8 文件（含 Linux `/proc` 身份与设备探测）**42/42 passed**；API 非 DB **9/9 passed**；宿主与 D3b-1 5 文件（含 Linux `bwrap` 隔离用例）**61 passed, 1 skipped, 25 subtests passed**；隔离原生 PG16（`:15485`）8 文件 **139/139 passed**。
  - **D1b 真实 NVIDIA CUDA 探测与离线小训**：`_probe_nvidia_gpu("GPU-58863733-...")` 精确命中 `NVIDIA GeForce RTX 4060 Laptop GPU` / `580.196.07`，错误 UUID 拒收，Linux 下 `_probe_apple_mps()` 按预期 fail-closed（`Apple Silicon MPS requires macOS arm64`）；离线缓存 PyTorch `2.10.0+cu128`（CUDA 12.8）实跑 CPU（loss `5.3669 -> 0.0062`）与 `cuda`（loss `2.6456 -> 0.0360`）小型训练均收敛。
  - **D3b-1 真实 Linux `yoao-host` 全栈启停（PG16 + RustFS 1.1.0 + Redis + Alembic + FastAPI/SPA）**：在空临时目录 `/tmp/yoao-linux-d3b1-live` 下经单条 `yoao-host up` 依次拉起 PostgreSQL 16（SSLRequest 探针）、RustFS 1.1.0（HTTP 探针）、Redis（RESP `AUTH+PING` 探针），执行 `create-db` + `alembic upgrade head`，拉起 FastAPI（`/health/db` `200 / 2.1ms`、`/health/redis` `200 / 1.1ms`、统一回环网关 SPA `/` `200`）；`yoao-host down` 按精确逆序 `["api", "queue", "object-storage", "postgres"]` 回收，`leftover_owned_processes=[]` 且全部隔离端口与临时目录零残留。

### 剩余平台与阶段边界（D3b-1 / D1b 结束时）

- **D3b 后续**：D3b-1 尚待补齐含 8 组 Celery Worker/Beat/Runner/独立 `apps/inference` sidecar 的无源码空目录导入->标注->金字塔->导出->冷重启对照及 Windows x64 实测；D3b-2（`export`/`image-pyramid` 按需启停对照）尚未实施。
- **D1b 后续**：`YOAO-Plugins` 外部仓库 `.github/actions/stage-inference-wheels/manifest.json` 跨仓同步与真实官方插件 MPS/CUDA/CPU 逐组合公布矩阵待补齐。

## D1c 与 D1e 并行实施、集成回归与双端实机复验（macOS arm64 + Linux `dell` RTX 4060）

2026-12-26，基于本地 `dev` 基线 `79435c08c`，在两个隔离 worktree（`worktree-agent-d1c` 与 `worktree-agent-d1e`，写域完全正交、零 Alembic 迁移、零 OpenAPI 变更）并行完成 **D1c**（`9907cc508`）与 **D1e**（`d83b69f10`）并无冲突合入 `dev`（`77b93277d`），随后在 macOS arm64（Apple M4 Pro）与 `dell`（Ubuntu 22.04 x86_64，NVIDIA GeForce RTX 4060 Laptop GPU `GPU-58863733-f399-e302-3980-de3a0ead6df1` / CUDA 12.8）完成双端自动化与真实硬件实机验证，并回收全部临时工作树与分支。

### D1c 单卡训练优先，结束后恢复推理（`9907cc508`）

- **单卡互斥与条件恢复协调器**（`apps/inference/src/yoao_inference/gpu/{resource,contracts,policy,training_handoff,dispatch,manager}.py`、`apps/api/app/services/training_runs.py`、`apps/training-executor/training_executor/{worker,observability}.py`）：
  - 统一物理设备标识（CUDA `GPU-*`/`MIG-*` 与 Apple Silicon `mps:<n>` 规范化），不另建调度服务；新增 `TRAINING_PREEMPTED`（503 + `Retry-After`）、`EXTERNAL_CONFLICT`（409）与 `TRAINING_EXIT_UNVERIFIED`（409）。
  - `GPUTrainingHandoffCoordinator` 按设备串行锁与持久化状态文件（`JsonFileHandoffStateStore`）执行 `抢占拦截新推理 -> 快照受管实例与修订 -> 排空在途执行 -> 卸载并核验物理资源回收 -> 独占训练（单调 handoff_generation） -> 证实训练退出 -> 条件恢复`。
  - 外部未受管进程冲突直接返回 `external_conflict`（绝不误杀未知进程）；无法证实训练退出时保留 `EXIT_UNVERIFIED` 占用并提示人工核实，不阻塞同机其他 GPU；训练期间被停用、移除或升级到新修订的实例绝不按旧状态复活；重复恢复幂等并拒绝旧代回执。
  - Apple Silicon MPS 单独实现 `evaluate_mps_memory_pressure()` 与 `sample_mps_unified_memory_pressure()`，不套用 CUDA 独立显存阈值。

### D1e 同机训练复用冻结数据（`d83b69f10`）

- **内容寻址只读视图与 CoW/去重物化**（`apps/api/app/services/training_dataset_local_view.py`、`apps/api/app/workers/training_dataset.py`、`apps/training-executor/training_executor/{local_dataset_view,files}.py`）：
  - 在既有 `TrainingDatasetVersion` 与 `training_dataset_bridge` 契约之上构建同机只读冻结视图（`blobs/<sha[:2]>/<sha>` + `views/<project>/<version>/view.json` + `pins/` + `revoked_roots.json`），严格按「复用既有不可变 blob -> CoW 克隆（macOS APFS `clonefile(CLONE_NOFOLLOW)` / Linux `FICLONE`） -> 去重拷贝」优先级物化，严格校核 inode 绝不对可变用户原图建硬链接。
  - 执行器 `load_frozen_dataset_view` 命中同机视图时 `zip_downloads=0 / zip_extracts=0`，逐成员核验 SHA-256 与分区一致性（分区差异 = 0）；跨机或视图缺失时自动回退已验证归档路径；篡改摘要、符号链接越根或已撤销目录授权直接硬拒绝（不静默降级）。
  - 并发训练通过租约 `acquire_view_pin` / `renew_view_pin` / `release_view_pin` 保护在用 blob 不被 `collect_garbage()` 回收。

### 双端自动化与真实硬件实机验证结果

- **macOS arm64（Apple M4 Pro，APFS）**：
  - `scripts/ops/export_openapi.py --check` 一致；`apps/inference/tests/` **301/301 passed**；`apps/api/tests/{test_gpu_training_handoff,test_training_dataset_local_reuse}.py` **8/8 passed**；`apps/training-executor/tests/{test_gpu_training_handoff,test_local_dataset_view,test_device_detection}.py` **12/12 passed**。
  - **D1c M4 Pro 统一内存实测**：`sample_mps_unified_memory_pressure()` 实测返回 `total_mb=49152, available_mb=18413, pressure_level='normal'`，`evaluate_mps_unified_memory_guard()` 返回 `(True, 'mps_unified_memory_ok')`。
  - **D1e APFS `clonefile` 实测**：`build_local_frozen_view` -> `load_frozen_dataset_view` 实测命中 `cow_clone=3`（与源文件 `st_ino` 不同、零硬链接）、`allocated_bytes=0`、`zip_builds=0 / zip_downloads=0 / zip_extracts=0`。
- **Linux x86_64 + NVIDIA RTX 4060（`dell`，CUDA 12.8，ext4 非 CoW 分区）**：
  - `apps/inference/tests/` **301/301 passed**；`apps/training-executor/tests/` 全量 **49/49 passed**（0 failed）；隔离原生 PG16（`:15487`）5 文件（`test_gpu_training_handoff`、`test_training_dataset_local_reuse`、`test_training_runs`、`test_training_datasets`、`test_training_dataset_references`，不含仅限 GitHub-hosted runner 的实时 S3 验收用例）**64/64 passed**。
  - **D1c 真实 RTX 4060 单卡交接实机演练**（`JsonFileHandoffStateStore` + 实时 `nvidia-smi` + 离线 PyTorch `2.10.0+cu128` CUDA 进程）：
    - 正常完成链路：受管推理占用 RTX 4060（234 MiB）-> 抢占排空与显存回收耗时 **355.2 ms**（`nvidia-smi` 计算进程归零）-> 训练期间新推理被 `gpu_training_preempted`（`retry_after=2s`）拦截 -> 真实 CUDA 训练进程独占运行（**0 次物理重叠**）-> 证实退出后自动条件恢复耗时 **832.7 ms**，新推理重新占用 RTX 4060。
    - 崩溃恢复链路：对训练进程发 `SIGKILL` 并模拟期间实例升级至 `rev-2`，`recover_training_handoff` 证实退出并跳过已升级实例（`restored=(), skipped={'backend-1': 'upgraded'}`），零旧状态复活。
    - 外部冲突链路：启动未受管外部 CUDA 进程（64 MiB）后发起抢占，直接返回 `status='external_conflict'` 且外部进程保持存活（`external_pid_alive=True`，零误杀）。
  - **D1e Linux ext4 非 CoW 回退与复用实机演练**：首次冻结自动回退 `dedup_copy=3`（`allocated_bytes=331776, zip_builds=0`）；相同内容二次冻结命中 `reused_immutable=3`（`allocated_bytes=0, zip_builds=0`）；改写并删除用户原图后执行器以 `mode='local_readonly_view'` 加载（`zip_downloads=0, zip_extracts=0, verified_members=3`），3 份冻结图像 SHA-256 与原图逐字节一致；持 pin 期间 `collect_garbage()` 保留全部 3 个在用 blob（`deleted_blobs=(), freed_bytes=0`）。

## D4a-1 桌面壳与会话（`apps/desktop`，macOS arm64 实机冒烟复验）

2026-12-26，macOS 27.2.1（Darwin 27.2.0 `arm64`，Apple M4 Pro），基于本地 `dev` 基线 `7d6ee3da5`，新增 Electron 35 桌面壳工作区 `apps/desktop`（`@yoao/desktop`，复用 `apps/web` 与 D3b-1 `yoao-host`，不另起 Python `HostSupervisor`）：

- **安全边界与会话握手**（`apps/desktop/src/main/{security,hostBridge,index}.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/shared/ipc.ts`）：
  - 强制 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true`、`webviewTag: false`；`will-navigate` 与 `setWindowOpenHandler` 阻断跨源/非受信任导航（仅放行校验过的 `https://` 至 `shell.openExternal`）；全部 IPC 校验 `senderFrame.url` 仅接受授权回环 origin。
  - Preload 仅通过 `contextBridge` 暴露最小 API：`window.__YOAO_LOCAL_SESSION_BOOTSTRAP__.consumeBootstrapToken()`（对齐 `apps/web/src/api/localSession.ts`，由 `OneTimeBootstrapVault` 保证严格单次消费）与 `window.__YOAO_DESKTOP__`；零 `ipcRenderer`/Node 全局泄漏。
  - 启动页通过 `HostRuntimeController` 驱动 `yoao-host check -> up`，结构化展示阶段进度与故障组件归因、脱敏日志诊断与重试，中途退出自动 `abortStartup()` 触发 `yoao-host down`。
- **D1d 目录选择器与 K5/K6 生命周期**（`apps/desktop/src/main/{folderGrants,lifecycle,menu}.ts`）：
  - `FolderGrantBridge` 通过原生目录选择器委派 `yoao-host grants {grant,relocate,revoke,list}`，向渲染器仅返回不透明 `{ rootHandle, grantRevision, status, label }`（彻底剥离 `canonical_root` 与磁盘路径），取消操作无副作用；原生对话框开关同步广播焦点状态。
  - 单实例锁（二次启动恢复并聚焦现有窗口、零后台画布命令）、平台原生菜单（保留 macOS `Command+Q`/编辑/窗口系统角色，白名单命令仅在主窗口聚焦、可见、就绪且非原生对话框/休眠时派发，零 `globalShortcut`）、未保存更改退出守卫、托盘最小化与彻底退出（调用 `yoao-host down` 并在无法证实干净退出时保留可恢复回执并向用户提示）以及通知点击安全相对路由校验。
- **验证与实机结果**：
  - `pnpm --filter @yoao/desktop typecheck`、`pnpm --filter @yoao/desktop build`（esbuild 输出 `dist/main/index.cjs` 与 `dist/preload/index.cjs`）、`pnpm --filter @yoao/desktop test`（**18/18 passed**）与 `pnpm --filter web typecheck` 全部通过。
  - **真实 macOS arm64 Electron 35 二进制实机冒烟**：以本地临时回环 HTTP 服务拉起编译后的 `apps/desktop`（`--smoke-check`），在真实沙箱渲染进程内实测返回 `hasRequire=false, hasProcess=false, hasBuffer=false, platform="darwin", token1="yoao_lbt_smoke_mac_arm64", token2=null, popupBlocked=true`（`window.open("file:///etc/passwd")` 被拦截），进程以退出码 `0` 干净退出且零残留。

## D4a-2 与 D3b-2 并行实施、无冲突合入与 macOS arm64 实机复验

2026-12-26，macOS 27.2.1（Darwin 27.2.0 `arm64`，Apple M4 Pro），基于 `dev` 基线 `b43ba953a`，在两个完全正交写域的隔离 worktree 并行完成 **D4a-2**（`ddb9391cd`）与 **D3b-2**（`2ee33ac9e`）并无冲突合入 `dev`（`9482b4eba`），随后在主检出完成全量集成复验并清理临时工作树。

### D4a-2 受控资源直读（`yoao-asset://`，`ddb9391cd`）

- **Electron 协议与流式直读守卫**（`apps/desktop/src/main/{assetProtocol,index}.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/shared/ipc.ts`）：
  - 注册特权协议 `yoao-asset://`（`standard/secure/supportFetchAPI/stream`）并逐请求校验来源、授权令牌、会话代次、禁带 Cookie/Bearer/引导凭据与禁止重定向/路径穿越。
  - 覆盖全部 4 类受控资源：原件（`200` / `304`，校验 `content_id`/`sha256`/`owner_kind`/`size_bytes` 与逐资源 `(rootHandle, grantRevision)`，同修订号不同根零串读）、点云 LOD（`200` 清单 + 精确单节点 `206` / 错位或跨节点 `416`）、图像金字塔概览与瓦片（短期单对象许可，不暴露桶与磁盘路径）及 TIFF Worker 区间读（独立校验不可变版本与范围）。
  - 读前、分块流式传输中与交付前均复核撤权；撤权立即返回 `403`、中止在途流并广播撤权事件（绝不静默回退 Web HTTP URL），同步计量 `directBytesDelivered` 与 `apiMediaProxyBytes = 0`。
- **Web 传输引导与 Worker 显式同步**（`apps/web/src/api/{assetTransport,desktopAssetBootstrap}.ts`、`apps/web/src/pages/Workbench/stage/clientTileFallback.worker.ts`）：
  - 非桌面 Web 保持无副作用；桌面握手后注册 `yoao-asset://` 能力并将撤权与授权代次显式同步至 Web Worker（不依赖共享模块全局变量）。
- **API 短期单资源许可服务**（`apps/api/app/services/desktop_asset_grants.py`，零迁移）：
  - 纯 HMAC-SHA256 短期许可签发与核验（支持原件、点云 LOD 清单/节点、金字塔瓦片、TIFF 区间），支持按根句柄/会话/单许可即时撤权，零原始磁盘路径与对象存储凭据泄漏。
- **验证与实机结果**：
  - `@yoao/desktop`：`typecheck`、`build` 与 Vitest **25/25 passed**（`desktop.test.ts` 18 + `assetProtocol.test.ts` 7）；`apps/web`：`assetTransport`/`desktopAssetBootstrap`/`clientTileFallback.worker` **49/49 passed**、`typecheck` 与 `lint` 全部通过；`apps/api/tests/test_desktop_asset_grants.py` **3/3 passed**。
  - **macOS arm64 真实 Electron 35 二进制直读实测**：沙箱渲染进程经 `yoao-asset://local/...` 实读磁盘受控资源，实测 `origStatus=200 (1024 B)`、`condStatus=304`、`lod206Status=206 (bytes 16-31/32, 16 B)`、`lod416Status=416`、撤权后 `revokedEventCount=1` 且 `afterRevokeStatus=403`，全程 `directBytesDelivered=1040 B`、`apiMediaProxyBytes=0 B`、`HTTP_API_PROXY_BYTES=0 B`，退出码 `0`。

### D3b-2 按需启停对照（`export` 与 `image-pyramid`，`2ee33ac9e`）

- **Rust `yoao-host` 按需槽位控制**（`native/crates/yoao-host/src/{ondemand,plan,supervisor,main}.rs`、`scripts/ops/{yoao_host,yoao-host}.py`）：
  - 第一批仅将 `celery-worker-export` 与 `celery-worker-image-pyramid` 设为 `on_demand`，严格拒绝对基础设施及 `api`/`celery-beat`/`celery-worker`/`celery-worker-maintenance`/`celery-worker-gpu-control`/`celery-worker-jobs-recovery` 启用按需；零角色合并或跨组借权。
  - `yoao-host wake --service <name>` 经单槽文件锁保证并发唤醒最多启动 1 个实例且宿主绝不领取业务消息；`reconcile --service <name> --pending <count>` 覆盖丢通知与重投；`down` 逆序停止常驻与已唤醒实例且零残留。
- **Python 发布唤醒、队列对账与空闲排空状态机**（`apps/api/app/services/ondemand_worker_wake.py`、`apps/api/app/workers/ondemand_lifecycle.py`）：
  - 实现 `SUBSCRIBING -> READY -> ACTIVE -> DRAINING -> EXITED` 显式状态机，空闲时停止接单并排空在途/预取/未确认任务，排空中新任务到达自动恢复或触发重新唤醒；`PublicationFence` 保证崩溃/竞态下不重复发布成果；`TrainingExecutorLeaseGuard` 保持训练执行器与 Celery Worker 严格分离。
- **集成测试与 macOS arm64 真实对照实测**：
  - `cargo clippy -p yoao-host --no-deps --all-targets -- -D warnings` 0 警告；`cargo test --workspace --exclude yoao-native-py -- --test-threads=1` **24/24 passed**（`yoao-host` 12 + `yoao-os` 12，1 ignored）；`export_openapi.py --check` 一致；`pytest`（`test_desktop_asset_grants` + `test_ondemand_worker_lifecycle` + `test_d3b2_ondemand_workers` + `test_d3b1_full_runtime`）**21/21 passed**。
  - 同机真实 `yoao-host`（release）+ `valkey-server` 隔离对照结果：空闲进程数 **7 -> 5（-2）**；稳定空闲 RSS **347.05 MiB -> 170.05 MiB（-51.0%，通过降内存门禁）**；峰值 RSS **347.34 MiB -> 346.97 MiB**；冷启动 **257.34 ms -> 255.19 ms**；首个导出 **38.01 ms -> 118.50 ms**、首张瓦片 **35.07 ms -> 101.68 ms**；`jobs.recovery` p95 **0.59 ms -> 0.63 ms（106.8% <= 110%，零过期）**；`gpu.control` 中位数 **0.38 ms -> 0.36 ms**（p95 `0.57 ms -> 0.71 ms`，均在亚毫秒 `<1 ms` 区间内）。

### 剩余平台与阶段边界

- **后续阶段**：D4a-3（U4b 图形/硬解与真实桌面整体验收，含 2,000 万点八叉树 / 200MP 切片冷缓存与 H.264/HEVC 1080p/4K 硬解实测）、D4b（远端 GPU 休眠恢复）、D4c（三端签名公证打包与更新）以及 Linux/Windows Electron 与 Windows x64 实机验证均尚未实施。
