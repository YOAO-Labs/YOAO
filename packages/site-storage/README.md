# 站点只读存储与协议原语（`yoao-site-storage`）

`yoao-site-storage` 是仅依赖 Python 标准库的内部共享包（`Private :: Do Not Upload`），供中心 API、桌面宿主运行时与独立站点 Agent（`apps/storage-agent`）共同使用。它不导入 API Settings、数据库、Redis、Celery、训练执行器或图像解码依赖。

## 模块划分

- `yoao_site_storage.roots`：跨平台受控只读根原语（`RootSpec`、`capture_anchor`、`scan_directory`、`browse_directory`、`probe_directory`、`content_file`）。安全打开优先调用共享 Rust 原语 `yoao_native`（Linux `openat2`、macOS 固定目录句柄逐段 `openat` + `O_NOFOLLOW` + `st_dev` 挂载边界核验、Windows 相对父句柄逐段 `NtCreateFile`），不支持的平台返回 `safe_open_unsupported`，绝不回退到普通路径 `open()`。
- `yoao_site_storage.stage`：有界临时校验 stage（`stage_content`、`VerifiedStage`），在调用方传入的私有状态目录中创建 `0600` 立即解除链接的临时文件，并在读取前后复核内容长度、SHA-256 与来源目录身份。
- `yoao_site_storage.protocol`：中心与只读站点 Agent 之间的无依赖线协议校验（`parse_json`、`canonical_json`、`digest`、`validate_command`、`validate_result`、`validate_ack`、`validate_capabilities`、`ProtocolError`）。

## 本地纯测试

仅依赖 Python 标准库与 pytest，无需数据库或服务：

```sh
PYTHONDONTWRITEBYTECODE=1 \
PYTHONPATH=packages/site-storage/src \
apps/api/.venv/bin/python -m pytest \
  -c packages/site-storage/pyproject.toml \
  -p no:cacheprovider packages/site-storage/tests
```
