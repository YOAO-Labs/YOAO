# SDK 跨仓联测执行台账

[实施计划](../../1798610252_sdk-cross-repo-integration.md)

## 2026-12-30 · P0.1 · 已合入源码的只读快照

本地在 `YOAO/dev@dc643e1a9` 上运行尚未提交的解析器。以 [YOAO#288](https://github.com/YOAO-Labs/YOAO/pull/288) 正文的配套 PR 列表作为人工核对依据，显式传入 [sdk-integration.md](../../../ci/sdk-integration.md#sdk-联测快照) 的 YAML 示例，未修改历史 PR 或推断链接。`coordinator_sha` 是运行时本地 HEAD，不是解析器已合入的证明。

- 预期：仅接受四个已合入 PR，保留原 head 与合并提交；默认分支若已前进，证明仍包含合并提交，检出当前冻结的基线。
- 实测：通过 GitHub 只读 API 获取四仓提交与源码版本，`--previous` 和 `--verify-workspace` 核对四个现有检出的 HEAD，重新读取远端后 `cmp` 确认两份快照逐字节一致。Docs 的合并提交与当前 `main` 不同，实际走了祖先校验。

| 仓库与 PR                                                            | PR head        | 合并提交       | 冻结的目标分支提交 |
| -------------------------------------------------------------------- | -------------- | -------------- | ------------------ |
| YOAO#288                                                             | `c14eb00100b3` | `dc643e1a9db3` | `dc643e1a9db3`     |
| [Plugin-SDK#17](https://github.com/YOAO-Labs/Plugin-SDK/pull/17)     | `d1b47bbf15ae` | `4698a7d9553b` | `4698a7d9553b`     |
| [YOAO-Plugins#18](https://github.com/YOAO-Labs/YOAO-Plugins/pull/18) | `423c72427c24` | `ed85bf8a89c8` | `ed85bf8a89c8`     |
| [YOAO-Docs#24](https://github.com/YOAO-Labs/YOAO-Docs/pull/24)       | `ac5ce286c423` | `be86c5d6a7e4` | `6bc43448224f`     |

`integration_digest`：`2fc4de02e38c8d9133f4123f1dcc26ffe10dc7ed078fd65b6d40c172e17e4a34`。源码版本：`yoao-sdk` 为 `0.21.0`，`yoao-plugin-sdk` 和 `@yoao/plugin-sdk` 均为 `0.2.1`。该摘要标识联测输入，不是制品摘要。

本地 `test_sdk_integration.py` 28 项通过。覆盖显式与自动配对、跟踪 issue、跨页歧义、登记冲突、关闭和换绑、合入后基线变化、篡改及检出偏差。Ruff、工作流命名、actionlint 和入口文档检查通过。未触发 GitHub Actions，未验证托管令牌权限、制品上传下载、wheel 兼容性或正式安装。

## 2026-12-30 · P0.2 候选制品与四仓回执

沿用上述 #288 快照，在隔离检出中使用本地新增的验证入口。各仓 HEAD 与快照一致，但新增脚本尚未提交到这些远端版本。这是本地候选演练，不是四仓原生 CI、正式依赖安装或 GitHub Actions 的运行结论。

`yoao-p02-oShIC2az` 的候选清单 SHA-256 为 `d3ad94551b6f264b9f36aa83cd0ee6a0e334ad53f7e113ba330ef5404416f0e7`。一次构建生成两份 Python wheel、平台 sdist 和插件 npm tarball。汇总器接收 16 份成功回执，核对输入、清单、四份文件摘要和各自实际检出，`sdk-results.json` SHA-256 为 `b3ef4e0c8f34f77235c60e71e0e24d2b4b24bd3d6c067c9219514505b2ff07d1`。

| 归属         | 通过的作业 | 验证结果                                                                                                                                                                                                                    |
| ------------ | ---------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| YOAO         |          2 | 分发仓内 16 项、仓外安装 1103 项通过，JUnit 对账通过；另用干净检出完成三仓临时锁预览。                                                                                                                                      |
| Plugin-SDK   |          4 | Python 3.10、3.11、3.12 各 482 项通过；Node 20 从已安装 tarball 入口运行 12 项通过。                                                                                                                                        |
| YOAO-Plugins |          9 | 目录核对 13 个插件，RapidOCR CPU 启动、属性质检示例通过。推理：LibreYOLO 86、Ultralytics 439（另跳过 2 项）、RapidOCR 155、ONNXTools 113、Grounded-SAM2 195、SAM3 245 项通过。训练器：LibreYOLO 67、Ultralytics 46 项通过。 |
| YOAO-Docs    |          1 | 用四仓源码执行 OpenAPI 同步、全量文档检查、插件代码生成核对、训练参考校验和站点构建。未部署。                                                                                                                               |

- 拒收实测：独立 `stage-sdk` 构建出的同名同版本不同字节插件 wheel、缺包、多包、清单 attempt 不符、Docs 检出不符均被拒绝。另将真实回执分别改为错误 attempt、错误 Docs 提交、失败结论或缺项，均未通过汇总。
- 检查：解析、制品、依赖锁与分发门禁测试共 77 项通过；隔离 `PYTHONPATH` 后重跑制品测试 21 项通过。原生 JS 入口 12 项通过。四仓相关工作流 actionlint、主仓工作流命名、Shell 语法、Ruff 与格式检查通过。
- 首轮本地运行遇到未初始化的子模块、宿主 Python 路径污染、并发子进程及大包下载超时。初始化固定子模块、清除继承的 `PYTHONPATH` 并分批执行后通过，未修改用例超时或跳过失败用例。保留原始日志、失败回执、JUnit 和汇总；已移除临时检出、虚拟环境与大包目录。
- 仍需在托管环境核验权限、按上传 ID 分发、重跑隔离及汇总前远端复核。P0.3 前保留既有固定提交，不将本轮候选结果用于正式轨道。

## 2026-12-30 · P0.3 · 正式依赖不兼容，保留并行观察

**判定：不切换原生 CI。** `test-revisions`、各仓固定检出及当前选测和 Verdict 保持不变。正式轨道已有可复现的安装、启动和契约失败。未发布、未更新正式锁，未触发托管工作流。

- 样本：重新读取 #288 配套组，`integration_digest` 与 P0.1 一致。使用本地验证入口，未提交到远端。工作机重启前后的运行分开记录，不合并回执。
- 重启前：主仓分发与正式插件包组合安装和依赖检查成功，启动时缺少 `yoao_protocol_v2`。Plugin-SDK 在 Python 3.10、3.11、3.12 上搭配正式平台包均缺少 `yoao.contracts`；RapidOCR 源码启动、Ultralytics 和 SAM3 同样无法导入。两项训练器通过。RapidOCR 和 ONNXTools 的哈希安装另有 `opencv-python` 依赖检查失败，不能将这些失败归因于 SDK，也不能跳过检查。
- 重启后：独立运行 `p03-hfLqcFYO`，候选清单 SHA-256 为 `570f6354c385640eff69360046ffa7babe26b2c1fb0d4643417df8926299ab56`。已保留的候选分发、三版 Python 协议、JS、插件目录、两项轻量推理、两个训练器和文档结果仅作分项证据。未完成全部矩阵，不出具整轨通过结论。
- 正式缺口：`yoao-sdk` 正式锁为 `0.21.0`，`yoao-plugin-sdk` 正式锁为 `0.2.0`。属性质检示例要求后者至少为 `0.2.1`，安装冲突。两个公开 Python 包可以一起启动，但不提供当前契约所需的 `yoao.contracts`。相同插件版本的 npm 包可安装、可加载，但不导出 `bboxCandidate`。
- 验证：制品、正式轨道、依赖锁与分发门禁相关测试共 67 项通过。验证了单轨失败、跳过以及跨 attempt 不放行；工作流命名、actionlint、Shell 语法、Ruff 和文档构建通过。已停止其余本地重型作业，清理临时检出及运行环境。后续重型矩阵留给隔离的 CI Runner，不在工作机上并行安装或编译。

## 2026-12-30 · P0.3 · 正式锁回归与原生 CI 切换

- [SDK rollout](https://github.com/YOAO-Labs/YOAO/actions/runs/52719152442/attempts/2) 发布平台 SDK `0.22.0` 和插件 SDK `0.3.0`。正式锁已合入 [YOAO#291](https://github.com/YOAO-Labs/YOAO/pull/291)、[Plugin-SDK#19](https://github.com/YOAO-Labs/Plugin-SDK/pull/19)、[YOAO-Plugins#20](https://github.com/YOAO-Labs/YOAO-Plugins/pull/20)。三仓 27 个文件与审查过的更新一致。主仓推送由 [#290 后的 CI](https://github.com/YOAO-Labs/YOAO/actions/runs/52727049087) 取代并通过。
- 跨仓组：[YOAO#292](https://github.com/YOAO-Labs/YOAO/pull/292)、[Plugin-SDK#20](https://github.com/YOAO-Labs/Plugin-SDK/pull/20)、[YOAO-Plugins#21](https://github.com/YOAO-Labs/YOAO-Plugins/pull/21)、[YOAO-Docs#25](https://github.com/YOAO-Labs/YOAO-Docs/pull/25)。保留 [YOAO#290](https://github.com/YOAO-Labs/YOAO/pull/290) 和 [YOAO-Plugins#19](https://github.com/YOAO-Labs/YOAO-Plugins/pull/19) 的本地串行安装、缓存和锁复核。
- [首次远端演练](https://github.com/YOAO-Labs/YOAO/actions/runs/52728043374)：独立分支只读触发，非 `dev` 手动调度。输入摘要 `97a11226044a3e3f41dfea887137510cca38bb7ccd98a8062625a5f38233be04`。正式轨道 16 份回执的 64 个阶段均成功，核对了提交、Python wheel 摘要、npm 来源及完整性。候选 15 项通过，[文档失败](https://github.com/YOAO-Labs/YOAO/actions/runs/52728043374/job/163191195876)：pnpm 安装了外层工作区，文档缺少 TypeScript。候选汇总跳过，总判定失败，不能将单轨成功视为整组成功。
- 切换后文档安装忽略外层工作区，仍使用文档仓冻结锁。沿用首次登记重算四仓，完整结果以根 PR 对应的最新运行、快照与回执为准，不沿用首轮成功项。没有执行合并、发布或部署操作的联测权限。

## 2026-12-30 · P0 默认分支验收与 P1 观察边界

- [分支联测](https://github.com/YOAO-Labs/YOAO/actions/runs/52729960790)通过后，四个 PR 均按已核验的 head 合入。实际推送：[Plugin-SDK `af6086c`](https://github.com/YOAO-Labs/Plugin-SDK/actions/runs/52734920281)、YOAO-Plugins `352d96b`（[推理](https://github.com/YOAO-Labs/YOAO-Plugins/actions/runs/52734981768)、[训练器](https://github.com/YOAO-Labs/YOAO-Plugins/actions/runs/52734981762)、[格式适配器](https://github.com/YOAO-Labs/YOAO-Plugins/actions/runs/52734981708)）、[YOAO-Docs `a6303be`](https://github.com/YOAO-Labs/YOAO-Docs/actions/runs/52735046332)、[YOAO `15bb204`](https://github.com/YOAO-Labs/YOAO/actions/runs/52735103671) 全部通过。
- [主仓 `dev` 手动登记 #292](https://github.com/YOAO-Labs/YOAO/actions/runs/52735175980)：首次尝试 36 项通过，候选、正式各 16 项，输入摘要 `6bb810b0bf1efa922aa16aeeb1faeaa73c8f2d2bcecae626864cfc62768779ed`。这是已合并组的双轨证据，不是开放 PR 的审阅或回写验收。
- P1 观察前核对四仓默认分支：均未启用保护，未配置独立的门禁和通知环境。未改 App、密钥、规则或生产入口。真实跨仓回写、来源绑定和阻断恢复尚未验收。

## 2026-12-30 · P1 / P2 · 当前 PR 的观察和正式回归

- [YOAO#294](https://github.com/YOAO-Labs/YOAO/pull/294) 保持原登记，配套 [Plugin-SDK#21](https://github.com/YOAO-Labs/Plugin-SDK/pull/21)、[YOAO-Plugins#22](https://github.com/YOAO-Labs/YOAO-Plugins/pull/22)、[YOAO-Docs#26](https://github.com/YOAO-Labs/YOAO-Docs/pull/26)。只更新配套三仓，主仓仍在 `a9bc707` 时，[原先通过的双轨结果](https://github.com/YOAO-Labs/YOAO/actions/runs/52738558260)被实时复核拒绝：`SDK snapshot mismatch`。这是旧结果失效的只读证据，不是 App 回写。最终提交的运行链接保留在根 PR，避免为记录自身提交再次改变快照。
- 只读回放[正式发布的更新清单](https://github.com/YOAO-Labs/YOAO/actions/runs/52719152442/attempts/2)：三仓原 PR 的基线、真实 head、实际合入提交和最新默认分支均可追溯，5、1、21 个文件的摘要一致。再按最新基线验证无差异路径，三仓均为 `already_current`，复核了相同的 27 个文件和四仓最新推送检查。历史 PR 没有新式签名登记，不能据此写入 `completed`。
- [首次正式回归演练](https://github.com/YOAO-Labs/YOAO/actions/runs/52744766566)在冻结阶段拒绝复用：插件 SDK 发布后只改过 npm 包之外的测试。改为核验 Python 包目录、npm 清单、发布入口与打包范围，拒绝打包测试目录或更改源码。[第二次演练](https://github.com/YOAO-Labs/YOAO/actions/runs/52745141078)共 19 项通过：冻结、17 个正式套件、最终复核。四仓与 #292 验收基线相同；只有一份正式快照，摘要 `928ab72a51d9560902a9a3cf73ee24abb5dc260f8f4fc1b38db3c357565e3421`。只读临时分支推送触发，不是 `dev` 调度，不具有生产验收资格。
- 本地离线用例覆盖零仓、单仓、多仓更新，审批漂移、部分发布、关闭未合并、丢失回执、回归失败重试、刷新保留已合入 PR 与完成后重复事件。尚未授权配置四仓保护与专用凭据，未在真实生产窗口演练两次审批、创建新依赖 PR 或修改签名记录。
