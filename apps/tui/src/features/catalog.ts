import type { DatasetListResponse, DatasetOut, DatasetWorkbench } from "@yoao/api-types";
import {
  availability,
  bytes,
  datasetTypes,
  managesDataset,
  readDataset,
  requireStorage,
  supportsSources,
} from "./data-chain.ts";
import { datasetProjects, versions } from "./dataset-projects.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import { datasetActions } from "./dataset-writes.ts";
import { quality } from "./quality.ts";
import { sources } from "./sources.ts";

const states = { active: "使用中", archived: "已归档", all: "全部状态" };
type Selection = {
  state: keyof typeof states;
  search?: string;
  data_type?: string;
  location_id?: string;
  has_scenes?: boolean;
};

const axes: Record<NonNullable<DatasetOut["axis_convention"]>, [string, string]> = {
  iso_8855: ["ISO 8855", "+X 前 / +Y 左 / +Z 上"],
  ros_rep103: ["ROS REP-103", "+X 前 / +Y 左 / +Z 上"],
  kitti_camera: ["KITTI camera", "+X 右 / +Y 下 / +Z 前"],
  opencv_camera: ["OpenCV camera", "+X 右 / +Y 下 / +Z 前"],
  apollo: ["Apollo", "+X 右 / +Y 前 / +Z 上"],
  y_forward: ["Y-forward", "+X 右 / +Y 前 / +Z 上"],
  sustechpoints_demo: ["SUSTechPOINTS demo", "+X 左 / +Y 后 / +Z 上"],
  raw: ["Raw（不归一化）", "+X 源 X / +Y 源 Y / +Z 源 Z"],
};

function axisFields(data: DatasetOut) {
  if (data.data_type !== "point_cloud") return;
  const stored = data.axis_convention;
  const key = stored ?? "iso_8855";
  check(typeof key === "string");
  if (!Object.hasOwn(axes, key)) return { 坐标系: key, 轴向: "不支持此坐标系，无法确定轴向" };
  const [label, directions] = axes[key];
  const source = stored === null ? "Web 默认，未设置" : (stored ?? "Web 默认，未返回设置");
  return { 坐标系: `${label}（${source}）`, 轴向: directions };
}

function description(data: DatasetOut) {
  check(typeof data?.name === "string" && typeof data.data_type === "string");
  return facts("数据集", {
    名称: data.name,
    编号: data.display_id,
    状态: data.archived_at ? "已归档" : "使用中",
    类型: labelOf(datasetTypes, data.data_type),
    文件数: count(data.file_count),
    总大小: bytes(data.total_size),
    总字节数: data.total_size,
    关联项目数: data.project_count,
    包含场景: data.has_scenes,
    时序数据: data.is_temporal,
    ...axisFields(data),
    说明: data.description,
    创建者: data.created_by,
    创建时间: data.created_at,
    更新时间: data.updated_at,
    生命周期修订号: data.lifecycle_revision,
    ...(data.archived_at ? { 归档时间: data.archived_at, 归档人: data.archived_by } : {}),
    "数据集 ID": uuid(data.id),
  });
}

function filters(selection: Selection) {
  const choices: Choice[] = [];
  function add(label: string, patch: Partial<Selection>) {
    choices.push({ label, link: catalog({ ...selection, ...patch }) });
  }
  for (const key of Object.keys(states) as Selection["state"][]) add(states[key], { state: key });
  add("全部类型", { data_type: undefined });
  for (const kind of ["image", "video", "point_cloud", "multimodal"]) {
    add(datasetTypes[kind], { data_type: kind });
  }
  add("不限场景", { has_scenes: undefined });
  add("有场景", { has_scenes: true });
  add("无场景", { has_scenes: false });
  if (selection.location_id) add("移除存储位置限制", { location_id: undefined });
  return choices;
}

export function datasets(locationId?: string) {
  return catalog({ state: "active", location_id: locationId && uuid(locationId) });
}

