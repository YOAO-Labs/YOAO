# ADR-0224: Plugin-SDK 回迁主仓并维持三份独立制品与独立 SemVer

- **Status**: Accepted
- **Date**: 2027-01-01
- **Plan**: [1798808303_plugin-sdk-monorepo-repatriation.md](../plans/1798808303_plugin-sdk-monorepo-repatriation.md)

## Context

`YOAO-Labs/Plugin-SDK` 原本作为独立仓库维护 Python 包 `yoao-plugin-sdk` 与 JavaScript 包 `@yoao/plugin-sdk`。随着宿主平台、协议契约（`yoao.contracts.*`）、沙箱面板与插件 UI 在同一轮需求中高频协同演进，拆仓维护带来四类结构性成本：

1. **四端契约漂移**：同一套扩展清单、设备枚举、UI 节点、提案与训练器协议分别维护在 `YOAO` 后端、`packages/python-sdk/contracts/`、`Plugin-SDK` Python/JS 包与 `apps/web` 前端中，无法在单次 PR 中完成原子修改与跨语言一致性验证。
2. **自引用锁循环**：`YOAO` 为验证插件运行时需在 `packages/python-sdk/uv.lock` 反向钉死 PyPI 上的 `yoao-plugin-sdk`，`Plugin-SDK` 又在 `scripts/protocol-requirements.lock` 钉死 PyPI 上的 `yoao-sdk`，导致每次发布都需要双向串行合入和三仓自动锁 PR。
3. **跨仓门禁负担**：即使 `YOAO-Plugins` 无源码改动，仅涉及平台宿主与插件 SDK 的修改也必须触发四仓 `sdk-integration`、`sdk-gate` 与两轮提供方合入等待。
4. **文档同步竞态**：`YOAO`、`Plugin-SDK`、`YOAO-Plugins` 三源各自派发 `YOAO-Docs` 同步工作流，并发推进默认分支时反复产生快进冲突与重复自动 PR。

同类成熟项目（如 `stencil-hq/tern` 将 `tern-sdk` 迁回主仓并只读归档原仓、`zed-industries/zed` 在主仓维护 `extension_api` 同时将扩展生态留在独立仓库）表明：插件开发 SDK 属于平台扩展能力的一部分，而具体插件才是平台外部消费者。

## Decision

1. **将 `Plugin-SDK` 双包迁回 `YOAO` 主仓一级 `packages/` 目录**：
   - `packages/plugin-sdk-python/` 承载 `yoao-plugin-sdk`（Python `>=3.10`，基础依赖保持仅 `pydantic>=2.5`，保留全部 extras 与 `yoao-plugin` CLI）。
   - `packages/plugin-sdk-js/` 承载 `@yoao/plugin-sdk`（Node.js `>=20`，零运行时依赖，保留 `yoao-plugin-js` CLI），并登记至根 `pnpm-workspace.yaml`。
   - 保持一级扁平结构以匹配 `scripts/ci/test-suite-inventory.mjs` 扫描规则、`packages/ruff.toml` 继承链与工作区路径约定。
2. **保留三份独立外部制品与独立发布序列**：
   - 不将 `yoao-sdk` 与 `yoao-plugin-sdk` 合并为单一安装包，也不强制 SDK 与平台应用版本（`v<X.Y.Z>`）绑定。
   - `yoao-sdk` 沿用 `sdk-v<X.Y.Z>` 标签与 `sdk-publish.yml`；`yoao-plugin-sdk` 与 `@yoao/plugin-sdk` 同步升版，使用主仓标签 `plugin-sdk-v<X.Y.Z>`（预发布 `plugin-sdk-v<X.Y.Z>-rc.<N>`）及独立 OIDC 发布工作流 `plugin-publish.yml`，GitHub Release 均设置 `--latest=false`。
   - 仅发布 PyPI / npm SDK 包与 GitHub Release 校验和，不发布任何容器镜像。
3. **分阶段无损切流并归档原仓**：
   - `PR-1` 至 `PR-4` 先建立同仓原生 CI、协议单真源与 `apps/web` 工作区接入、新 OIDC 发布器及文档站读取主仓路径，期间保留旧四仓锁与现行门禁。
   - `PR-5` 在同一主仓 PR 中原子移除 `plugin-tests` 自引用锁、将 `sdk-rollout` 下游更新目标收敛为仅 `YOAO-Plugins`，并将跨仓联合门禁收敛为三仓（`YOAO` 唯一提供方 + `YOAO-Plugins` / `YOAO-Docs` 消费者）。
   - 首次主仓正式发包与公开源回归完成后，`PR-6` 更新下游文档链接，撤销旧仓权限与旧 Trusted Publisher，将 `YOAO-Labs/Plugin-SDK` 设为只读归档以永久保留历史标签与引用。

## Consequences

- 仅涉及宿主、`yoao-sdk`、`yoao-plugin-sdk` 与 `@yoao/plugin-sdk` 的改动退回单个 `YOAO` PR 与原生 `CI` 验证，不再需要跨仓声明与双提供方合入排序。
- `apps/web` 通过 `pnpm` workspace 直接复用 `@yoao/plugin-sdk` 的浏览器安全子入口，消除手写校验器副本。
- `YOAO-Labs/Plugin-SDK` 历史上已发布的 `0.1.0` 至 `0.4.0` 版本由 `scripts/ci/sdk_version.py` 永久禁止在主仓复用，且不在主仓补造历史标签。
- 维护者需在切流前于 `YOAO-Labs/YOAO` 配置受保护的 `npm` 环境，并在 PyPI、TestPyPI 与 npmjs.com 上将 `yoao-plugin-sdk` 与 `@yoao/plugin-sdk` 的 Trusted Publisher 切换至 `YOAO-Labs/YOAO` 的 `plugin-publish.yml`。
