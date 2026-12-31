# 阶段 E1：私有视图、通知已读与站内通知偏好验收记录

[返回迁移计划](../../1798601812_nsh-management-client.md) · [构建和使用](../../../../apps/tui/README.md)

## 2026-12-30 · Linux x86_64 本地自动化与回环打包终端验收

### 开放操作与风险边界

所有 E1 写入均通过阶段 C 公共命令路径（`Review(kind="mutation")` → `Confirmation` → `Session.sender` 无透明重试 → 写后 `readBack` 核验与刷新），服务端无预览接口的操作在确认页明确标注「本地参数摘要（服务端无预览接口）」及可否撤销：

| 域                    | 操作                     | 接口与方法                                            | 允许身份                                    | 校验与并发保护                                                                                          | 可否撤销                             | 回读核验                                                                                      |
| --------------------- | ------------------------ | ----------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------- |
| Data Manager 私有视图 | 保存当前查询为私有视图   | `POST /projects/{id}/task-views` (201)                | 具项目访问权成员（`visibility: "private"`） | 名称 1–120 字符且禁控制字符；提交前复核 `projectAccess`；409 冲突提示换名                               | 可随时更新、重命名或删除             | 重读 `GET /projects/{id}/task-views?entity_scope=...` 核对 ID/名称/可见性，并刷新当前视图标签 |
| Data Manager 私有视图 | 用当前查询更新私有视图   | `PATCH /projects/{id}/task-views/{view_id}` (200)     | 仅视图创建者本人（私有视图）                | 提交前重查 `GET .../task-views/{view_id}` 核对归属、可见性与 `updated_at`                               | 可再次修改                           | 重读视图列表核对 `updated_at`，并更新当前视图标签                                             |
| Data Manager 私有视图 | 重命名私有视图           | `PATCH /projects/{id}/task-views/{view_id}` (200)     | 仅视图创建者本人（私有视图）                | 名称校验、拒绝同名提交、提交前核对 `updated_at`                                                         | 可随时再次重命名                     | 重读视图列表核对新名称；若为当前激活视图则同步更名                                            |
| Data Manager 私有视图 | 复制已有视图为新私有视图 | `POST /projects/{id}/task-views/{view_id}/copy` (201) | 具项目访问权成员（不改动原视图）            | 仅允许已保存视图（拒绝内置视图），目标固定 `visibility: "private"`，提交前核对源视图状态                | 可随时删除副本                       | 重读视图列表核对新副本 ID 与名称                                                              |
| Data Manager 私有视图 | 删除私有视图             | `DELETE /projects/{id}/task-views/{view_id}` (204)    | 仅视图创建者本人（私有视图）                | 提交前复核 `projectAccess` 与 `updated_at`                                                              | **不可撤销**（不影响任务与标注数据） | 重读视图列表确认 ID 已移除；若当前激活视图被删则回退「自定义」                                |
| 通知中心              | 标记当前通知为已读       | `POST /notifications/{id}/read` (200)                 | 当前账号本人                                | 仅对未读行开放；浏览通知仍只读不标已读；404 提示已读或不存在                                            | **不可撤销**                         | 重读 `GET /notifications/unread-count` 并刷新通知列表                                         |
| 通知中心              | 全部未读标为已读         | `POST /notifications/mark-all-read` (200)             | 当前账号本人                                | 未读为 0 时阻断；提交前重读 `/notifications/unread-count` 核对未读总数未变化                            | **不可撤销**                         | 重读未读计数并刷新通知列表首页                                                                |
| 通知中心              | 清空所有已读通知         | `POST /notifications/clear-read` (200)                | 当前账号本人                                | 仅清理已读，不影响未读                                                                                  | **不可撤销**                         | 重读未读计数并刷新通知列表首页                                                                |
| 通知中心              | 删除当前通知             | `DELETE /notifications/{id}` (200)                    | 当前账号本人                                | 404 提示不存在且不丢失底层项目页                                                                        | **不可撤销**                         | 重读未读计数并刷新通知列表首页                                                                |
| 站内通知偏好          | 切换 `in_app` / `toast`  | `PUT /notification-preferences` (200)                 | 当前账号本人                                | 仅对服务端已返回布尔值的事件开放；提交前重读 `/notification-preferences` 核对变更前状态未被其他会话改动 | 可随时切换恢复                       | 重读 `/notification-preferences` 核对持久化值并刷新偏好列表                                   |

