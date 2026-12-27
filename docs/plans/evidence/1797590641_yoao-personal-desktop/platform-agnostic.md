# YOAO-P 个人桌面版 — 平台无关证据（架构、契约与跨端单测）

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 分平台实机证据：[macOS arm64](macos-arm64.md) · [Linux x86_64](linux-x86_64.md) · [Windows x64](windows-x64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 上游关联台账：
  - [宿主前置与 P0 / D0a–D0d 台账](../1797580472_plugin-installation-and-updates/plugin-run-ledger.md)
  - [W3 个人版本机交接台账](../1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3-个人版本机交接补齐linux-x86_64零-docker-断网复验)
  - [U4a 统一渲染台账](../1797818587_webgpu-unified-rendering-and-desktop-readiness/unify-run-ledger.md)

## 跨端阶段总览（平台无关实现状态）

以下表格记录已有实现，不等同于三端安装与场景验收。当前候选的实测结果以[三端矩阵](d3a-runtime-matrix.md)和各平台本轮记录为准。

- [会话与快捷键](d3a-runtime-matrix.md#会话与快捷键)、[私有队列与远端路径](d3a-runtime-matrix.md#私有队列与远端路径)和[离线环境与候选依赖](d3a-runtime-matrix.md#离线环境与候选依赖)分别验证重启持久化、首次建立通道及独立安装入口。
- 三端运行 `apps/desktop` 的 `desktop`、`assetProtocol`、`graphicsPolicy`、`remoteCompute` 和 `updaterLifecycle` 五份 Vitest 文件，各 35 项通过。没有据此更新实际图形后端、跨机训练、物理休眠、安装或签名结论。
- 早期宿主权限、隔离和回环网关专项：Mac 5 项通过、2 项跳过，Linux 6 项通过、1 项跳过，Windows 4 项通过、3 项跳过。三端均验证代理保留签名主机和原始路径。后续已在 macOS Seatbelt、Linux `bwrap`、[Windows 内置角色](windows-x64.md#内置角色隔离)与 [Windows AppContainer 格式适配器沙箱](windows-x64.md#d1a-3windows-appcontainer-格式适配器沙箱实机闭环)下运行实际受管进程。

| 阶段      | 核心交付与提交                                                                                                                                                                                                                                                    | Alembic / OpenAPI / SDK 契约            | 平台无关实现状态                                                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| D0        | 本机前置（P0/D0a/D0b/W3）、`active_removal_installation_ids` 共用守卫                                                                                                                                                                                             | 单头 `0004`，OpenAPI 一致               | 已完成                                                                                                                    |
| D1a       | `native/` Rust workspace（`yoao-os`、`yoao-native-py`、`yoao-host`）、`os_primitives.py` 跨平台外观与 Windows AppContainer 格式适配器沙箱                                                                                                                         | OpenAPI + SDK 契约 16/16 + Web 类型同步 | 已完成（三端 clippy 0 警告）                                                                                              |
| D2a / K2a | `YOAO_RUNTIME=host\|compose\|desktop`、HMAC 单次启动凭据、Origin/Host 守卫、`localSession.ts` 与 `workbench.shortcuts.matchMode`（`1fa7ab89e`）                                                                                                                   | OpenAPI + SDK 契约 15/15 同步           | 已完成                                                                                                                    |
| D3a       | 三端制品清单、许可审阅与 `celery_app.py` `prefork` 守卫（`0e7a41f56`）                                                                                                                                                                                            | 零迁移                                  | 已完成                                                                                                                    |
| D1d       | `safe_root.rs`、`yoao-host grants`、`folder_grants.py`、`verified_media_input` 与 `root_revision` 对齐（`aa401b433`）                                                                                                                                             | 零迁移                                  | 已完成                                                                                                                    |
| D2b       | `is_team_edition` / `require_team_edition` 路由与 Beat 守卫、`TaskLockService` 令牌轮换、个人一键完成（零伪造审核）与 `manager_confirmed` 选样（`44bbee4cb`）                                                                                                     | 零迁移                                  | 已完成                                                                                                                    |
| D2c       | 个人版兼容模型默认可用、模态过滤、显式禁用优先、活跃移除与漂移双重拒收（`796180d95`）                                                                                                                                                                             | 零迁移                                  | 已完成                                                                                                                    |
| D1b       | `cpu`/`cuda`/`mps` 三端设备契约、防伪造/防静默降级、前端与 SDK 枚举同步（`c615336d7`）                                                                                                                                                                            | OpenAPI + SDK 42/42 + Web codegen 同步  | 已完成                                                                                                                    |
| D3b-1     | `yoao-host` 协议就绪探针、依赖有序启停与逆序回滚、`export_subscription_and_privilege_plan()`、统一回环网关（`c47364c8e`）                                                                                                                                         | 零迁移                                  | 已完成                                                                                                                    |
| D1c       | `GPUTrainingHandoffCoordinator` 单卡抢占/排空/独占训练/证实退出后条件恢复、外部冲突零误杀（`9907cc508`）                                                                                                                                                          | 零迁移                                  | 已完成                                                                                                                    |
| D1e       | 内容寻址只读冻结视图、复用不可变 blob / CoW / 去重拷贝、`Publication`/pin 保护与防硬链接（`d83b69f10`）                                                                                                                                                           | 零迁移                                  | 已完成                                                                                                                    |
| D4a-1     | `apps/desktop` Electron 35 壳、严格沙箱/单次凭据、`FolderGrantBridge` 不透明句柄、原生菜单与焦点/未保存/托盘生命周期（`b43ba953a`）                                                                                                                               | 零迁移                                  | 已完成                                                                                                                    |
| D4a-2     | `yoao-asset://` 特权协议与 4 类受控资源、流中撤权中止、`main.tsx` 挂载前资产能力握手、`clientTileFallback.ts` Worker 授权同步、`pointCloudOriginals.ts` 桌面 LOD URL 放行及消除 3D LOD 原件回退预取（`1aac9cee8`），与协议/校验/迟到重同步安全加固（`5d48da611`） | 零迁移                                  | 已完成（三端 2,000 万点八叉树 + 200MP 切片真实工作台在本地测试控制面 + `403` 陷阱 + 夹具许可下 `apiMediaProxyBytes=0 B`） |
| D3b-2     | `export` 与 `image-pyramid` 生产按需唤醒（`after_task_publish`）、FastAPI 队列对账、每服务沙箱槽位、Celery `OnDemandIdleDrainStep` 与 Windows 温热 Job 池 / 25 ms 轮询                                                                                            | 零迁移                                  | 已完成（Linux/Win 通过，macOS 留常驻）                                                                                    |
| D4a-3     | `graphicsPolicy.ts` 本地窗口 COOP/COEP/CORP/协议 CSP、三端已验证 GPU 参数（含 Linux `--use-angle=gl` + `--enable-unsafe-webgpu` 与 `getGraphicsProfile` 限时初始化等待）与真实 2 次崩溃持久化自重启回退                                                           | 零迁移                                  | 已完成（Mac/Win 4 路、Linux H.264 均 0 掉帧与崩溃自重启）                                                                 |
| D4b       | `remoteCompute.ts` + `remote_sleep_recovery.py` 远端配对/指纹变更、离线连续性、唤醒对账防重训与断点续传                                                                                                                                                           | 零迁移                                  | 已完成（含真实 `run_remote_prepare_assets`）                                                                              |
| D4c       | `updaterLifecycle.ts` 应用/数据分离、校验/备份/回滚、安全卸载与 `package-{macos-dmg,linux-appimage,windows-portable}.mjs` 打包                                                                                                                                    | 零迁移                                  | 已完成（三端本地包实测）                                                                                                  |

## 平台无关核心交付与契约验证记录

### D0 / D1a / D2a / D3a

- **D0**：修复 `plugin-deployer` 沙箱 `/dev`/`/proc`、`dev-bootstrap.py` host 模式回环 S3 地址同步、`trained_models.enabled_backend` 复用 `active_removal_installation_ids`；D0b 核对 13 个官方插件目录解析与 `PluginArtifactCache` 跨版本权重共享（`ref_count=2 -> 1 -> pruned`）。
- **D1a**：`yoao-os`（文件锁、`O_CLOEXEC`、原子写、私有目录、最小环境、非 symlink 工具定位、进程身份）+ `yoao-native-py` + `yoao-host`（`check/up/status/logs/down`）+ `os_primitives.py` 跨平台外观；格式适配器 `stdio_runner.py` 移除顶层 `import resource` 且无隔离 fail-closed。
- **D2a / K2a**：`personal_local_session.py` + `local_origin_guard.py` + `apps/web/src/api/localSession.ts` 实现单次启动凭据原子消费（防重放、防 URL/日志泄漏、拒绝跨源与非法 Host）；OpenAPI 快照、`api-coverage.toml`、`_operation_catalog.generated.json` 与 `test_openapi_contract.py` **15/15 passed**；Web `RequireAuth.test.tsx` + `localSession.test.tsx` **8/8 passed**。
- **D3a**：`celery_app.py` 守卫仅限 `prefork` 的 `worker_max_memory_per_child=512_000`（不静默改 `threads` 或同步执行）；`test_celery_app.py`（22）+ `test_worker_signals.py`（19）**41/41 passed**。

### D1d / D2b / D2c

- **D1d**：`safe_root.rs` 跨平台受控根原语（不允许回退普通 `open()`）、`yoao-host grants {grant,relocate,revoke,list,reverify}` 持久化至 `0600` `folder-grants.json`、`folder_grants.py` 热加载与撤权排空、`root_revision` 持久化对齐、`verified_media_input` 统一取代硬编码 `/proc/self/fd`。
- **D2b**：个人版关闭成员/组/邀请/审核/绩效/审计查询路由与 Beat 调度；`TaskLockService` 接管轮换 `unique_id` 并校验 `X-Task-Lock-Token`；个人一键完成严格保持 `reviewer_id=None / reviewed_at=None / review_outcome=None`；训练选样禁用 `mode="reviewed"`（`422 personal_confirmation_required`）并要求 `manager_confirmed` 与负样本单独确认。
- **D2c**：统一 `_IMAGE_TASKS` 与模态回退，网关选路前后双重拒收 `needs_reauth`/活跃移除/能力漂移，个人版零批量写绑定且显式禁用优先。
- **Web 契约**：`pnpm --filter web typecheck`、`lint`（含 5 项设计/样式守卫）、`build` 与全量 Vitest（519 文件 **3,898 tests passed**）通过。

### D1b / D3b-1 / D1c / D1e

- **D1b**：统一 `InferenceComputeDevice = Literal["cpu", "cuda", "mps"]`，同步上报 `configured_device`/`available_devices`/`effective_device`，禁止 MPS 伪造 `GPU-*` UUID 与未授权静默降级至 CPU；`scripts/ci/fetch-python-artifacts.py`、`packages/requirements-plugin-runtime.txt` 与 `packages/python-sdk/uv.lock` 统一锁定上游 `YOAO-Labs/Plugin-SDK` 预发布版 `v0.1.0-rc.20261227`（manifest SHA-256 `9b977a5b528a...`、`yoao-plugin-sdk==0.1.0` wheel SHA-256 `f39e659de7aa...`，对齐 `mps` 契约并移除 Windows `fcntl` 阻断；四份 Python 工程 `uv lock --check --offline` 全通过，三端实装全绿）；SDK 6 文件 **42/42 passed**、Web PluginMarket **51/51 passed**。
- **D3b-1**：`LaunchPlan` schema v2（`infra_services -> init_steps -> services`）、`loopback_only`、`data_ownership`（拒绝接管团队库与开发默认密钥）、数据驱动 `PrivilegeManifest`、`export_subscription_and_privilege_plan()` 与 `loopback_gateway.py` 统一回环网关（保留预签名 `Host` 与 percent-encoded 路径）。
- **D1c**：`GPUTrainingHandoffCoordinator` + `JsonFileHandoffStateStore` 实现单卡串行抢占、排空、卸载复核、单调 `handoff_generation` 独占训练、证实退出后条件恢复（跳过停用/升级实例、拒绝旧代回执、外部冲突返回 `external_conflict` 零误杀）；`apps/inference/tests/` **301/301 passed**。
- **D1e**：`training_dataset_local_view.py` + `local_dataset_view.py` 实现内容寻址只读视图、优先级「复用不可变 blob -> CoW -> 去重拷贝」、严格防硬链接、逐成员 SHA-256 与分区校验（分区差异 = 0）、pin 租约防 GC 误删与跨机归档回退；API 与执行器相关单测全通过。

### D4a-1 / D4a-2 / D3b-2

- **D4a-1**：`apps/desktop` 严格 `webPreferences`（`sandbox/contextIsolation/webSecurity=true`、`nodeIntegration/webviewTag=false`）、仅放行授权回环 origin、单次 `OneTimeBootstrapVault` 对齐 `apps/web/src/api/localSession.ts`、`FolderGrantBridge` 剥离所有路径、`DesktopLifecycleController` 与平台原生菜单（零 `globalShortcut`）；`apps/desktop/src/main/desktop.test.ts` **18/18 passed**。
- **D4a-2**：`yoao-asset://` 特权协议与 4 类受控资源契约（原件 `200/304`、点云 LOD `200/206/416`、金字塔单对象许可、TIFF 区间）、逐资源 `(rootHandle, grantRevision)` 隔离、流中撤权中止、`desktopAssetBootstrap.ts` + Worker 显式同步、`DesktopAssetPermitService`（HMAC-SHA256 短期许可）；`assetProtocol.test.ts` **7/7**（Desktop 合计 **25/25**）、Web `assetTransport` + `desktopAssetBootstrap` + `clientTileFallback.worker` **49/49** + `typecheck` + `lint` 全通过、`test_desktop_asset_grants.py` **3/3**。
- **D3b-2**：`ondemand.rs` + `plan.rs` + `supervisor.rs` 仅放行 `export`/`image-pyramid` 按需（拒绝关键常驻服务、零角色合并）、单槽锁防重复启动、发布唤醒 + 队列深度对账、`OnDemandConsumerLifecycle`（`SUBSCRIBING -> READY -> ACTIVE -> DRAINING -> EXITED`）+ `PublicationFence` + `TrainingExecutorLeaseGuard`；`test_ondemand_worker_lifecycle.py` + `test_d3b2_ondemand_workers.py` + `test_d3b1_full_runtime.py` **18/18 passed**。

## 平台无关待补项

- `YOAO-Labs/Plugin-SDK` 已发布预发布版 `v0.1.0-rc.20261227` 并通过三端实装复验（关闭 Windows `fcntl` 阻断）；`third-party/YOAO-Plugins` 本地已完成 12 文件同步及 `rapidocr` 155/155 实装验证，正式发版前由维护者按需将 `Plugin-SDK` 提升为正式 tag 并推送 `YOAO-Plugins` 同步 PR。
- 三端正式发布签名/公证（Apple Developer ID 与公证、Windows Authenticode、Linux `appimagetool` + GPG）、可重定位依赖（`@rpath` / LGPL FFmpeg / CC0 ICC / Linux Valkey 打包替换 Redis）及物理拔盘/物理休眠硬件实测。
