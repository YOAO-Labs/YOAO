# 服务端内部共享原语（`yoao-server-core`）

`yoao-server-core` 是私有内部共享包（`Private :: Do Not Upload`），由 `apps/api`、`apps/inference` 与运维脚本共用，包含两组跨进程契约与安全校验原语：

- `yoao_server_core.pg_role_guard`：受限 PostgreSQL `LOGIN` 角色最小权限校验（`verify_function_only_role`、`FunctionRoleUnavailable`）。本模块不导入 ORM、数据库驱动或 Pydantic，校验调用方仅持有允许清单内的函数执行权限，拒绝额外表、序列、schema、数据库或超级用户权限。
- `yoao_server_core.workspace`：`apps/api` 与 `apps/inference` 共用的项目访问权限模型（`access`）及受限行读取契约（`member_values`、`project_query_contract`、`project_query_values`、`project_read_authority`、`wire`）。仅由 `apps/api` 使用的纯展示投影、项目快照与排他锁解码已归回 `apps/api/app/modules/workspace/`。
