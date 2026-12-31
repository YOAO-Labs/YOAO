# 阶段 E2：项目、数据集、预标注与训练中风险管理操作验收记录

[返回迁移计划](../../1798601812_nsh-management-client.md) · [构建和使用](../../../../apps/tui/README.md)

## 2026-12-30 · Linux x86_64 本地自动化与回环打包终端验收

### 开放操作与风险边界

所有 E2 操作均通过公共命令路径（`Review(kind="mutation")` → 本地参数摘要确认 → 提交前权限与状态并发复核 → `Session.sender` 无透明重试 → 写后回读核验与刷新），服务端无预览接口时明确标注「本地参数摘要（服务端无预览接口）」：

| 域           | 操作                                         | 接口与方法                                                                                                  | 允许身份                                         | 校验与并发保护                                                                                                                                          | 可否撤销                                           | 回读核验                                                                         |
| ------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------- |
| 项目配置     | 修改项目名称、状态、截止日期、交互式 AI 开关 | `PATCH /projects/{id}` (200)                                                                                | 项目负责人或超管（含 `project.manage`）          | 名称 1–200 字符禁控制字符；公历日期校验；提交前复核 `projectAccess` 与 `updated_at`                                                                     | 可随时修改或切换恢复                               | 重读 `GET /projects/{id}` 核对变更值并刷新项目信息页                             |
| 项目批次     | 管理员锁定 / 解除锁定批次                    | `POST /projects/{id}/batches/{batch_id}/admin-lock` / `admin-unlock` (200)                                  | 项目管理员（含 `project.manage`）                | 归档批次禁用；锁定原因 1–500 字符；提交前复核 `projectAccess` 与 `admin_locked` 状态                                                                    | 可随时解锁 / 重锁                                  | 重读 `GET /projects/{id}/batches/{batch_id}` 核对 `admin_locked` 并刷新列表/详情 |
| 数据集资料   | 修改数据集名称、说明、点云坐标系             | `PUT /datasets/{id}` (200，携带 UUID `Idempotency-Key`)                                                     | 数据集管理角色（非归档数据集）                   | 归档只读禁止；名称/说明长度与控制字符校验；提交前核对 `archived_at` 与 `updated_at`                                                                     | 可随时修改，不影响原件                             | 重读 `GET /datasets/{id}` 核对变更值并刷新数据集详情                             |
| 数据源扫描   | 启动数据源目录扫描                           | `POST /dataset-sources/{source_id}/scans` (202)                                                             | 数据集管理角色（启用且未注销来源、非归档数据集） | 提交前核对数据集归档态、来源启用态与 `config_revision`；区分新建与复用活动扫描                                                                          | 异步只读观测，不自动登记或删除样本                 | 重读 `GET /dataset-scans/{run_id}` 核对运行状态与观测文件数并刷新来源详情        |
| 预标注失败项 | 重试 / 隐藏 / 恢复失败预测                   | `POST /admin/failed-predictions/{id}/retry` (202) / `dismiss` (200) / `restore` (200)                       | 具 AI 管理权限角色                               | 按 `dismissed_at` 区分可用操作；404 不丢底层项目页                                                                                                      | 隐藏与恢复互逆；重试为异步入队                     | 核对返回 `failed_id`/`status` 并刷新失败项列表                                   |
| 训练实验     | 取消运行中实验 / 恢复续训失败或已取消实验    | `POST /projects/{id}/training-runs/{run_id}/cancel` (200) / `resume` (202)                                  | 项目训练管理角色                                 | 严格按活动态（`queued/preparing/running/evaluating`）与可续训态（`failed/cancelled/executor_lost`）门控；提交前复核 `projectAccess` 与最新 `run.status` | 取消不可回退（保留检查点可续训）；续训入队后可取消 | 重读 `GET .../training-runs/{run_id}` 核对最新状态与执行次数并刷新实验详情       |
| 自动训练策略 | 立即检查触发条件 / 停用自动训练策略          | `POST /projects/{id}/learning-policy/check?task=...` (200) / `disable?task=...&expected_revision=...` (200) | 项目训练管理角色（仅已启用策略）                 | 停用携带服务端乐观锁 `expected_revision`；提交前复核 `projectAccess`、启用态与 `revision`                                                               | 停用不影响已运行实验，可重新启用                   | 重读 `GET .../learning-policy?task=...` 核对 `enabled`/`revision` 并刷新策略页   |

未开放项（留待 E3 评审）：权限/成员角色变更、项目/数据集/模型删除、存储回收与迁移写入、API Key 签发与吊销、插件/模型实例部署与卸载。

### 自动化与打包终端验证结果

- `pnpm --filter @yoao/tui typecheck`：`nsh check` 0 错误。
- `pnpm --filter @yoao/tui test`：**346 / 346 通过**（新增 `apps/tui/tests/e2-writes.test.mjs` 3 组跨 4 域端到端契约测试，覆盖项目配置与批次锁、数据集资料/坐标系与数据源扫描、预标注失败项与训练实验/自动策略的成功、拒绝、取消、并发过期状态拦截、断线结果未知不重放与写后回读）。
- `pnpm --filter @yoao/tui build` 成功打包 `apps/tui/dist/yoao-tui` 与 `yoao-tui.tar.gz`，`git diff --check` 无告警。
- 打包产物实测（Linux PTY 130×34，连接本地回环模拟 API）：实机验证 `apps/tui/dist/yoao-tui/yoao-tui` 端到端完成 `PATCH /projects/{id}`（状态变更）、`PUT /datasets/{id}`（点云坐标系变更并携带 UUID `Idempotency-Key`）与 `POST /admin/failed-predictions/{id}/retry`（202）并全部完成回读刷新。
- 容器镜像同步：`yoao-tui-d5`（`ubuntu:24.04`）内 `/app/nsh/bundle.nshc` SHA-256 与宿主机一致（`5a67ea65fa97254e54dbd7db9c9b64a8d25308ad2d9f4f500d44fa6a372aff6e`），`ldd /app/yoao-tui` 无缺库，验收后容器已干净停止。

### 剩余限制

- 隔离 `e2e` 栈未启用 Celery 与训练执行器，数据源扫描（202）、预标注失败项重试（202）与训练续训（202）的真实后台异步执行留待带 Worker 的完整测试栈验证；其客户端请求契约、并发复核与回读逻辑已在 `e2-writes.test.mjs` 与回环打包终端验证通过。
- 宿主机运行 `nsh` 构建仍有 `GLIBC_2.39` 弱版本警告；Ubuntu 24.04 容器内运行无警告。未验证其他架构或远程 CI。

## 2026-12-31 · 隔离实库（FastAPI + PostgreSQL）联调补录

- 环境：独立 `e2e` 隔离栈 `http://127.0.0.1:8100`（真实 FastAPI + PostgreSQL `filtering` 场景，超管账号）。
- **项目配置实库验证**：通过 `PATCH /api/v1/projects/{id}` 修改项目名称并在真实 PostgreSQL 回读确认，随后恢复原项目名称。
- **项目批次管理员锁实库验证**：对真实批次依次执行 `admin-lock` 与 `admin-unlock`，均在真实 PostgreSQL 回读确认 `admin_locked` 状态变更与恢复。
- **数据集资料与点云坐标系实库验证**：创建临时 `point_cloud` 数据集，通过携带 UUID `Idempotency-Key` 的 `PUT /api/v1/datasets/{id}` 更新 `axis_convention`（`kitti_camera`）与说明并在真实 PostgreSQL 回读确认（随后于 E3 实库用例中通过精确名称确认永久删除）。
