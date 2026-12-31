# 开发指南

这是仓库的开发命令速查。首次搭建按[本地开发教程](https://yoao-labs.github.io/YOAO-Docs/dev/tutorials/local-dev)安装依赖并初始化 checkout。部署、权限和故障排查请查阅对应专题。

## 启动

- **本机无 Docker 直连（推荐主检出首次搭建）**：宿主机安装 PostgreSQL 16+、Redis 7+、S3 兼容服务（`rustfs` / `minio` / `seaweedfs`）、`ffmpeg`、`libvips` 与 Linux `bubblewrap`（也可免 `sudo` 通过 `pixi` + 静态 `rustfs` 装到 `~/.local/share/yoao-dev-infra/`），然后执行：
  - `pnpm setup:check` 检查宿主机依赖；
  - `pnpm setup` 自动完成 `TrackEval` 子模块、`apps/api` 与 `packages/python-sdk` 虚拟环境（默认对齐 Python 3.12，按 `uv.lock` 安装 `yoao-plugin-sdk`）、前端依赖与 `codegen`、`scripts/ops/yoao-init.py` 凭据初始化、本机 PG/Redis/S3 启动（对象存储环境变量统一使用 `S3_*` 前缀，见 [`.env.example`](.env.example)）、Alembic 迁移、6 个受限 PG 角色授权、幂等创建默认本地超级管理员（`admin` / `123456`，复用 `scripts.bootstrap_admin`，支持 `ADMIN_EMAIL`/`ADMIN_PASSWORD`/`ADMIN_NAME` 或 `--skip-admin`，与 `scripts/seed.py` 和 `scripts/bootstrap_admin.py` 兼容）及 `scripts/ops/yoao-host.py configure`；
  - `pnpm dev:up` / `pnpm dev:status` / `pnpm dev:logs <service>` / `pnpm dev:down` 管理宿主机 API、Celery Worker 与 Beat；另开终端运行 `pnpm dev:web`（端口被占用时可指定 `PORT=3002 pnpm dev:web`）。
- **Docker Compose 开发模式**：运行 `pnpm setup:compose` 完成基础设施、凭据与受限角色初始化，再执行 `docker compose up -d --build --wait`（9 个 Celery/Beat 服务共享镜像 `${YOAO_API_IMAGE:-yoao-api:local}`；如需在容器内复用宿主机 SSH `known_hosts`，在 `.env` 设置 `SSH_KNOWN_HOSTS_FILE=~/.ssh/known_hosts`，默认以只读 `/dev/null` 拒绝未知主机）。也可按[本地冷启动](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/development#development-cold-start)手工操作。不要直接启动未授权的 worker。
- **局域网工作台**：主检出的 systemd Web 服务在 3000 端口读取预编译资源。首次启动前或更新前端后运行 `pnpm --filter web build:lan`。需要热更新时可另用 `PORT=3001 pnpm dev:web`。
- **独立工作树**：完成 setup 后，在工作树根目录运行 `pnpm dev:worktree`（后台与脚本化调用使用 `pnpm dev:worktree -- up --with-worker --detach --json`）。状态、日志与完整诊断分别使用 `status [--all] --json`、`logs [--service <name>]` 与 `doctor [--json]`，端口以启动器实际输出为准。见[工作树隔离与清理](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/worktree-environments)。
- **演示数据**：按[演示数据与训练夹具](https://yoao-labs.github.io/YOAO-Docs/dev/tutorials/local-dev)准备。先核对数据库和对象存储，自动化测试使用独立测试库。

后端包或锁文件变更后，在 `apps/api` 执行 `uv sync --locked --extra test` 并重启宿主 API。用原 Compose 项目和环境文件重建受影响的 Celery 镜像并重新创建容器。`celery-worker-jobs-recovery` 从镜像加载源码。数据库升级先按[迁移基线](#数据库迁移基线)选择路径。迁移新增函数时，按部署使用的授权清单给运行账号授予执行权限，再核验普通账号权限。详见[开发部署手册](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/development)。

开发环境用 `infra/compose/docker-compose.identity.yml` 运行凭据邮件进程，用 `infra/compose/docker-compose.assets-cleanup.yml` 运行派生对象清理。邮件进程使用 `IDENTITY_MAIL_NETWORK` 选择网络，清理进程使用 `ASSETS_SOURCE_NETWORK` 连接 Source 服务。需要隔离通知发布权限时，使用 `infra/compose/docker-compose.notifications-publisher.yml` 启用 `notifications-publisher`。手动审计维护和历史 Mask 回收分别使用 `infra/compose/docker-compose.audit.yml` 的 `maintenance` profile 和 `infra/compose/docker-compose.labeling-mask-gc.yml` 的 `mask-gc` profile（根目录仅保留 `docker-compose.yml`、`docker-compose.prod.yml` 与 `docker-compose.lan-prod.yml`，单独使用叠加文件时需加 `--project-directory .`，详见 [infra/compose/README.md](infra/compose/README.md)）。

**性能监控的宿主机归属**：已上报的 GPU 或 MIG UUID 唯一匹配 `GPU_ARBITER_RESOURCES_JSON` 时，性能页使用该资源的 `node_id`。对 CPU 服务或未登记的 GPU，在 `ML_STATS_BACKEND_NODES_JSON` 填写“后端注册 UUID → 节点 ID”的 JSON 对象，格式见 [`.env.example`](.env.example)。同一端点的任一绑定都可用于声明。绑定之间或声明与观测不一致时，端点保留读数，但不归入机器。修改映射后重新创建消费 `default` 队列的 `celery-worker`。

**受控宿主机插件部署器与插件安全档位**：API 不挂载 Docker Socket；如需在插件市场前端执行推理或训练器容器部署或由 `project_admin` 触发推理容器拉起，请在目标宿主机单独运行 `scripts/ops/plugin-deployer-runner.py`（裸机宿主或本地受监督启动可统一通过 `YOAO_RUNTIME_CONFIG` 指向 `scripts/ops/yoao-host.py configure` 生成的共享运行配置 JSON，分开程序、持久数据、缓存与临时目录并显式传入解释器、工具路径、监听地址、已分配端口与服务依赖；本地队列模式通过 `PLUGIN_DEPLOY_OPERATIONS_DIR` 指定的 `0700` 私有目录与 API 通信，显式绑定 `--allowed-image-hosts`、非 `host` 的 `--docker-network`、`--allowed-ports`，认证凭据默认从 `--token-file`、`YOAO_DEPLOYER_CAP_FILE` 或 `<YOAO_DATA_DIR>/capabilities/deployer/deployer-runner.cap` 读取；格式插件不可变制品目录可通过 `FORMAT_ADAPTER_ARTIFACTS_DIR` 独立指定，生产 Compose 由 API 读写挂载并仅向 `celery-worker` 与 `celery-worker-export` 只读挂载）。插件安全策略默认使用 `PLUGIN_SECURITY_PROFILE=default`，无需手工配置任何插件密钥或私网白名单；仅在多租户或高隔离场景显式设置 `PLUGIN_SECURITY_PROFILE=strict` 并按需通过 `TRUSTED_INTERNAL_NETWORKS` 配置受信任内网网段。运行版本由 `YOAO_EDITION`（默认 `team`，单人桌面或本机个人工作区设为 `personal`）显式控制，`personal` 下兼容且活跃的推理服务对新旧项目按需自动可用而不再批量写入项目关联表。官方插件目录远端同步通过 `PLUGIN_OFFICIAL_CATALOG_REPO`（默认 `YOAO-Labs/YOAO-Plugins`）与 `PLUGIN_OFFICIAL_CATALOG_REF`（默认 `main`）拉取仓库元数据并原子缓存在 `PLUGIN_CATALOG_CACHE_DIR`（默认 `$YOAO_CACHE_DIR/plugin-catalog`，回退 `$XDG_CACHE_HOME/yoao/plugin-catalog` 或 `~/.cache/yoao/plugin-catalog`）；如需提升 GitHub API 限额可配置 `PLUGIN_CATALOG_GITHUB_TOKEN`。

**插件凭据**：新装无需手配根密钥。无论裸机 Host 还是生产/LAN Compose，自动生成的根密钥统一保存在 `<YOAO_DATA_DIR>/keys/master.key`（容器内固定挂载到 `/var/lib/yoao/keys/master.key`），派生角色能力位于 `<YOAO_DATA_DIR>/capabilities/<角色>/`。仅 API 可读 `keys/`。外管时只设置 `YOAO_MASTER_KEY` 或 `YOAO_MASTER_KEY_FILE` 其中一个。所有 API 副本必须使用同一来源；缺钥、错钥或来源冲突时恢复原件，禁止生成替代密钥。备份和恢复命令见[升级指南](https://yoao-labs.github.io/YOAO-Docs/ops/upgrade-guide#master-key-cutover)。

默认 Worker 只读调度凭据和通知解密密钥；GPU 与 CPU 推理 Worker 只读输入通道凭据；独立 Inference 只读推理解密密钥。Beat 不接收插件凭据。非 root 部署器只读自己的部署凭据。启动器分别注入 `YOAO_SCHEDULE_CAP_FILE`、`YOAO_NOTIFICATION_KEY_FILE`、`YOAO_CHANNEL_CAP_FILE`、`YOAO_INFERENCE_KEY_FILE` 和 `YOAO_DEPLOYER_CAP_FILE`，不要写入共享环境文件。Linux Host 同账号部署和本机 uv 启动需要可用的 bubblewrap（`bwrap`）及用户、挂载和 PID 命名空间。不要为绕过隔离错误而共享密钥目录或开放 Docker Socket。

升级前先停止旧 Beat 和 Worker，保留原 `plugin_control_state` 卷或 API 私有目录。先启动新 API，确认待处理作业、策略和通道代次未变，再启动新 Worker 和 Beat。不要另建一份可写队列。详见[插件部署与升级](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/ml-backend-maintenance#plugin-queue)。

**推理服务接入** 个人版和团队版都在插件市场安装推理插件或直连提供有效插件清单的服务。升级时移除旧的 `ML_BACKEND_DEFAULT_URL`、`ML_BACKEND_OBSERVE_URLS` 和 `INFERENCE_REGISTRY_INGRESS_*` 配置，并从 `INFERENCE_REQUIRED_CAPABILITIES` 中删除 `registry_ingress`。已有插件继续可用，旧的非插件记录仅供追溯。团队版需为项目启用插件。

**受限 SSH 数据通道**：更新部署器时同步安装 `scripts/ops/` 中的 SSH 和通道辅助脚本及 Paramiko。用常驻 Runner，不要用 `--once`。即使使用本地队列，也要提供 API 地址和部署器令牌，供 Runner 领取一次性凭据、转发获准请求和报告通道状态。目标机须能运行 `python3`；桥接容器中也须能运行 `python3`。训练节点升级后重新配置槽位，以便监督器读取当前控制端口。见[远端通道部署要求](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/ml-backend-maintenance#restricted-channel)。

## 个人桌面版运行时打包

Apple 芯片的 Mac 上先准备 Xcode 命令行工具、Pixi、Valkey 和项目开发依赖。在仓库根目录执行以下命令。构建依赖只需安装在打包机上。

```bash
pixi install --locked --manifest-path apps/desktop/packaging/macos/pixi.toml
node apps/desktop/scripts/assemble-runtime.mjs --strict
```

macOS 和 Linux 从校验过的 PostgreSQL 源码构建，随包安装时区数据、pgcrypto 和 btree_gist。Linux 打包机需要编译工具、OpenSSL 和 zlib 开发包及 patchelf。使用 `--postgres-prefix` 指定其他安装时，`initdb -s` 必须解析到包内的 share 目录。

个人桌面版在首次启动和升级时自动补齐任务恢复、任务发布、导出执行、图片和视频处理的独立数据库账号。桌面端在私有的 `desktop.env` 中保存连接，托管 PostgreSQL 在 Alembic 迁移成功后授予对应函数权限。任务恢复进程同时使用恢复和发布连接，两者必须指向同一数据库并使用不同账号。无需在仓库 `.env` 中配置这些桌面账号。

macOS 使用锁定的 conda-forge 构建。更新 FFmpeg 时，同步更新 Pixi 锁文件和 `apps/desktop/packaging/runtime-sources.json` 中源码地址与 SHA-256。保留 Pixi 包缓存中的构建配方直到装配结束。发布 DMG 时保留配套的 `*-ffmpeg-source.zip` 和校验文件。三平台分别核对 FFmpeg 和 FFprobe 的构建参数与许可输出，实际许可见 `THIRD-PARTY-NOTICES.txt`。

## 数据库迁移基线

`apps/api/alembic/versions/0001_baseline.py` 是新迁移链的起点。文件名和 `revision` 都从 `0001` 开始，后续迁移按 `0002`、`0003` 递增，`down_revision` 指向上一条迁移。

- 空库：在 `apps/api` 用迁移账号运行 `uv run alembic upgrade head`。
- 当前链上的库：先停写、排空任务，备份数据库、对象版本和密钥。运行 `uv run alembic current` 核对版本，再按[升级指南](https://yoao-labs.github.io/YOAO-Docs/ops/upgrade-guide#baseline)升级。
- 插件面板和升级迁移从 `0004` 直接到 `0008`。已在 `0008` 的库不必重跑。若开发库停在临时版本 `0005`–`0007`，先用保留原迁移链的代码升级到 `0008`，再切换代码。不要用 `stamp` 跳过缺失的变更。
- 合并前的开发库：旧链也用过 `0001`，不能凭数字判断兼容性。旧库不支持原地升级；保留备份，改用独立空库。不要 `stamp` 或手改版本表。

基线不支持降级，回退须恢复匹配的备份。隔离验收在 `apps/api` 运行 `uv run python ../../scripts/validate_migrations.py --json`，仅限[专用测试环境](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/add-migration)。

## 宿主机与 SSH 端点

[发布渠道](./README.zh-CN.md#发布产物在哪里)只说明从哪里取包。全平台所有运行数据统一收敛到单一数据根 `<YOAO_DATA_DIR>`（源码开发默认 `./data`，容器内固定 `/var/lib/yoao`，直连宿主/SSH 远端节点默认 `$XDG_DATA_HOME/yoao` 即 `~/.local/share/yoao`）与单一可丢弃缓存根 `<YOAO_CACHE_DIR>`（默认 `$XDG_CACHE_HOME/yoao` 即 `~/.cache/yoao`），各形态采用完全一致的子目录结构：

| 位置               | 统一子目录与文件                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 根密钥与派生能力   | `<YOAO_DATA_DIR>/keys/master.key`（仅 API 挂载至 `/var/lib/yoao/keys`）；派生能力位于 `<YOAO_DATA_DIR>/capabilities/{deployer,schedule,channel,notification,inference}/`。                                                                                         |
| 控制队列           | `<YOAO_DATA_DIR>/control/plugin-deployer/`（Compose 中 `plugin_control_state` 卷挂至 `/var/lib/yoao/control/plugin-deployer`）与 `<YOAO_DATA_DIR>/control/backend-manager/`。                                                                                      |
| 部署器与受管插件   | `<YOAO_DATA_DIR>/plugins/state/`（`inst-*`、`uv-*`、`ssh-targets/`、`artifact-cache/`，可通过 `--state-root` / `PLUGIN_DEPLOYER_STATE_ROOT` 覆盖）与 `<YOAO_DATA_DIR>/plugins/packages/`。                                                                         |
| SSH 远端推理节点   | 登录账号 `~/.local/share/yoao/plugins/` 下：`instances/<安装 ID>/` 存实例与 `data/`、`packages/` 存安装包、`weights/` 存共享权重缓存；容器镜像由目标机 Docker 管理。                                                                                               |
| 训练节点与执行器   | 本机槽位配置与令牌在 `<YOAO_DATA_DIR>/training/slots/<节点>/`，状态默认在 `<YOAO_DATA_DIR>/training/state/`。SSH 槽位在 `~/.local/share/yoao/training/slots/<节点>/`，状态默认在 `/var/lib/yoao/training/state`，无权时改用 `~/.local/share/yoao/training/state`。 |
| 分析库与基础卷     | DuckDB 位于 `<YOAO_DATA_DIR>/analytics/analytics.duckdb`（容器内 `/var/lib/yoao/analytics`）；Compose 托管卷为 `pgdata`、`rustfsdata`（可选 `hostvols` 挂至 `${DATA_ROOT}/infra/{postgres,rustfs,prometheus,grafana}`）。                                          |
| 裸机 Host 辅助目录 | `<YOAO_DATA_DIR>/host/`（`logs/`、`tool-bin/`、`celery/beat-schedule`）与 `<YOAO_DATA_DIR>/secrets/`；缓存统一在 `<YOAO_CACHE_DIR>/`（`plugin-catalog/`、`seed-assets/`、`nuscenes-mini/`、`uv/`）。                                                               |

卷名不是宿主机路径。用 `docker inspect --format '{{json .Mounts}}' <容器名>` 核对实际挂载，不要输出容器完整环境。升级保留队列、收据、配对信息和在用包目录。通过卸载流程释放共享权重，不能按目录名批量删除。详见[安装目录与备份边界](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/ml-backend-maintenance#artifact-paths)。

## 大点云按需加载

从有权限的任务点云清单读取 `original_identity`，用其 `download_path` 下载原始 PCD，并核对 `sha256`。在 `apps/api` 下运行：

```sh
uv run --locked python -m app.cli.build_point_cloud_lod /data/frame.pcd \
  --expected-sha256 "$ORIGINAL_SHA256" --output-dir /data/point-cloud-lod
```

默认仅为超过 500 万个有效点的 PCD 生成八叉树。把输出目录以只读方式挂载给 API，设置 `POINT_CLOUD_LOD_DIR` 为挂载路径并重启 API。不要把目录公开为静态资源。原件身份匹配后，任务清单会返回 `point_cloud_lod_url`；客户端按清单中的节点范围请求数据，成功返回 `206`。未生成时继续使用原件。

## 独立管理终端

构建机安装 [NSH](https://nsh.dev/docs/installation) 0.12.0（`7b4d3a7`）和同版本 TUI 组件，使用仓库的 Node 和 pnpm。工作区依赖须本地安装，避免 `@yoao/api-types` 链接到另一份检出。只构建管理终端时，无需安装 Web 依赖、构建 Web 或启动 API。

```sh
pnpm --filter '@yoao/tui...' install --frozen-lockfile
pnpm --filter @yoao/tui test
pnpm build:tui
cd apps/tui/dist
sha256sum -c yoao-tui.tar.gz.sha256
./yoao-tui/yoao-tui
```

`pnpm dev:tui` 用于开发。正式版本随平台 `vX.Y.Z` 在 GitHub Releases 交付版本化归档 `yoao-tui-<version>-linux-x86_64.tar.gz`、`.sha256`、`SHA256SUMS` 与 GPG 分离签名 `.asc`（复用 [代码签名策略](./CODE_SIGNING_POLICY.md) 的 Linux Ed25519 公钥 `ADE6955DA4CC30FD8C5EAE5A2EC0BD46F9558E95`）。本地也可通过 `YOAO_TUI_ARCHIVE_NAME=yoao-tui-<version>-linux-x86_64.tar.gz pnpm build:tui` 生成版本化归档，并用 `python3 scripts/ci/verify-release-artifacts.py tui --archive apps/tui/dist/<归档名> --version <版本> --out /tmp/tui-check.json` 校验校验和、`ldd` 与 PTY 冒烟。

推荐按版本目录解压并切换软链，保留 `nsh/` 旁路资源，便于一键回退到上一版本目录：

```sh
sha256sum -c yoao-tui-<version>-linux-x86_64.tar.gz.sha256
gpg --show-keys --fingerprint YOAO-RELEASE-KEY.asc
gpg --import YOAO-RELEASE-KEY.asc
gpg --verify yoao-tui-<version>-linux-x86_64.tar.gz.asc yoao-tui-<version>-linux-x86_64.tar.gz
mkdir -p ~/.local/opt/yoao-tui-<version> ~/.local/bin
tar -xzf yoao-tui-<version>-linux-x86_64.tar.gz -C ~/.local/opt/yoao-tui-<version> --strip-components=1
ln -sfn ~/.local/opt/yoao-tui-<version>/yoao-tui ~/.local/bin/yoao-tui
```

兼容矩阵：当前已实机验证 **Ubuntu 24.04 x86_64**（`glibc >= 2.39`，需 `libgcc_s.so.1`），运行端不需要 Node、Python、Bun 或 NSH CLI。其他架构或发行版须先用 `ldd` 检查并在实机验证后再声明支持，出现 glibc 弱版本警告的环境不算已支持。

首次切换对外发布顺序（防止旧 `yoao tui` 用户断档）：先合并并通过 RC 门禁随平台发布带校验和与 GPG 签名的 `yoao-tui` GitHub Release 制品，再同步更新 `YOAO-Labs/YOAO-Docs` 安装与迁移指南，最后通过 `sdk-rollout` / `sdk-publish.yml` 发布移除 `[tui]` 的新版 `yoao-sdk`（并在发布说明注明需留用旧版 Python TUI 时可固定 `yoao-sdk==0.22.0`）。

首次确认平台根地址，输入邮箱与密码；`F2` 改用 API Key。远程使用 HTTPS，SSH 转发可填 `http://127.0.0.1:端口`。若服务器要求人机验证，请在 Web 处理或改用已有密钥。`F3` 记住地址，`F4` 显式选择保持登录。Linux 可用 `/usr/bin/keyctl` 时，令牌仅存于当前系统用户的内核密钥环，密钥环失效或重启后需再登录。共享系统账号不要保持登录。也可同时提供 `YOAO_BASE_URL`、`YOAO_API_KEY`，不会自动读取 Python SDK 配置或保存环境密钥。

登录后按 `Tab` 在导航与列表间切换。侧栏中用上下键移动，左右键收起或展开，`Enter` 打开，`Esc` 返回列表。`F2` 切换侧栏；不足 104 列时导航按需打开。通过 SSH 使用时，等宽字体和中文回退字体由本地终端设置。

终端支持鼠标时，点击登录选项、连接、导航、页签或工具栏即可操作。单击表格行选中，双击打开；任务首列的勾选框只切换选择。点击底部翻页、切换列，或点击 `?` 在快捷键面板中直接执行操作。键盘按 `?` 打开或收起，输入框中的 `?` 仍作为普通字符。分派和导出必须在预览页单独确认。

按 `/` 搜索项目，`Enter` 打开 Data Manager。`1` 项目概览，`2` 任务，`3` 对象，`4` 轨迹，`5` 当前筛选统计，`6` 成员绩效。入口随项目能力和权限变化。列表中用 `f` 筛选、`s` 排序、`x` 选列、`v` 切换视图，`[` / `]` 浏览宽表。`Enter` 下钻，`i` 展开完整字段，`Esc` 返回。左右键翻页，游标失效时按 `0` 重新查询首页。成员绩效默认使用终端时区；与 Web 核对前按 `f` 统一时区和日期范围。

在同一项目切换 `2`、`3`、`4` 后返回，会恢复原范围的查询、分页位置和当前记录；临时查看对象或轨迹不会清掉任务勾选。按 `5` 后可在支持下钻的类别行按 `Enter` 查看匹配结果。窄屏横向浏览优先保留标识与状态；统计不全时按 `i` 展开。

在项目列表、Data Manager、管理页或作业中心按 `w` 打开「协作与管理」。项目资料与讨论跟随选中项目；任务列表还可直接查看当前任务或讨论。跨页查看通知、作业或全局搜索后，按 `Esc` 逐层回到原行。个人绩效按 UTC 统计，周趋势固定为近四个自然周。管理页按 `f` 切换范围，`/` 按提示查询，标明页内查找时按 `→` 继续；`r` 重新读取。

- `k` 全局搜索：输入 1–64 个字符，项目、任务、数据集和成员各取最多 5 条可见结果，不是全量统计。`Enter` 查看资料，`Esc` 返回原行。个人版不列成员。
- `n` 通知中心：可筛选未读，打开关联项目、任务、批次、作业或讨论。只显示可信目标，不执行消息中的链接。读取不标已读，不认领或提交任务。
- `b` 数据集：按名称、归档状态、类型或是否含场景筛选。`Enter` 查看样本、原件观测、关联项目和冻结版本；有管理权限时还可查看来源与同步、质量检测。进入关联项目后可按标签查看该数据集内的任务。标签数按已保存对象计，不是任务数。
- `o` 存储管理：管理员查看存储位置、连接和视频失败记录。超级管理员还可查看受控根标识、站点、用途绑定、容量、回收及迁移进度。服务端受控目录不在终端主机上，远程对象键不是本地文件名。探测到期后只更新本地显示，按 `r` 重读已有记录，不访问原图、不测试连接、不发起扫描、同步、迁移或回收。
- `m` 模型与学习：超级管理员和项目管理员可看预标注、管线、失败项、视频跟踪、模型市场、训练队列与训练仓库。按 `f` 切换作业状态或框架。失败项按页匹配项目和关键词，本页无结果时可按 `→` 继续；批次按作业明确关联的失败记录定位，不从项目名称推断。
- 从「在线学习项目」进入有管理权的项目，也可在 Data Manager 按 `w` 进入「项目在线学习」。从实验查看冻结版本、参数、执行尝试、指标与日志，或从候选模型沿谱系核对评估和历史发布。自动化触发和主动选样单独列出。这里不运行训练、推理、重试或部署；`Esc` 只退出查看，不取消后台作业。

按 `h` 或从 `w` 进入「平台治理」。按 `f` 切换分组，`Enter` 打开所选项，`i` 展开字段，`Esc` 逐层返回。在支持写入的页面按 `a` 打开操作菜单，所有修改均经服务端预览或显式二次确认后提交并回读核验。

- 所有账号可查插件目录、格式能力、我的反馈、个人资料、API 密钥状态和通知偏好。随包清单不表示平台已部署；个人主题、预设和渠道绑定看「个人插件」。不显示密钥明文、配对命令或原始诊断日志。
- 管理员可查插件实例、平台性能和反馈。超级管理员还可查训练器、部署器、远端节点、服务健康和系统设置。性能页按 `r` 重读平台快照，实时趋势和当前浏览器诊断仍在 Web 查看。读数不可用不代表用量为零。
- 团队版管理员可查看权限范围内的成员、数据组、邀请和标注员绩效。团队版超级管理员可从成员、项目或存储故障追溯审计，在「月度摘要」输入 UTC 月份或从分组进入事件，并查阅归档与离线分析。审计默认仅业务事件，按 `f` 可包含 HTTP 元数据或选择 `/` 的精确匹配字段。

在有权限的任务列表按空格逐项勾选，跨页最多 200 个，`u` 清空。更改筛选或搜索后重新选择。对象、轨迹和「全部匹配」不能作为操作范围。

- `a` 分派：选择标注员或审核员，区分「保持不变」与「恢复批次默认」。预览时按 `i` 核对变更前后与跳过原因，`y` 才会提交，`Esc` 放弃。按逐项回执核对，成功项移出勾选。版本冲突需重做预览；提交后断线先刷新核对，不自动重发。
- `e` 导出：选择格式和参数，预览范围后按 `y`。未收到回执时，可在原确认页按 `y` 使用原幂等键重试；另开导出是新请求。已受理不等于已完成，记下作业 ID。
- `j` 作业中心：按角色提供来源，标题注明当前项目或全部可见项目。可按 ID 或最近一次导出回执核对。活动详情每 2.5 秒刷新一次，最多 12 次；`r` 手动刷新，`g` 查看可用的训练日志。评估或主动选样回执有对应执行记录时，管理员可按 `Enter` 核对当次尝试。存储作业的已提交进展与百分比分开显示；长时间无进展是核查提示，不代表失败。退出或关闭详情不会取消作业。
- `d` 下载：仅在作业完成且链接仍有效时可用。文件保存在**运行 `yoao-tui` 的主机**上，按屏幕提示取回；不会自动传到 SSH 客户端。超过 4 MiB 的文件需要主机提供 `/usr/bin/dd`（GNU coreutils）。下载失败不需要重新提交作业，先核对链接和本机空间。

`F1` 查看键位，`c` 切换连接，`l` 注销，`q` 退出。`yoao-tui` 已替代旧版 Python `yoao tui` 成为唯一交互式终端管理客户端，`yoao` 仍由 Python SDK CLI 持有用于脚本与自动化。改动终端后运行 `pnpm --filter @yoao/tui test`，再用 `pnpm build:tui` 检查类型并打包。NSH 只内置设备时区和 UTC 等基础规则；`apps/tui/nsh.json` 的 `timeZones` 来自 `Intl.supportedValuesOf("timeZone")`，升级工具链时同步，避免无时区数据库的目标主机无法切换统计时区。

## 提交前检查

按改动范围选择命令，不用在日常开发库运行会迁移或写数据的测试。

- 静态检查：`pnpm lint`、`pnpm format:check`。
- Web：`pnpm test`、`pnpm typecheck`。首次直接运行类型检查前用 `pnpm codegen`；`pnpm dev:web` 与 `pnpm build:web` 启动前会按需生成。
- 后端集成：`pnpm dev:worktree -- exec --mode test -- sh -c 'cd apps/api && .venv/bin/python -m pytest tests/...'`。将 `tests/...` 替换为本次要验证的文件。
- SDK 分发测试在仓库根目录运行 `python3.11 scripts/ci/test-sdk-distributions.py "$(mktemp -d)/sdk-reports"`。脚本构建当前 `yoao-sdk` 源码包与 wheel，并安装 `packages/python-sdk/uv.lock` 锁定的 `yoao-plugin-sdk` 运行时完成发行物校验。独立工作树初始化通过 `uv sync --locked` 将 API 与 SDK 测试依赖同步到各自 `.venv`。
- nuScenes 导出在 `apps/api` 运行 `uv run --locked python -m scripts.qualify_nuscenes_export`。此命令生成两个测试场景，使用导出包自带的脚本取回媒体，再由独立 Python 环境中的官方 devkit 核对帧链与点云坐标。
- 浏览器 E2E：`pnpm dev:worktree -- exec --mode e2e -- pnpm test:e2e`。专项入口见 [Playwright 运行说明](apps/web/e2e/README.md)。
- 契约：API 变更运行 `pnpm openapi:export` 和 `pnpm codegen`，提交受跟踪快照。数据库变更按 [Alembic 迁移指南](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/add-migration)执行。
- 文档：产品与开发文档站已迁移至独立仓库 `YOAO-Labs/YOAO-Docs`（[在线文档](https://yoao-labs.github.io/YOAO-Docs/)）；本仓库保留 `README.md`、`DEV.md`、`docs/adr/`、`docs/plans/`、`CHANGELOG.md` 与 `ROADMAP/`，可用 `node scripts/checks/check-dead-links.mjs docs` 检查仓内链接。

测试隔离、模块定向用例及证据要求见[测试指南](https://yoao-labs.github.io/YOAO-Docs/dev/testing)。

## 本地 SDK 插件联测

在主仓根目录用 Python 3.11 以上、`packaging` 和 uv 检查插件仓的正式 SDK 依赖。`--workspace` 指向包含 `YOAO-Plugins` 检出的父目录，默认为 `third-party`。只核对 Git 提交中的锁、版本、官方来源和 SHA-256，不安装、不联网：

```bash
apps/api/.venv/bin/python scripts/ci/sdk_released.py --suite libreyolo-python311 --check-locks
```

要执行完整套件，请使用带 `scripts/test-sdk-candidates.sh` 的独立插件检出，初始化所需子模块，去掉 `--check-locks`。可选套件见 `--help`。脚本创建临时环境，从正式源安装 SDK，不覆盖候选包，并在运行后复核各锁。输出分别报告安装、依赖检查、启动和契约测试；`not_run` 表示未执行。完整安装可能下载数 GB，SAM3 会给检出中的子模块应用补丁。

插件脚本仅在本地共享按 SHA-256 校验的第三方 wheel，不共享 SDK、虚拟环境或正式轨道的 pip/uv 缓存。默认缓存目录为 `${XDG_CACHE_HOME:-$HOME/.cache}/yoao/sdk-wheels`，可用 `YOAO_SDK_WHEEL_CACHE` 指定。共用目录的重型安装串行执行。镜像缺包或连接失败时回退官方源，摘要不一致时停止。查看 `source`、`cache_hit` 和 `downloaded_bytes` 了解 wheel 的下载情况（不含索引、构建工具、SDK 和网络协议开销）。`YOAO_SDK_WHEEL_OFFLINE=1` 只禁止第三方 wheel 缓存未命中时下载，不是整套联测的断网开关。

## SDK 联测快照

跨仓改动在 YOAO PR 正文中加入一个独立的 `yaml` 代码块。只有下游改动时，改用开放的 YOAO 跟踪 issue。下例中的数字是各仓的 PR 号，不是提交 SHA：

```yaml
sdk-integration:
  id: plugin-ui-proposals
  repositories:
    Plugin-SDK: 17
    YOAO-Plugins: 18
    YOAO-Docs: 24
```

`id` 用小写字母、数字和连字符。`repositories` 可省略；对未点名的仓库，协调器查找正文中以同样格式声明相同 `id` 的开放 PR。匹配多个时须指定编号，无匹配时冻结该仓的默认分支。普通链接、同名分支和 HTML 注释不参与配对。目标仅限 `YOAO/dev` 和三个配套仓的 `main`。开放 PR 使用实际 head，已合入 PR 使用包含合并提交的当前目标分支。

在主仓根目录使用已登录的 GitHub CLI 和 uv 读取快照。`ROOT` 为主仓 PR 或 issue 号。首次登记保存到新文件；重算时必须提供上次快照，防止成员关闭或退出后被默认分支替代：

```bash
snapshot_dir=$(mktemp -d)
uv run --script scripts/ci/sdk_integration.py --root "$ROOT" \
  --output "$snapshot_dir/sdk-integration.json"
uv run --script scripts/ci/sdk_integration.py --root "$ROOT" \
  --previous "$snapshot_dir/sdk-integration.json" --output "$snapshot_dir/next.json"
```

快照记录四仓 `checkout_sha`、目标分支、PR head、合并提交、源码版本和 `integration_digest`。按 `checkout_sha` 检出到同一目录下的 `YOAO`、`Plugin-SDK`、`YOAO-Plugins` 和 `YOAO-Docs` 后，使用 `--previous <快照> --verify-workspace <目录>` 复查四个 HEAD 和远端输入。历史 PR 没有声明时，仅在四个 PR 均已合入的情况下可传 `--migration <上述 YAML 文件>`，不自动推断旧链接。

在 `dev` 手动运行 **SDK integration**：`root` 填主仓编号，`registration` 首次填 `new`，之后填上次成功上传快照的运行 ID，即使后续验证失败也沿用该登记。工作流冻结四仓，构建一套平台 sdist、两份 Python wheel 和插件 npm 包。候选分发、临时锁、Plugin-SDK 协议矩阵、JS 包入口、插件 CPU 与训练器检查使用同一次构建；文档按四仓冻结源码校验并构建，不部署。关联分支需包含各仓的联测脚本。

按本次 attempt 查看 `sdk-integration-<attempt>` 快照、`sdk-bundle-<attempt>` 制品与清单、`sdk-receipt-<attempt>-<suite>` 单项回执和 `sdk-results-<attempt>` 汇总。消费者只按本次上传 ID 下载，校验摘要和实际检出；汇总前再核对远端输入。跨 attempt 的回执和制品不能混用，请完整重跑。快照过期时用留存快照在本地重算，不用 `new` 绕过成员检查。不要提交快照或临时锁。

**SDK integration** 并行显示两个独立结果，不替代原生 CI、审阅或发布批准，不发包、不改仓库规则，也不创建或合并 PR。

- `Candidate`：验证同一次构建的配套源码。临时锁和仓外离线安装仅用于预览，不写入正式依赖更新。
- `Released`：从原始检出和独立缓存验证已提交的 `uv.lock`、哈希锁与正式源，不下载候选制品。提供方可构建自身包，外部 SDK 必须来自正式锁。`public-python` 用插件仓两份正式 SDK，`public-javascript` 按同一插件版本从 npm 安装。`attribute-qc` 单独按正式锁安装示例，不与 RapidOCR 启动合并判定。

检查 `sdk-released-<attempt>-<suite>` 中的锁摘要、版本、来源及 `install`、`dependencies`、`startup`、`contract` 四个阶段。`not_run` 表示前置条件未满足，不能视为通过。`Compare SDK tracks` 只接受同一 attempt 两轨均通过；若仅候选通过，保留失败回执，先处理依赖缺口，不替换正式锁或覆盖安装。普通 PR 和默认分支的原生 CI 只使用已提交的正式外部依赖。`SDK rollout` 不再随 PR 自动预览。

## SDK 合并前复核

只读复核：在主仓 **SDK gate** 同时填写 `root`、`run`，或用有四仓读取权限的 GitHub CLI 在主仓运行以下命令。`RUN` 是 **SDK integration** 从 `dev` 调度返回的运行编号，不是某个 job 或最近一次成功的编号。

```bash
uv run --script scripts/ci/sdk_gate.py --root "$ROOT" --run "$RUN"
```

核对四仓当前提交、最新完整 attempt 的制品与正式锁、原生检查和审阅。`native` 为各仓原生阻断原因，`released` 为逐套件验证的正式版本，`blockers` 只列仍开放的成员。非零退出表示阻断或无法核实。未参与仓只核对冻结基线；已合并仓核对实际合入提交的 push CI。没有开放成员不等于已完成发布。

- 各仓按目标分支保护和规则集中的最高审批人数要求复核，只计有写权限的非作者对当前 head 的批准。仓库未要求审批时不额外要求第二人。代码所有者、最后一次推送等特殊审批仍须满足 GitHub 的判定；未解决讨论和阻塞审阅始终阻止放行。正式发布审批不变。
- 合成提交必须对应当前 head 和基线。原生检查读不到、CI 失败或仅候选通过时均不放行。新提供方须能搭配已发布的外部 SDK 工作；两个提供方都有新版本时先合平台，再重验插件 SDK。需要新包的消费者等正式锁和功能回归，不兼容的混合 PR 先拆分。
- 自动协调默认关闭。经授权后，先保护四仓默认分支、工作流和环境的部署来源，限制 `sdk-gate` 仅限主仓 `dev`，`sdk-notify` 仅限各配套仓 `main`。生产环境仍须独立审批。以下是 GitHub Actions 配置，不写入开发机 `.env`。
- 主仓 `sdk-gate` 使用专用 App 变量 `SDK_GATE_APP_ID`、环境密钥 `SDK_GATE_PRIVATE_KEY` 和独立随机签名密钥 `SDK_GATE_STATE_KEY`。App 安装在四仓，短期令牌只读源码、Actions、PR、Issues、规则并写 Checks；单独为主仓签发 Issues 写令牌。首次登记主仓 PR 时，App 自动创建并复用 **SDK PR registrations** 索引 issue，按原 PR 编号保存签名评论，不要求 PR 写权限。跟踪 issue 仍在原处登记。复核与发布始终用原 PR 或跟踪 issue 的 `root`，不要用索引编号。
- 在主仓 `sdk-gate` 另设 `SDK_NOTIFY_APP_ID` 和 `SDK_NOTIFY_PRIVATE_KEY`，使用下述通知 App 单独生成的私钥。调度和取消仅针对主仓联测与正式回归，完成事件触发 `SDK gate` 重新读取结果。不要换成 `GITHUB_TOKEN`，否则可能收不到后续事件。先配置凭据再启用或升级控制器。
- 下游 `sdk-notify` 使用独立 App 变量 `SDK_NOTIFY_APP_ID` 和环境密钥 `SDK_NOTIFY_PRIVATE_KEY`，只给主仓 Actions 写权限。此权限不能限定到单一工作流，因此不要复用发布、文档同步或协调 App。通知不检出源码，只发送仓名和事件 SHA，不能指定目标分支或证据。
- 四仓的 `SDK review` 记录 PR 和审阅变化，不授予令牌权限，不使用密钥。受保护默认分支通过 `workflow_run` 接收同仓唤醒，重新查询 GitHub，不读取信号作业的输出或制品。无需开放 `pull_request_target`。有冲突的 PR 可能不触发 `pull_request`，可手动唤醒主仓对账。
- 配置完成后再逐仓设置仓库变量 `SDK_GATE_ENABLED=true`。由主仓成员或协作者创建根记录。主仓按事件或每半小时串行对账，也可在 **SDK gate** 留空 `root` 和 `run` 手动唤醒。App 的签名索引在合入后仍保留。成员或基线变化先撤销整组旧结果，再调度；审阅或原生 CI 变化只复核。证据过期自动按同一登记重建，失败时完整重跑，不能改签名记录、删声明或用 `new` 绕过。
- 先以非必需检查观察。用真实测试组验证失效、拒绝、恢复及无关 PR 的不适用结果，再由维护者单独授权绑定 `SDK integration` 和来源 App。发生故障时暂停调度、停止合并，按保留的快照和运行编号只读排查。获准合并时仍须即时复核并绑定目标 head，逐仓合入，不自动合并或发版。

## SDK 发布与依赖升级

在 `YOAO` 仓的 Actions 中选择 **SDK rollout**。默认 `preview` 从当前提交和配套仓库构建 wheel，在临时工作区重算锁、检查插件目录并执行离线安装。不发布、不提交临时锁。跨仓联测可以指定配套 PR 的完整提交 SHA：

```bash
gh workflow run sdk-rollout.yml -R YOAO-Labs/YOAO --ref dev -f mode=preview \
  -f plugin_sha="$PLUGIN_SDK_SHA" -f plugins_sha="$PLUGINS_SHA"
```

`publish` 和 `refresh` 只能从 `dev` 手动运行，使用配套仓库的 `main`。前者依次调用两个仓库现有的 OIDC 发布流程，后者只接收已经发布的制品。两个模式都会校验正式制品并为有变化的下游仓库开 PR，不自动合并。应用候选验证要求 `packages/python-sdk/uv.lock` 已切换到 PyPI 正式 wheel。

### 关联发布与正式回归

启用自动协调后，提供方合入并通过推送检查，等门禁按新基线完成双轨联测。经批准在 `dev` 手动运行 `publish` 或 `refresh`，`root` 填签名登记所在的主仓 PR 或跟踪 issue 编号，不传 SHA。独立发布留空 `root`，不能据此结束关联组。

- 在 `sdk-rollout` 环境配置四仓只读 App：`SDK_ROLLOUT_READER_APP_ID` 与密钥 `SDK_ROLLOUT_READER_PRIVATE_KEY`，只读 Contents、Actions、Checks、Issues、Pull requests 和 Administration。它在生产审批后核验四仓事实，不写检查、不签登记、不发包。不要把门禁签名密钥交给发布作业。
- 核对 `sdk-handoff-<attempt>` 的代次、运行、候选摘要、生产分支与开放消费者。两次生产审批后均重验；只有生产分支可用于发布。正式包已齐全、锁更新失败时只用同一 `root` 执行 `refresh`。部分发布先恢复原发布任务，不重复发布或改标签。
- 从根记录查看 `sdk-delivery-<attempt>` 对应的三仓文件摘要、更新 PR 或 `already_current`。更新 PR 归原组，不写第二份声明。先合入经过审阅和原生检查的依赖 PR，再用正式锁回归仍开放的消费者。关闭未合并、摘要不同或分支推进都会阻断旧结论。
- **SDK regression** 独立验证 PyPI、npm 正式制品与锁。失败时重跑该运行的所有作业，不发包。没有文件变化也要验证四仓最新默认分支。全部适用的 PR 已合入、各仓推送检查和最终回归通过后，根记录才显示 `completed`。此后只保留证据，不调度候选；下次升级另行登记。

使用前配置受保护的 `sdk-rollout` 环境、GitHub App 和各发布环境。权限、重跑及只更新依赖的操作见[发布指南](https://yoao-labs.github.io/YOAO-Docs/dev/release#sdk-rollout)。

## PR 检查

目标为 `dev` 或 `ci/**` 的 PR、`dev` 推送以及手动 `tier=pr` 均通过 `CI / Plan`（`scripts/ci/plan-ci.mjs`）按变更域选测，日常合入 `dev` 不再跑全量。规划器使用 `git diff --name-status -z --no-renames` 采集改动，跨域改名同时命中两端域；纯文档改动仅运行 `CI / Docs` 与文档子集 `CI / Lint`；未知路径、空 diff、无法解析基线或改动 CI 规则时保守回退至全部 PR 级作业。同一 PR 或 `dev` 有新推送时，GitHub 会取消旧运行。

`CI / Verdict` 始终运行（`if: always()`），通过 `scripts/ci/verify-ci-verdict.py` 与 `scripts/ci/audit-e2e-requirements.mjs` 强制核对本次运行回执（`$GITHUB_SHA/$GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT`）、全部选中/跳过作业状态、Vitest 三片 JSON 回执、Pytest 分片 JUnit（含改动测试文件必跑及跨片零重复）以及必需 E2E 状态报告。缺报告、零用例、全跳过或注入回归均判失败。重跑请选择 **Re-run all jobs**。

`CI` 每周一次在夜间运行全量（每周日 UTC 20:17，北京时间周一 04:17），包含后端 4 片、全部 Owner 契约、ML CPU、SDK、Worktree 和含 `layout-stress` 的 32 套 E2E。手动触发全量或定向 PR 层分别使用 `gh workflow run ci.yml --ref <branch> -f tier=full` 与 `-f tier=pr`。周度全量失败时，`CI / Report`（`scripts/ci/nightly-report.py`）自动创建或更新带 `ci-nightly` 标签的问题，恢复通过后自动关闭；两周耗时（含排队）、资源消耗与漏检统计使用 `scripts/ci/ci-metrics.py`。已取消十分钟硬门槛与合并队列，目标为非文档 PR `p50 ≤ 12 分钟`、`p95 ≤ 20 分钟`，纯文档 PR `p95 ≤ 4 分钟`。

发布候选制品验证由独立工作流 `.github/workflows/release-verify.yml`（`v*-rc.*` tag 或手动 `workflow_dispatch`）执行，针对实际构建或指定的 API/Web 镜像、前端 `dist` 产物和 Python SDK sdist/wheel 运行全新安装、升级迁移（`scripts/validate_migrations.py`）、受限角色权限与备份恢复抽查及容器业务冒烟，并归档机器可读回执 `rc-verification-receipt.json`。验证失败或存在未关闭的 `ci-nightly` 阻断回归时只阻止发布，不阻塞日常 PR 或 `dev` 合并。

`CI / Python SDK` 使用仓库固定版本并校验发布清单和插件 wheel。PR 层 `CI / Pytest 1` 至 `Pytest 3` 使用 `apps/api/tests/ci-shard-plan.json` 中的 `pr` 3 片子集（收集前跳过 `pr.full_only` 慢模块，改动到的测试文件经 `--include-tests` 回拉）；周度与手动全量 `CI / Pytest 1` 至 `Pytest 4` 运行全部 4 片。`CI / API schema` 单独验证从空库和旧版升级的迁移路径。需要独立数据库的托管资源用例从迁移模板建库，后续写入在各自的库内完成。

CI 安装 Ubuntu 原生依赖和 Playwright 时，使用 runner 对应发行版的 Ubuntu 签名源。APT 必须完整更新索引后才能安装软件包。主归档获取失败时，从 MIT 的 Ubuntu HTTPS 镜像重新获取索引并重试一次。

需要 Chrome 的 E2E 使用 runner 自带的 Google Chrome Stable，并安装 Playwright 所需的系统库和 FFmpeg。runner 缺少该浏览器时由 Playwright 安装。运行日志会记录实际 Chrome 版本。

`CI / S3` 准备固定摘要的 `linux/amd64` RustFS 镜像（`docker.io/rustfs/rustfs`），供同一次运行的后端、Worktree 和 E2E 作业共用。首次从 Docker Hub 下载并保存镜像索引和平台清单，后续运行可复用 Actions 缓存。各 runner 离线启动前会核验平台清单和镜像 ID，并从容器提取随附的 `/usr/bin/rc` 客户端。

分片依据完整 CI 的四份 JUnit 报告通过 `apps/api/tests/plan_shards.py` 同时生成 4 片全量分配与 3 片 PR 子集计划，其余按模块路径哈希分配。复现时，在隔离测试环境的 `apps/api` 中使用对应 Pytest 作业的命令，包括全部 `--ignore` 参数及 `--shard-tier`。界面分片编号从 1 开始，pytest 的 `--shard-index` 从 0 开始。pytest 和 Vitest 默认不采集覆盖率。

## 按主题查阅

- **代码与配置**：[仓库地图](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/repository-map)、[API 参考](https://yoao-labs.github.io/YOAO-Docs/api/)、[设计系统](https://yoao-labs.github.io/YOAO-Docs/dev/reference/design-system)、[环境变量](https://yoao-labs.github.io/YOAO-Docs/dev/reference/env-vars)。
- **模块与权限**：[核心模块边界与按需部署](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/module-deployment)、[后端分层](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/backend-layers)、[升级指南](https://yoao-labs.github.io/YOAO-Docs/ops/upgrade-guide)。
- **部署与排障**：[Compose 部署](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/docker-compose)、[局域网部署](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/lan-production)、[故障排查](https://yoao-labs.github.io/YOAO-Docs/dev/troubleshooting/)。
- **数据集与存储**：[来源与增量同步](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/dataset-sources-and-sync)、[存储迁移](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/storage-migration-inventory)、[备份与恢复](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/storage-recovery)。
- **推理与训练**：[ML Backend 协议](https://yoao-labs.github.io/YOAO-Docs/dev/reference/ml-backend-protocol)、[训练执行器部署](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/docker-compose)、[实例分割验收](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/validate-segmentation-online-learning)。
- **文档维护**：[编写与维护文档](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/write-documentation)、[按需界面验收与媒体](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/update-screenshots)。历史决策与验证记录查阅 [ADR](docs/adr/README.md) 和[开发计划](docs/plans/README.md)。
