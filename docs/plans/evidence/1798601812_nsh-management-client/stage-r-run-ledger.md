# 阶段 R：独立分发、入口切换与 Python SDK 清理验收记录

[返回迁移计划](../../1798601812_nsh-management-client.md) · [构建和使用](../../../../apps/tui/README.md)

## 2026-12-31 · Linux x86_64 独立归档实测与 Python SDK 退役验收

### 1. 独立 `yoao-tui` 归档与无 Python 环境验证

- **构建与测试**：
  - `pnpm --filter @yoao/tui typecheck`：`nsh check` 0 错误（基于共享 `@yoao/api-types`）。
  - `pnpm --filter @yoao/tui test`：**350 / 350 通过**（0 失败，0 跳过）。
  - 归档产物与校验和（NSH `0.12.0` / `7b4d3a7`）：
    - `apps/tui/dist/yoao-tui.tar.gz`：SHA-256 `cd977c2fcb3750f92a7b99ba9d50f8ea194664ad1ec490bc5bf10669d36252c6`
    - `apps/tui/dist/yoao-tui/nsh/bundle.nshc`：SHA-256 `a4f5d7b8437744641193256db5bba50bec059dc0f02bc46f019efa1061450291`
    - 归档完整包含 `yoao-tui`、`nsh/` 资源、`LICENSE`、`LICENSE-NSH` 与配套 `yoao-tui.tar.gz.sha256`。
- **已验证目标环境与动态库矩阵**：
  - **已支持并实机验证**：Ubuntu 24.04 `x86_64`（`Ubuntu GLIBC 2.39-0ubuntu8.7`）。
  - `ldd /opt/yoao-tui/yoao-tui` 输出无缺库、无 glibc 弱版本警告，仅依赖系统基础库：`libgcc_s.so.1`、`libm.so.6`、`libc.so.6`、`/lib64/ld-linux-x86-64.so.2`。
  - **未验证环境**：其他 Linux 发行版 / 更低 glibc（如宿主机 `nsh` 构建期出现的 `GLIBC_2.39` 弱版本警告环境不列为已支持）、`arm64` 架构、macOS 与 Windows 均按计划未声明为已支持。
- **零 Python / 无 `yoao-sdk` 干净容器实库实测**：
  - 在干净 `ubuntu:24.04` 容器中确认 `python3`、`node`、`bun`、`yoao` 均不存在（`PY=NONE NODE=NONE BUN=NONE YOAO=NONE`）；
  - 执行 `sha256sum -c yoao-tui.tar.gz.sha256`（`yoao-tui.tar.gz: OK`）并解压运行 `./yoao-tui/yoao-tui` 直连隔离实库 `http://127.0.0.1:8100`（使用临时测试 API Key，测毕吊销）：
    - `120×32` `TERM=xterm-256color`：完整加载 6 个真实项目，进入 `h`「平台治理」，按 `Esc` 返回并按 `q` 正常退出（恢复终端光标 `\x1b[0 q`）；
    - `80×24` `NO_COLOR=1`：完整渲染真实项目列表、翻页计数与快捷键提示，按 `q` 正常退出。
- **评审容器同步**：`yoao-tui-d5`（`ubuntu:24.04`）内 `/app/nsh/bundle.nshc` SHA-256 与宿主机完全一致，`ldd` 无缺库，验收后已正常停止。

### 2. Python SDK（`packages/python-sdk`）清理与分布验证

- **破坏性清理范围（获显式批准，零外部转发层）**：
  - 删除旧版 Textual TUI 包 `packages/python-sdk/src/yoao/tui/`（`__init__.py`、`app.py`、`ml_stats_ws.py`）与独占测试 `tests/test_tui_states.py`、`tests/test_tui_training.py`、`tests/test_tui_training_contract.py`。
  - 更新 `packages/python-sdk/pyproject.toml`：移除 `[tui]` extra、从 `[test]` 移除 `textual>=8.2,<9`、从 `[tool.setuptools].packages` 移除 `yoao.tui` 并同步包描述。
  - 更新 `packages/python-sdk/src/yoao/cli/main.py`：移除 `yoao tui` 命令与 epilog 引用（不留调用外部二进制的转发层），完整保留 `yoao` CLI 自动化命令、`[cli]`、`[streams]`、`[plugins]`、`[protocol]`、Python API 与 `yoao.contracts.*` 便携契约。
  - 更新 `packages/python-sdk/tests/test_discovery.py`（断言 `describe_operation("tui")` 抛出 `unknown operation`，保留 `migrate-config` 的 `cli_command` 断言）与 `tests/test_feedbacks.py`。
  - 运行 `uv lock` 与 `.venv/bin/python scripts/generate_operation_catalog.py`：从 `packages/python-sdk/uv.lock` 移除 `textual` 及独占传递依赖（`linkify-it-py`、`mdit-py-plugins`、`platformdirs`、`uc-micro-py`），重新生成 `src/yoao/_operation_catalog.generated.json`（确认不含 `tui`）。
