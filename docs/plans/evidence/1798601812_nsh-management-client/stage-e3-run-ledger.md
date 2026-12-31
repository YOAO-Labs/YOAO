# 阶段 E3：高影响治理操作验收记录

[返回迁移计划](../../1798601812_nsh-management-client.md) · [构建和使用](../../../../apps/tui/README.md)

## 2026-12-30 · Linux x86_64 本地自动化与回环打包终端验收

### 开放操作与风险边界

所有 E3 高影响操作均通过公共命令路径（`Review(kind="mutation")` → 服务端实时预览或高摩擦显式二次确认 → 提交前状态与权限复核 → `Session.sender` 无透明重试 → 写后回读核验与上下文刷新）；需要本机 Docker 权限的部署仍由授权部署器承担，TUI 仅调用平台公开接口，不执行本机 shell。

| 域           | 操作                                      | 接口与方法                                                                                  | 允许身份                                    | 预览、摩擦与并发保护                                                                                                                              | 可否撤销                                                   | 回读核验                                                                           |
| ------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 权限变更     | 更改项目成员角色                          | `POST .../members/{id}/role/preview` → `PATCH .../members/{id}/role` (200)                  | 团队版项目负责人/超管（含 `member.manage`） | **真实服务端实时预览**，携带 `preview_token` + `expected_version` + `reason`；存在 `blockers` 或 `requires_handoff` 时硬阻断，不代选接替人        | 后续可再次走预览流程调整                                   | 重读 `GET /projects/{id}/members` 核对新职责并刷新列表                             |
| 权限变更     | 移出项目成员                              | `DELETE /projects/{id}/members/{id}` (204)                                                  | 团队版项目负责人/超管（含 `member.manage`） | 须手动输入成员姓名或邮箱确认；提交前复核 `projectAccess` 与成员 `version`                                                                         | **不可撤销**（需重新添加才可恢复）                         | 重读 `GET /projects/{id}/members` 确认已移除并刷新列表                             |
| 资源删除     | 永久删除数据集                            | `DELETE /datasets/{id}` (204，携带 UUID `Idempotency-Key`)                                  | 数据集管理角色                              | 须手动输入精确数据集名称确认；提交前核对 `lifecycle_revision` 与 `updated_at`；409 `source_in_use` 拒绝并保留数据                                 | **不可撤销**                                               | 重读 `GET /datasets/{id}` 确认返回 404，并通过 `deskParent` 退回刷新后的数据集列表 |
| 存储回收     | 预审并启动准确版本回收                    | `POST .../reclaim-preview` → `POST .../reclaims` (202)                                      | 仅 `super_admin`（且 `can_preview=true`）   | **真实服务端实时回收预览**，原因 ≥ 8 字符，绑定 `impact_token` 与 `expires_at`；阻断项或过期令牌在提交前硬拦截                                    | **不可撤销**（物理删除准确版本）                           | 重读 `GET .../reclaims` 核对 `reclaim_id` 状态与阶段并刷新历史                     |
| 存储回收     | 启动内容核验 / 周期引用对账               | `POST .../verifications` (202) / `POST .../reference-reconciliation` (202)                  | 仅 `super_admin`                            | 核验要求 `can_start=true`，对账要求非运行中                                                                                                       | 只读异步核验/对账，不删除原件                              | 重读核验历史或对账状态并刷新                                                       |
| 个人密钥     | 重命名 / 吊销 API 密钥                    | `PATCH /me/api-keys/{id}` (200) / `DELETE /me/api-keys/{id}` (204)                          | 当前账号本人（仅有效未吊销密钥）            | 吊销须手动输入精确密钥名称确认；提交前重读确认未吊销；**全程不展示或留存原始明文密钥**                                                            | 重命名可改回；吊销**不可撤销**                             | 重读 `GET /me/api-keys` 核对新名称或 `revoked_at` 并刷新                           |
| 受控部署运维 | 确认解锁中断部署任务 / 删除已结束任务记录 | `POST /admin/plugin-deployments/jobs/{id}/acknowledge` (200) / `DELETE .../jobs/{id}` (200) | 仅 `super_admin`                            | 严格按 `status === "interrupted"` 与终态（`succeeded`/`failed`/`cancelled`）门控，提交前重查状态，409 锁冲突清晰提示；**不执行本机 shell/Docker** | 解锁与删除历史记录均**不可撤销**（删记录不影响已部署实例） | 解锁重读任务状态刷新；删记录通过 `deskParent` 退回刷新后的部署任务列表             |

未开放项：明文 API 密钥签发/轮换（避免明文凭据进入普通终端详情）、需指定工作交接人的成员角色变更、直接宿主机容器编排与非公开内部操作。

### 自动化与打包终端验证结果

