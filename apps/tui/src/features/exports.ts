import type { DataManagerTaskExportRequest, FormatDescriptorOut } from "@yoao/api-types";
import type { ActionMenu, Selection, Step } from "./commands.ts";
import {
  displayText,
  editOption,
  optionText,
  readOptions,
  record,
  type Option,
} from "./export-options.ts";
import type { Access, DataRow, Fact } from "./model.ts";
import type { Request } from "./projects.ts";

const MAX_FORMATS = 20;
const FRAME_LABELS = { keyframes: "关键帧", all_frames: "所有帧" };
const AXIS_LABELS = { iso: "ISO 坐标系", source: "源坐标系" };

type Format = {
  id: string;
  label: string;
  description: string;
  includesMedia: boolean;
  frameMode: boolean;
  options: Option[];
  selected: boolean;
};

type Draft = {
  path: string;
  ids: string[];
  formats: Format[];
  attributes: boolean;
  frames: NonNullable<DataManagerTaskExportRequest["video_frame_mode"]>;
  axis: DataManagerTaskExportRequest["axis_frame"];
};

export function canExport(access: Access): boolean {
  return access.capabilities.includes("export.annotations");
}

function invalidFormats(): never {
  throw new Error("服务器返回的导出格式列表无效，请刷新后重试。");
}

function readFormats(result: unknown, media: string): Format[] {
  if (!Array.isArray(result)) invalidFormats();
  const formats: Format[] = [];
  const seen = new Set<string>();
  for (const row of result) {
    if (!record(row)) invalidFormats();
    const {
      format_id: id,
      label,
      media_types,
      source_tier,
      description,
      export_capability: capability,
    } = row as Partial<FormatDescriptorOut>;
    if (
      typeof id !== "string" ||
      !/^[a-z][a-z0-9_-]{1,63}$/.test(id) ||
      seen.has(id) ||
      !Array.isArray(media_types)
    )
      invalidFormats();
    seen.add(id);
    if (capability == null || !media_types.some((type) => type === media)) continue;
    if (!record(capability) || typeof label !== "string" || !label.trim()) invalidFormats();
    const {
      delivery = "async_zip",
      ui_visible = true,
      supports_task_selection = true,
      host_panels = [],
      includes_media = false,
      options = {},
    } = capability;
    if (
      !Array.isArray(host_panels) ||
      typeof includes_media !== "boolean" ||
      typeof ui_visible !== "boolean" ||
      typeof supports_task_selection !== "boolean"
    )
      invalidFormats();
    if (
      !ui_visible ||
      !supports_task_selection ||
      delivery !== "async_zip" ||
      (media !== "image" && source_tier !== "builtin") ||
      host_panels.some((panel) => panel !== "video_frame_mode" || media !== "video")
    )
      continue;
    formats.push({
      id,
      label: displayText(label),
      description: displayText(description ?? ""),
      includesMedia: includes_media,
      frameMode: host_panels.includes("video_frame_mode"),
      options: readOptions(options),
      selected: formats.length === 0,
    });
  }
  if (!formats.length) throw new Error("此项目没有支持导出已选任务的格式。");
  return formats;
}

function jobId(receipt: unknown): string {
  if (
    !record(receipt) ||
    typeof receipt.job_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.job_id) ||
    typeof receipt.status !== "string" ||
    !["queued", "pending", "running", "completed", "failed", "cancelled"].includes(receipt.status)
  ) {
    throw new Error("服务器返回的导出回执无效，请在作业中心核对结果。");
  }
  return receipt.job_id;
}