function catalog(selection: Selection): Route {
  return {
    title: "数据集",
    search: {
      label: "搜索数据集",
      value: selection.search ?? "",
      apply: (text) => catalog({ ...selection, search: text.trim() }),
    },
    async load(read, cursor, actor) {
      const { search, state, data_type, has_scenes, location_id } = selection;
      if (location_id) requireStorage(actor);
      const page = (await read(
        `/datasets${query({ ...selection, limit, cursor, include_total: cursor === null })}`,
      )) as DatasetListResponse;
      const pagination = pageInfo(page, cursor);
      const rows = page.items.map(
        (data): Row => ({
          id: uuid(data?.id),
          facts: description(data),
          values: {
            name: safe(data.name),
            kind: labelOf(datasetTypes, data.data_type),
            files: data.file_count,
            size: bytes(data.total_size),
            status: data.archived_at ? "已归档" : "使用中",
            projects: safe(data.project_count),
            display_id: safe(data.display_id),
            updated_at: safe(data.updated_at),
          },
          link: { kind: "dataset", datasetId: data.id },
        }),
      );
      const summary = [
        states[state],
        data_type && datasetTypes[data_type],
        has_scenes == null ? null : has_scenes ? "有场景" : "无场景",
        search && `搜索「${safe(search)}」`,
        location_id && `存储位置 ${location_id}`,
      ]
        .filter(Boolean)
        .join(" · ");
      return collection(
        [
          ["name", "数据集"],
          ["kind", "类型"],
          ["files", "文件数"],
          ["size", "总大小"],
          ["status", "状态"],
          ["projects", "关联项目"],
          ["display_id", "编号"],
          ["updated_at", "更新时间"],
        ],
        rows,
        {
          ...pagination,
          summary,
          choices: filters(selection),
          empty: "没有匹配的数据集，按 f 切换范围或 / 修改搜索",
        },
      );
    },
  };
}

export function dataset(datasetId: string): Route {
  return {
    title: "数据集详情",
    async load(read, _cursor, actor) {
      const data = await readDataset(read, datasetId);
      const info = description(data);
      const usage = (await read(`/datasets/${datasetId}/workbench`)) as DatasetWorkbench;
      check(
        usage?.dataset_id === datasetId &&
          Array.isArray(usage.projects) &&
          Array.isArray(usage.sources),
        "数据集摘要与请求不符",
      );
      const counts = usage.availability_counts;
      check(counts && typeof counts === "object" && !Array.isArray(counts));
      const observations = Object.entries(counts).map(([key, n]) => ({
        group: "上次观测",
        label: availability(key),
        value: String(count(n)),
      }));
      const manage = managesDataset(actor, data);
      const items = [
        section(
          "samples",
          "数据样本",
          `${data.file_count} 个文件 · ${bytes(data.total_size)}`,
          [...observations, { label: "核验范围", value: "上次观测，不代表原件实时可读" }],
          { kind: "samples", datasetId },
        ),
      ];
      if (manage && supportsSources(data)) {
        const enabled = usage.sources.filter((s) => s.enabled && !s.unregistered_at).length;
        items.push(
          section(
            "sources",
            "来源与同步",
            `${usage.sources.length} 个来源 · ${enabled} 个启用`,
            facts("持续挂载", {
              来源数: usage.sources.length,
              启用: enabled,
              状态: data.archived_at ? "已归档" : "使用中",
            }),
            sources(datasetId),
          ),
        );
      }
      if (manage && !data.archived_at)
        items.push(
          section(
            "quality",
            "质量检测",
            "检测记录、问题与复核",
            facts("范围", { 数据集: data.name, 操作: "仅读取已有结果" }),
            quality(datasetId),
          ),
        );
      items.push(
        section(
          "projects",
          "关联项目与标签统计",
          `${usage.projects.length} 个可见项目`,
          facts("统计范围", {
            项目: "仅当前账号可见的关联项目",
            任务: "仅此数据集内的可见任务",
            标注: "按已保存对象统计，不计未采纳预测",
          }),
          datasetProjects(datasetId),
        ),
        section(
          "versions",
          "关联训练版本",
          "按项目查看冻结快照与构建状态",
          facts("冻结版本", {
            范围: "有管理权限的项目",
            来源: "以冻结时的图片和标注为准，不随当前样本改变",
          }),
          versions(datasetId),
        ),
        section(
          "metadata",
          "基本信息",
          `${labelOf(datasetTypes, data.data_type)} · ${safe(data.display_id)}`,
          info,
        ),
      );
      const actions = datasetActions(data, actor);
      return {
        ...sections(
          items,
          `${safe(data.name)} · ${data.archived_at ? "已归档" : "使用中"} · ${manage ? "可管理" : "仅查看"}`,
        ),
        ...(actions.length ? { actions } : {}),
      };
    },
  };
}
