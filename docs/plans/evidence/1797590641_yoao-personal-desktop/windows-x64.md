# YOAO-P 个人桌面版 — Windows x64 实机验收证据

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 关联证据：[平台无关](platform-agnostic.md) · [macOS arm64](macos-arm64.md) · [Linux x86_64](linux-x86_64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 约束：WSL 或 Docker 容器不能代替 Windows 原生普通用户环境证据。

## 阶段验收矩阵（Windows x64）

| 阶段                        | 状态                | 当前准备度与阻断说明                                                                                                                                                                                          |
| --------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1a                         | 待 Windows 实机验证 | Rust `yoao-os`/`yoao-host` 已条件编译 Job Object（`KILL_ON_JOB_CLOSE`）、非 symlink 工具定位与最小环境（保留 `SYSTEMROOT`/`USERPROFILE`/`TEMP`）；受限令牌 / ACL / AppContainer 隔离需在原生 Windows 实机验证 |
| D2a / K2a                   | 待 Windows 实机验证 | 跨端协议与测试已就绪，待原生 Windows 浏览器/Electron 实机复验                                                                                                                                                 |
| D3a                         | **存在平台阻断项**  | 见下方阻断清单（原生队列发行版与 Celery 非 `prefork` 执行池）；RustFS 1.1.0 / PG16 / FFmpeg / libvips 离线二进制待原生实测，详见 [d3a-runtime-matrix.md](d3a-runtime-matrix.md)                               |
| D1d                         | 待 Windows 实机验证 | `safe_root.rs` 已实现 `NtCreateFile` 逐段打开（拒绝重解析点、设备路径与 ADS 并核验卷与 File ID），跨平台单元测试覆盖了 Windows 路径拒收向量；中文长路径、junction、盘符变化与拔盘待原生 Windows 实测          |
| D2b / D2c / D1b / D1c / D1e | 待 Windows 实机验证 | 跨端实现已完成，待原生 Windows CPU 与 NVIDIA CUDA 实机验证                                                                                                                                                    |
| D3b-1 / D3b-2               | 依赖 D3a 阻断解除   | 待 D3a Windows 原生队列与执行池方案闭环后实测                                                                                                                                                                 |
| D4a-1 / D4a-2 / D4a-3       | 待 Windows 实机验证 | Electron 壳与 `yoao-asset://` 跨端代码已就绪；D3D12 / Media Foundation 硬解与原生对话框待 Windows 实机验证                                                                                                    |
| D4b / D4c                   | 待实施              | Windows 客户端连接远端 Linux GPU 主机及 Windows 安装程序打包、签名、升级恢复与卸载                                                                                                                            |

## 已知 Windows 平台阻断项（实机前必须决策与验证）

1. **原生队列发行版缺失（D3a）**：Redis 7.4+/8.x 与 Valkey 均缺少官方原生 Windows 可再分发发行版，且计划禁止以 WSL 或容器替代。进入 Windows 专项阶段前需评估并实测合格的原生替代方案。
2. **Celery Windows 执行池（D3a）**：`apps/api/app/workers/celery_app.py` 已对仅限 `prefork` 的 `worker_max_memory_per_child=512_000` 做平台守卫，但计划明确禁止将 `--pool=threads` 或同步执行当作 `prefork` 等价替代；Windows 原生需验证支持硬超时强杀、物理退出与内存回收的执行模型，若无合格组合则按计划阻断并另评执行方式。
3. **进程与文件隔离（D1a-3）**：Job Object、进程组与过滤环境变量不能单独充当沙箱；需在原生 Windows 普通用户环境下实测受限令牌、ACL 与必要的 AppContainer 对官方格式适配器与插件的隔离有效性。

## 后续 Windows 实机验证记录区

待 macOS arm64 与 Linux x86_64 收口后，在真实 Windows x64 普通用户环境逐项补录实机结果（失败与修复分开记录）。