- **仓内契约与 CLI 验证（变基至 `origin/dev` `1481fb6f4`，`yoao-sdk 0.22.0` + `yoao-plugin-sdk 0.3.0`）**：
  - `cd packages/python-sdk && .venv/bin/python -m pytest -q tests/test_openapi_contract.py tests/test_discovery.py`：**35 / 35 通过**。
  - `.venv/bin/yoao --help` 中 `tui` 出现次数为 `0`；`.venv/bin/yoao tui` 返回 `No such command 'tui'.`（退出码 `2`）。
  - `cd packages/python-sdk && .venv/bin/python -m pytest -q`：**1,106 / 1,106 全部通过**（0 失败，0 错误，0 跳过）。
- **官方原版 `scripts/ci/test-sdk-distributions.py` 隔离 sdist / wheel 验证（临时目录测毕已清理）**：
  - 制品校验和：
    - `yoao_sdk-0.22.0.tar.gz`：`f1533b2d0041f4bb3177ebbd5e20171b3cde04681512a81e1325cbd49b80101f`
    - `yoao_sdk-0.22.0-py3-none-any.whl`：`2e98c4247212f4ca84c748ebbc334b14e21cbdd5ee0ad510f75f3b067f037f7a`
  - 静态与依赖检查：sdist/wheel 不含 `yoao.tui`、`[tui]` extra 或 `textual`；核心 sdist 离线能力查询与缺依赖 JSON 报错符合契约；叠加 `[test,plugins,protocol]` 与 PyPI 哈希锁定 `yoao-plugin-sdk==0.3.0` 后 `uv pip check`（36 个包）全部兼容，`yoao --version` 输出 `yoao 0.22.0@platform0.26.2`。
  - JUnit 汇总（Python `3.14.3`）：`sdk-repository.xml` **16 / 16 通过**、`sdk-installed.xml` **1,090 / 1,090 通过**（0 失败，0 错误，0 跳过，收集清单精确匹配）。
- **跨包与 CI 回归**：`pnpm --filter web typecheck` 0 错误；`node --test scripts/tests/plan-ci.test.mjs scripts/tests/plan-e2e-suites.test.mjs` **40 / 40 通过**；`node scripts/checks/check-workflow-names.mjs --strict` 合规。

### 3. 文档与变更记录同步

- 已同步仓库内文档与变更记录：`README.md`、`README.zh-CN.md`、`DEV.md`、`packages/python-sdk/README.md`、`CHANGELOG.md`（Unreleased 段记录 `yoao-tui` 新增管理写操作及移除 Python `yoao tui` / `yoao.tui` / `[tui]`）、`.agents/skills/yoao-sdk-contracts/SKILL.md` 及迁移计划状态摘要。
- `node scripts/checks/check-dead-links.mjs docs`：通过（扫描 188 个 Markdown 文件，0 死链）。

### 4. 剩余限制

- **本机系统 `/usr/bin/python3.11`**：本机系统 3.11 为 `3.11.0rc1`，离线 `test_plugin_uv.py` 需正式 `uv` 托管解释器（在 `.venv` 的 Python `3.14.3` 下运行官方 `scripts/ci/test-sdk-distributions.py` 已 100% 全绿）。
- **未触发发布与跨仓文档**：按计划本变更未修改任何版本号，未触发 PyPI / GitHub Release 发布；独立仓库 `YOAO-Labs/YOAO-Docs` 的在线安装与迁移页面须在文档仓按其流程同步。
- **平台兼容矩阵**：当前仅在 Ubuntu 24.04 x86_64（glibc 2.39）完成独立制品实机验证，其他架构或系统待实机补充证据后再声明。