- `pnpm --filter @yoao/tui typecheck`：`nsh check` 0 错误。
- `pnpm --filter @yoao/tui test`：**350 / 350 通过**（新增 `apps/tui/tests/e3-writes.test.mjs` 4 组覆盖全部 5 个高影响域的端到端契约测试，包含真实服务端预览阻断、过期 `impact_token` 拦截、精确名称二次输入校验、`409 source_in_use` 局部恢复、版本过期拦截、`deskParent` 返回刷新与回读核验）。
- `pnpm --filter @yoao/tui build` 成功打包 `apps/tui/dist/yoao-tui` 与 `yoao-tui.tar.gz`，`git diff --check` 无告警。
- 打包产物实测（Linux PTY 130×34，连接本地回环模拟 API）：实机验证 `apps/tui/dist/yoao-tui/yoao-tui` 通过浮窗输入完成精确名称确认的数据集删除（`DELETE /datasets/{id}` 204 + UUID `Idempotency-Key` + 404 回读 + 退回刷新数据集列表）与精确名称确认的 API 密钥吊销（`DELETE /me/api-keys/{id}` 204 + `吊销时间` 回读）。
- 容器镜像同步：`yoao-tui-d5`（`ubuntu:24.04`）内 `/app/nsh/bundle.nshc` SHA-256 与宿主机一致（`ad3c34a51b074bc708cd9c03d4a6c15a9661f89f9813e36abedb713d61eef13b`），`ldd /app/yoao-tui` 无缺库，验收后容器已干净停止。

### 剩余限制

- 隔离 `e2e` 栈未启用 Celery 与本机部署器执行器，且默认种子中暂无可执行的回收候选与中断部署作业，因此准确版本物理回收（202）、周期对账（202）与部署器任务解锁/删除的真实写回执留待专用执行器环境补测；上述接口的只读实库契约（均返回 `200`）与全量写路径自动化契约均已通过。
- 宿主机运行 `nsh` 构建仍有 `GLIBC_2.39` 弱版本警告；Ubuntu 24.04 容器内运行无警告。未验证其他架构或远程 CI。

## 2026-12-31 · 隔离实库（FastAPI + PostgreSQL）联调与无 Python 容器实测补录

- 环境：独立 `e2e` 隔离栈 `http://127.0.0.1:8100`（真实 FastAPI + PostgreSQL `filtering` 场景，所有临时 API Key、临时成员与临时数据集均在测试后清理恢复）。
- **项目成员角色变更与移出实库验证**：
  - 含未完成标注工作的真实成员触发 `POST .../members/{id}/role/preview`，真实服务端返回阻断项 `unfinished_annotation_work`，TUI 确认页硬阻断且按 `y` 零写请求；
  - 在 0 任务项目上临时加入成员后，走真实服务端 `POST .../role/preview`（真实 `preview_token` + `expected_version`）→ `PATCH .../role` 将角色由 `annotator` 变更为 `reviewer` 并在 PostgreSQL 回读确认；随后走「移出此项目成员（不可撤销）」流程：错误姓名被拦截，精确输入成员标识后 `DELETE`（204）生效并在 PostgreSQL 回读确认已移除。
- **数据集永久删除实库验证**：对 E2 临时点云数据集执行精确名称二次确认删除（`DELETE /api/v1/datasets/{id}` 204 + UUID `Idempotency-Key`），回读确认 404 并通过 `deskParent` 返回刷新后的数据集列表。
- **个人 API 密钥重命名与不可逆吊销实库验证**：在「平台治理 → API 密钥」对临时只读密钥执行重命名（`PATCH /api/v1/me/api-keys/{id}`）并回读确认；随后走吊销流程，错误名称被拦截，精确输入新名称后执行 `DELETE`（204），再持被吊销密钥访问 `/api/v1/auth/me` 实测返回 `401`。
- **存储回收与插件部署器实库读契约验证**：在真实后端打开「托管原件保留与回收」（`GET /api/v1/storage/managed-original-reclamation` 200，1 条）、「引用对账」（200）与「部署任务」（`GET /api/v1/admin/plugin-deployments/jobs` 200，0 条），无解析或契约错误。
- **干净 Ubuntu 24.04 容器（无 Python / Node / Bun / `yoao-sdk`）打包归档实库实测**：在 `ubuntu:24.04` 容器中核验 `python3`/`node`/`bun`/`yoao` 均不存在、`sha256sum -c yoao-tui.tar.gz.sha256` 通过、`ldd` 无缺库，解压运行 `yoao-tui` 直连 `http://127.0.0.1:8100`，在 `120×32 xterm-256color` 与 `80×24 NO_COLOR=1` 下完整渲染真实 6 个项目与「平台治理」并正常退出恢复终端光标。