function preview(draft: Draft, targets: Format[]): Extract<Step, { kind: "export" }> {
  if (!targets.length) throw new Error("请至少选择一种导出格式。");
  const { ids, attributes, frames, axis, path } = draft;
  const body: DataManagerTaskExportRequest = {
    task_ids: ids,
    targets: targets.map((format) => format.id),
  };
  if (!attributes) body.include_attributes = false;
  if (axis) body.axis_frame = axis;
  const items: DataRow[] = [];
  for (const format of targets) {
    const params: Fact[] = [{ label: "包含属性", value: attributes ? "是" : "否" }];
    if (axis) params.push({ label: "坐标系", value: AXIS_LABELS[axis] });
    if (format.frameMode) {
      body.video_frame_mode = frames;
      params.push({ label: "视频帧模式", value: FRAME_LABELS[frames] });
    }
    const options: [string, string | boolean | number][] = [];
    for (const option of format.options) {
      const { key, title, value, required } = option;
      if (required && (value === undefined || (typeof value === "string" && !value.trim()))) {
        throw new Error(`请填写「${format.label}」的${title}。`);
      }
      if (value === undefined) continue;
      options.push([key, value]);
      params.push({ label: title === key ? key : `${title} (${key})`, value: optionText(option) });
    }
    if (options.length) {
      body.format_options ??= {};
      body.format_options[format.id] = Object.fromEntries(options);
    }
    items.push({
      id: `format:${format.id}`,
      values: {
        kind: "格式",
        name: format.label,
        detail: params.map(({ label, value }) => `${label}：${value}`).join(" · "),
      },
      facts: [
        { label: "导出格式", value: format.label },
        { label: "格式 ID", value: format.id },
        { label: "包含媒体", value: format.includesMedia ? "是" : "否" },
        ...params,
        { label: "任务范围", value: `仅以下 ${ids.length} 个任务` },
      ],
    });
  }
  const names = targets.map((format) => format.label).join("、");
  for (const id of ids) {
    items.push({
      id,
      values: { kind: "任务", name: id, detail: names },
      facts: [
        { label: "任务 ID", value: id },
        { label: "导出格式", value: names },
      ],
    });
  }
  return {
    kind: "export",
    sheet: {
      title: "确认导出已选任务",
      columns: [
        ["kind", "类型"],
        ["name", "格式或任务 ID"],
        ["detail", "导出内容"],
      ],
      items,
      summary: `${ids.length} 个任务 · ${targets.length} 种格式 · ${attributes ? "包含属性" : "不含属性"}${targets.some((format) => format.includesMedia) ? " · 包含媒体" : ""}`,
    },
    submit: async (send, key) =>
      jobId(await send(`${path}/data-manager/tasks/export`, body, 202, key)),
  };
}

function menu(draft: Draft): ActionMenu {
  const { formats, attributes, frames, axis } = draft;
  const targets = formats.filter((format) => format.selected);
  const change = (patch: Partial<Draft>) => menu({ ...draft, ...patch });
  const items: ActionMenu["items"] = [
    {
      label: "预览导出",
      hint: `${draft.ids.length} 个任务 · 已选 ${targets.length} 种格式`,
      select: () => preview(draft, targets),
    },
    {
      label: `包含属性：${attributes ? "是" : "否"}`,
      select: () => change({ attributes: !attributes }),
    },
  ];
  if (targets.some((format) => format.frameMode)) {
    items.push({
      label: `视频帧模式：${FRAME_LABELS[frames]}`,
      hint: frames === "keyframes" ? "切换为所有帧，按相邻有效关键帧插值" : "切换为仅导出关键帧",
      select: () => change({ frames: frames === "keyframes" ? "all_frames" : "keyframes" }),
    });
  }
  if (axis)
    items.push({
      label: `坐标系：${AXIS_LABELS[axis]}`,
      select: () => change({ axis: axis === "iso" ? "source" : "iso" }),
    });
  for (const format of formats) {
    const update = (patch: Partial<Format>) =>
      change({ formats: formats.map((f) => (f === format ? { ...f, ...patch } : f)) });
    items.push({
      label: `[${format.selected ? "x" : " "}] ${format.label}`,
      hint: [format.id, format.includesMedia ? "包含媒体" : "", format.description]
        .filter(Boolean)
        .join(" · "),
      select: () => {
        if (!format.selected && targets.length === MAX_FORMATS)
          throw new Error(`最多选择 ${MAX_FORMATS} 种格式，请先取消一种。`);
        return update({ selected: !format.selected });
      },
    });
    if (!format.selected) continue;
    for (const option of format.options) {
      items.push({
        label: `  ${option.title}：${optionText(option)}`,
        hint: `${format.label} · ${option.description || option.key}`,
        select: () =>
          editOption(format.label, option, (next) =>
            update({ options: format.options.map((item) => (item === option ? next : item)) }),
          ),
      });
    }
  }
  return { title: "导出已选任务 · 格式可多选", items, replace: "root" };
}

export async function exportMenu(
  read: Request,
  { project, access, ids }: Selection,
): Promise<ActionMenu> {
  if (access.projectId !== project.id || !canExport(access))
    throw new Error("当前账号没有导出此项目标注的权限。");
  const path = `/projects/${encodeURIComponent(project.id)}`;
  const taskIds = ids.slice();
  const formats = readFormats(await read(`${path}/formats?direction=export`), project.dataType);
  return menu({
    path,
    ids: taskIds,
    formats,
    attributes: true,
    frames: "keyframes",
    axis: project.dataType === "lidar" ? "iso" : undefined,
  });
}
