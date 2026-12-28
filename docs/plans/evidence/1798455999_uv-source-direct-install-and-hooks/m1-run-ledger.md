# M1 运行证据台账（uv 源码交付契约与 1.0.0 版本统一）

- Plan: [1798455999_uv-source-direct-install-and-hooks.md](../../1798455999_uv-source-direct-install-and-hooks.md)
- Date: 2026-12-28
- Environment: 本机 Linux x86_64（CUDA GPU 可用），`uv 0.11.29`

## 1. 契约与目录校验（本地单元与集成测试）

| 检查项                            | 仓库                     | 命令 / 范围                                                                          | 结果                                                                             |
| --------------------------------- | ------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `Plugin-SDK` Python 清单契约      | `Plugin-SDK`             | `pytest tests/test_sdk.py -q`                                                        | 17 passed（1 项无关失败：工作区残留未跟踪空目录 `yoao_plugin_sdk/notification`） |
| `Plugin-SDK` JS 清单契约          | `Plugin-SDK`             | `node --test test/sdk.test.mjs`                                                      | 6/6 passed                                                                       |
| 主仓 SDK 契约全套                 | `ai-annotation-platform` | `pytest tests/contracts/ -q`                                                         | 544/544 passed                                                                   |
| 主仓 `uv_venv` 源码契约与快照测试 | `ai-annotation-platform` | `pytest tests/test_plugin_uv.py -q`                                                  | 19/19 passed                                                                     |
| 主仓目标制品与设备契约测试        | `ai-annotation-platform` | `pytest tests/test_plugin_artifact_cache.py tests/test_plugin_device_contract.py -q` | 12/12 passed                                                                     |
| 主仓插件市场与目录同步测试        | `ai-annotation-platform` | `pytest tests/test_plugin_marketplace.py -q`                                         | 42/42 passed                                                                     |
| 官方插件目录清单与锁文件校验      | `YOAO-Plugins`           | `scripts/validate-catalog.py --write`                                                | 13/13 插件通过（6 推理 + 2 训练 + 4 主题 + 1 格式适配器）                        |
| 训练插件 `1.0.0` 清单与 CLI 测试  | `YOAO-Plugins`           | `trainer/libreyolo` & `trainer/ultralytics-yolo`                                     | 27/27 passed；22/22 passed                                                       |

## 2. 六个推理插件源码校验（`validate_uv_package_source`）

所有 6 个推理插件统一为 `1.0.0`，通过同一份 `manifest.json`（含 `extension.runtime_targets` 与 `weight_plan`）+ `pyproject.toml` + `uv.lock` 校验：

- `rapidocr`（`cpu` / `cuda`）：`v1.0.0`，`requires-python = ">=3.10,<3.14"`，extras `('cpu',)` / `('cuda',)`，内嵌剥离模型后的 `vendor/rapidocr`
- `ultralytics-yolo`（`cuda` / `cpu`）：`v1.0.0`，`requires-python = ">=3.11,<3.14"`
- `libreyolo`（`cuda` / `cpu`）：`v1.0.0`，`requires-python = ">=3.11,<3.14"`
- `sam3`（`cuda`）：`v1.0.0`，`requires-python = ">=3.12,<3.13"`，内置请求级 BF16 autocast 保护
- `grounded-sam2`（`cuda`）：`v1.0.0`，`requires-python = ">=3.10,<3.11"`
- `onnxtools`（`cuda`）：`v1.0.0`，`requires-python = ">=3.10,<3.14"`

## 3. 干净环境同步与真实入口实测（本机 CPU & CUDA）

### RapidOCR CPU（本机 / 断网离线）

- 同步命令：`uv sync --project plugins/inference/rapidocr --locked --no-dev --extra cpu --offline`
- 实际解释器：CPython `3.13.18`
- 耗时：热缓存离线同步 `0.16s`
- 未授权权重文件数：`0`（`site-packages/rapidocr/models/` 不存在）
- 访问插件 GitHub Release 下载地址次数：`0`
- 真实入口启动校验：`/health` 返回 `version=1.0.0`，`/setup` 暴露模型 `['ocr-det', 'ocr-e2e', 'ocr-rec']`

### SAM3 CUDA（本机 / 国内镜像加速 + 复用测试）

- 同步方式：`ensure_isolated_venv()` 使用清华 PyPI 镜像 + 南大 PyTorch cu128 镜像（逐个校验与 `uv.lock` 一致的 SHA-256，不改写锁文件）
- 实际解释器：CPython `3.12.11`（与 RapidOCR 的 `3.13.18` 共存）
- PyTorch 运行时：`torch 2.7.1+cu128`、`torchvision 0.22.1+cu128`、`torch.cuda.is_available() == True`
- 耗时：冷拉取（含 2.8 GB cu128 wheel）`96.07s`；热缓存干净重建 `3.39s`；健康环境重启复用 `0.0005s`（`rebuilt=False`，0 次 `uv sync`，0 次网络请求）
- 未授权插件权重文件数：`0`
- 访问插件 GitHub Release 下载地址次数：`0`
- 真实入口启动校验：`/health` 200 OK，`/setup` 暴露全部 5 个模型 `['sam3-detection', 'sam3-interactive-seg', 'sam3-segmentation', 'sam3-video-interactive-tracker', 'sam3-video-tracker']`

## 4. 尚未完成的后续环境证据（留待 M2–M4）

- SSH 远端节点实测：待 M2 接入 `plugin_ssh_deployer.py` 后记录。
- 真实浏览器市场安装 / 更新 / 回滚验收：待 M3 实施并提交维护者审阅。
- 存量迁移与断网离线包导入演练：待 M4 实施并提交维护者审阅。
