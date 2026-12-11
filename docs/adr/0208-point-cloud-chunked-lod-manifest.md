# 0208 — 3D 点云分块八叉树 LOD 清单协议（`aap-pointcloud-lod/v1`）

- **Status:** Proposed
- **Date:** 2026-12-10
- **Deciders:** core team
- **Supersedes:** —

## Context

当前 3D 点云工作台采用单文件全量拉取与客户端一次性解码（`apps/web/src/pages/Workbench/stages/three-d/geometry/pcdParser.ts` + `pointcloud.worker.ts`），配合 `AutoPointBudgetController` 在 500 万点级单帧场景下可通过帧时间反馈动态控制渲染点数。

当测绘激光雷达、静态扫描或多回波拼接场景的单帧点数超过 1,000 万点（原始二进制体积 > 250 MiB）时，单文件下载与全量内存驻留将触发以下瓶颈：

1. 首屏必须等待完整 PCD 下载完成后才能渲染，首帧时间随点数线性恶化。
2. 客户端工作线程内存峰值与 GPU 顶点缓冲体积超过普通工作站 `workbenchMediaBudget` 硬上限。
3. 局部放大或三视图精修时仍需持有多余远场点云，无法按视锥与屏幕空间误差（SSE）按需加载。

| 选项                                                     | 主要卖点                                                     | 主要劣势                                           |
| -------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------- |
| **方案 A：版本化分块八叉树清单 `aap-pointcloud-lod/v1`** | 复用内容寻址、OPFS 本地缓存与 `AutoPointBudget` 视锥按需流式 | 需离线或后台预处理构建节点分块                     |
| 方案 B：仅客户端 HTTP Range 顺序截断单文件 PCD           | 无需服务端预处理                                             | PCD 顺序通常按扫描线排列而非空间均匀分布，局部缺洞 |
| 方案 C：引入外部第三方点云服务格式（Potree / Entwine）   | 生态成熟                                                     | 与现有内容寻址原件鉴权和 `apps/media` 边界割裂     |

## Decision

采用 **方案 A**：定义面向超大单帧点云的可选派生清单契约 `aap-pointcloud-lod/v1`，作为既有单文件 PCD 管线的渐进扩展（单帧点数 ≤ 500 万点继续走零预处理单文件直读）。

### 1. 清单结构（JSON）

```json
{
  "schema_version": "aap-pointcloud-lod/v1",
  "generation": 1,
  "source_fingerprint": "sha256:...",
  "total_points": 24500000,
  "axis_convention": "ego_x_forward",
  "bounds": {
    "min": [-120.0, -120.0, -4.5],
    "max": [120.0, 120.0, 32.0]
  },
  "attributes": ["xyz", "intensity", "rgb"],
  "node_format": "aap-pcnode-packed-v1",
  "chunk_file": {
    "content_id": "...",
    "sha256": "...",
    "size_bytes": 314572800
  },
  "nodes": [
    {
      "id": "r",
      "parent": null,
      "depth": 0,
      "point_count": 120000,
      "spacing": 0.45,
      "bounds": [-120.0, -120.0, -4.5, 120.0, 120.0, 32.0],
      "byte_offset": 0,
      "byte_length": 2400000
    }
  ]
}
```

### 2. 节点打包格式与读取策略

- **单包连续 Range 布局**：所有八叉树节点按广度优先顺序打包入单一不可变二进制对象，每个节点记录精确 `(byte_offset, byte_length)`，客户端按 HTTP `206 Range` 拉取并按 `(source_fingerprint, node_id)` 缓存在 OPFS `pcd-decoded-v1` 分区。
- **节点二进制编码（`aap-pcnode-packed-v1`）**：节点内坐标相对节点 `bounds.min` 量化为 `uint16[3]`（精度由 `bounds` 决定，每点 6 字节，相较 `float32[3]` 节省 50% 带宽与内存），可选附加 `uint8` 归一化反射强度与 `uint8[3]` 原生 RGB。
- **客户端视锥与点预算协同**：主视口依据相机视锥剔除不可见节点、按节点屏幕空间投影间距排序，在 `AutoPointBudgetController` 设定的实时点预算内加载并绘制节点；三视图精修优先请求与选中框相交的叶节点以获得全精度点云。
- **兼容与回退**：未生成 `aap-pointcloud-lod/v1` 或 `status !== "ready"` 时，工作台自动使用既有单文件 PCD 管线，零破坏性变更。

## Consequences

正向：

- 超大单帧点云首帧仅需拉取根节点（约 1–2 MiB），首屏渲染时间从数十秒降至亚秒级。
- 复用已有 `apps/media` 派生生命周期、短时授权读取（ADR-0207）、`workbenchMediaBudget` VRAM 记账与 OPFS `pcd-decoded-v1` 本地缓存。
- `AutoPointBudgetController` 可直接驱动节点级细节切换，避免交互期卡顿。

负向：

- 超过阈值的点云需要后台异步构建八叉树打包对象，增加派生存储占用（约原始 PCD 体积的 50%–70%）。
- 客户端 `PointCloudScene` 需在后续阶段支持多节点几何体池化与跨节点点云分割索引映射。

## Alternatives Considered

**方案 B（HTTP Range 顺序截断单文件 PCD）**：激光雷达原始点序按线束/方位角顺序存储，截断前缀会导致大面积扇区缺失，无法作为全局预览。

**方案 C（Potree / Entwine 独立服务）**：引入额外对象组织与鉴权模型，无法直接复用平台统一的不可变内容身份与 `apps/media` 生命周期治理。

## Notes

- 客户端前置准备：`apps/web/src/pages/Workbench/stages/three-d/rendering/autoPointBudget.ts`、`apps/web/src/utils/opfsBinaryCache.ts`、`apps/web/src/pages/Workbench/stage/shared/workbenchMediaBudget.ts`。
- 关联计划：[docs/plans/archive/1796915659_cross-modal-media-engine-upgrade.md](../plans/archive/1796915659_cross-modal-media-engine-upgrade.md)。
- 后续实施边界：需评审确认目标数据集最大单帧点数阈值后，再于 `apps/media` 与 `apps/api` 落盘派生构建器与清单路由。