未开放项：项目共享视图（`visibility: "project"`）的新建/修改/删除、外部通知渠道绑定与投递配置、权限与资源删除等高影响操作。

### 自动化与打包终端验证结果

- `apps/tui/nsh.json` 网络能力扩展为 `GET / POST / PATCH / PUT / DELETE`（保持远程仅 HTTPS、明文 HTTP 仅回环约束）。
- `pnpm --filter @yoao/tui typecheck`：`nsh check` 0 错误。
- `pnpm --filter @yoao/tui test`：**343 / 343 通过**（含新增 `apps/tui/tests/e1-writes.test.mjs` 5 组端到端契约测试，覆盖全部 6 类验收条件：成功、权限/归属/参数拒绝、取消不发写请求、并发过期状态 `updated_at`/未读数/偏好变更拦截、404/409 局部恢复与失权清屏、断线/5xx 结果未知不自动重放、写后回读及回读失败告警，以及 `Session.sender` 401 不透明重试）。
- 打包产物实测（Linux PTY 130×34，连接本地回环模拟 API）：实机验证 `apps/tui/dist/yoao-tui/yoao-tui` 通过 NSH 能力检查完成全部 4 种写方法：
  - 浮窗输入 `Dialog(autoFocus=true)` 创建私有视图 `POST /projects/.../task-views`（201）并回读核验；
  - `PATCH /projects/.../task-views/{id}`（200）、`DELETE /projects/.../task-views/{id}`（204）；
  - `POST /notifications/{id}/read`（200）；
  - `PUT /notification-preferences`（200）。
- 容器镜像同步：`yoao-tui-d5`（`ubuntu:24.04`）内 `/app/nsh/bundle.nshc` SHA-256 与宿主机一致（`b95caf2e3786a17d8ab3eb1335eae7bd927f6cf6c4252e5f3dc87d337d398f56`），`ldd /app/yoao-tui` 无缺失动态库；验收后容器已正常停止。

### 剩余限制

- 异步 WebSocket 跨端推送（`notifications.sync`）与 Celery 队列未在本轮开启；同步 HTTP 写后回读与跨账号 PostgreSQL 隔离已通过实库验证。
- 宿主机运行 `nsh` 构建仍有 `GLIBC_2.39` 弱版本警告；Ubuntu 24.04 容器内运行无警告。未验证其他架构或远程 CI。

## 2026-12-31 · 隔离实库（FastAPI + PostgreSQL）联调补录

- 环境：`node scripts/dev-worktree.mjs status --all --json` 确认独立 `e2e` 隔离栈运行在 `http://127.0.0.1:8100`（PostgreSQL + Redis + MinIO，种子场景 `filtering`，未启动 Celery）。
- **Data Manager 私有视图全链路实库验证（普通员工账号）**：
  - `POST /api/v1/projects/{id}/task-views` 新建私有视图并在真实 PostgreSQL 持久化；使用独立超管会话回读确认跨账号隐私隔离（超管不可见员工私有视图）；
  - 重复同名创建触发真实数据库唯一约束 409 冲突并准确拦截；
  - `PATCH` 更新查询条件后模拟其他会话并发修改触发 `updated_at` 过期拦截（零误写）；
  - 重命名、复制副本与 `DELETE`（204）删除两个临时视图并回读确认清理干净。
- **通知中心与站内通知偏好实库验证（普通员工账号）**：
  - 浏览未读通知后显式标记单条已读（`POST /api/v1/notifications/{id}/read`），真实 PostgreSQL 回读确认 `read_at` 已写入；
  - `PUT /api/v1/notification-preferences` 切换 `toast` 开关并在 PostgreSQL 核对持久化值后恢复原配置。
