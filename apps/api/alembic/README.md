# 数据库迁移基线

`apps/api/alembic/versions/0001_baseline.py` 是新迁移链的起点。文件名和 `revision` 都从 `0001` 开始，后续迁移按 `0002`、`0003` 递增，`down_revision` 指向上一条迁移。

- 空库：在 `apps/api` 用迁移账号运行 `uv run alembic upgrade head`。
- 当前链上的库：先停写、排空任务，备份数据库、对象版本和密钥。运行 `uv run alembic current` 核对版本，再按[升级指南](https://yoao-labs.github.io/YOAO-Docs/ops/upgrade-guide#baseline)升级。
- 插件面板和升级迁移从 `0004` 直接到 `0008`。已在 `0008` 的库不必重跑。若开发库停在临时版本 `0005`–`0007`，先用保留原迁移链的代码升级到 `0008`，再切换代码。不要用 `stamp` 跳过缺失的变更。
- 沙箱面板迁移从 `0008` 直接到 `0011`，包含工作台插件、受管面板审批和 uv 启动回执。已在 `0011` 的库无需重跑。停在临时版本 `0009` 或 `0010` 的开发库，先使用合并前的迁移链升级到 `0011` 再切换代码；一次性测试库可重建。不要用 `stamp` 跳过变更。
- 合并前的开发库：旧链也用过 `0001`，不能凭数字判断兼容性。旧库不支持原地升级；保留备份，改用独立空库。不要 `stamp` 或手改版本表。

基线不支持降级，回退须恢复匹配的备份。隔离验收在 `apps/api` 运行 `uv run python ../../scripts/validate_migrations.py --json`，仅限[专用测试环境](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/add-migration)。
