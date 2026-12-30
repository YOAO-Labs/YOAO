import type { DataTableCellClass, DataTableColumn } from "nsh/base";
import { describeQuery } from "../features/criteria.ts";
import { memberSortLabels } from "../features/reports.ts";
import type { Fact } from "../features/model.ts";
import type { Display } from "../features/operations.ts";
import { canAssign } from "../features/assignment.ts";
import { canExport } from "../features/exports.ts";
import { plain } from "../runtime/session.ts";

export const accent = "text-cyan-400";
export const muted = "text-muted-foreground";
export const warning = "text-amber-500";
export const danger = "text-red-400";
export const heading = "text-cyan-400 font-semibold";
export const selected = "bg-cyan-950 font-semibold";
const states = new Map([
  ["待标注", warning],
  ["已读", muted],
  ["未读", accent],
  ["审核中", accent],
  ["已就绪", "text-emerald-400"],
  ["已通过", "text-emerald-400"],
  ["已解决", "text-emerald-400"],
  ["待处理", warning],
  ["未解决", warning],
  ["搁置", muted],
  ["待重做", danger],
  ["上传中", accent],
  ["标注中", accent],
  ["进行中", accent],
  ["运行中", accent],
  ["跟踪中", accent],
  ["等待执行", warning],
  ["排队中", warning],
  ["可分派", accent],
  ["训练成功", "text-emerald-400"],
  ["训练失败", danger],
  ["执行器失联", danger],
  ["训练中", accent],
  ["评估中", accent],
  ["准备中", warning],
  ["取消中", warning],
  ["已采纳", "text-emerald-400"],
  ["已丢弃", muted],
  ["部分审核", warning],
  ["可准备", accent],
  ["受限", warning],
  ["空闲", "text-emerald-400"],
  ["忙碌", warning],
  ["未启用", muted],
  ["不兼容", danger],
  ["兼容", "text-emerald-400"],
  ["待审核", warning],
  ["已完成", "text-emerald-400"],
  ["成功", "text-emerald-400"],
  ["失败", danger],
  ["跳过", warning],
  ["等待中", warning],
  ["已取消", muted],
  ["已退回", danger],
  ["已归档", muted],
  ["使用中", "text-emerald-400"],
  ["已启用", "text-emerald-400"],
  ["正常", "text-emerald-400"],
  ["在线", "text-emerald-400"],
  ["离线", danger],
  ["异常", danger],
  ["已停用", muted],
  ["已核验（读取时复核）", "text-emerald-400"],
  ["文件缺失", danger],
  ["不可用", danger],
  ["已过期", warning],
  ["降级", warning],
  ["原图不可用", danger],
  ["仅预览可用", warning],
  ["待核验", warning],
  ["内容变化待确认", warning],
  ["待构建", warning],
  ["构建中", accent],
  ["构建失败", danger],
  ["等待检测", warning],
  ["已检测", "text-emerald-400"],
  ["未检测", muted],
  ["待复核", warning],
  ["已确认", "text-emerald-400"],
  ["已忽略", muted],
  ["执行中", accent],
  ["部分完成", warning],
  ["作业已完成", "text-emerald-400"],
  ["新提交", accent],
  ["处理中", accent],
  ["已修复", "text-emerald-400"],
  ["不修复", muted],
  ["重复", muted],
  ["已过期", warning],
  ["已撤销", muted],
  ["已禁用", muted],
  ["待检查", warning],
  ["健康", "text-emerald-400"],
  ["降级", warning],
]);
const alertColumns = new Set([
  "feedback",
  "calibration_issue_count",
  "unresolved_issue_count",
  "low_confidence_prediction_shape_count",
]);
const widths: Record<string, number> = {
  title: 30,
  kind: 10,
  summary: 30,
  action: 13,
  rule: 24,
  joined: 23,
  linked: 23,
  detail: 28,
  project: 22,
  reason: 32,
  display_id: 24,
  status: 10,
  file_name: 24,
  label: 24,
  value: 32,
  group: 18,
  attributes: 25,
  task_location: 25,
  class_name: 18,
  track_id: 20,
  track_kind: 13,
  tool_geometry: 24,
  source: 15,
  annotation_source_counts: 24,
  last_activity_at: 21,
  updated_at: 21,
  created_at: 21,
  size: 13,
  availability: 23,
  name: 22,
  quality: 22,
  range: 16,
  annotation_id: 26,
};

function cellsOf(char: string) {
  const c = char.codePointAt(0)!;
  if (c >= 0x300 && c <= 0x36f) return 0;
  return (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe10 && c <= 0xfe6f) ||
    (c >= 0xff01 && c <= 0xff60) ||
    c >= 0x1f300
    ? 2
    : 1;
}

export function cellWidth(text: string) {
  let width = 0;
  for (const char of text) width += cellsOf(char);
  return width;
}

export function wrap(text: string, width: number) {
  const lines: string[] = [];
  let line = "",
    used = 0;
  for (const char of plain(text)) {
    const n = cellsOf(char);
    if (used + n > width && line) {
      lines.push(line);
      line = "";
      used = 0;
    }
    line += char;
    used += n;
  }
  lines.push(line);
  return lines;
}

export function table(screen: Display | null, width: number, offset: number) {
  const columns: DataTableColumn[] = [];
  const cells: DataTableCellClass[] = [];
  const data: Record<string, string | number>[] = [];
  if (!screen) return { columns, cells, data, more: false };
  let remaining = width - 3;
  const marked =
    screen.kind === "tasks" && (canAssign(screen.access) || canExport(screen.access))
      ? screen.marked
      : null;
  if (marked) {
    columns.push({ key: "_mark", title: "选", width: 40 });
    remaining -= 5;
  }
  const id = screen.columns.find(([key]) => key === "display_id") ?? screen.columns[0];
  const status = screen.columns.find(([key]) => key === "status" || key === "state");
  const pinned = status && id !== status ? [id, status] : [id];
  const scrolling = screen.columns.filter((column) => column !== id && column !== status);
  const start = Math.min(offset, Math.max(0, scrolling.length - 1));
  let shown = 0;
  for (let i = 0; i < screen.columns.length - start; i++) {
    const [key, title] = i < pinned.length ? pinned[i] : scrolling[i - pinned.length + start];
    const n = Math.max(widths[key] ?? (i === 0 ? 18 : 10), cellWidth(title) + 3);
    const reserve =
      (i === 0 && pinned.length === 2 ? 10 : 0) + (i < pinned.length && scrolling.length ? 9 : 0);
    if (n > remaining && i > pinned.length) break;
    const size = Math.min(n, Math.max(0, remaining - reserve));
    if (size <= 0) break;
    remaining -= size;
    if (i >= pinned.length) shown++;
    const numeric = typeof screen.items[0]?.values[key] === "number";
    columns.push({
      key,
      title: plain(title),
      width: size * 8,
      align: numeric ? "end" : "start",
    });
  }
  const fill =
    columns.find((c) =>
      [
        "file_name",
        "value",
        "attributes",
        "task_location",
        "reason",
        "detail",
        "summary",
        "rule",
      ].includes(c.key),
    ) ?? columns[marked ? 1 : 0];
  if (fill) fill.width = Number(fill.width) + remaining * 8;
  for (const [row, item] of screen.items.entries()) {
    const values: Record<string, string | number> = {};
    for (const [column, { key }] of columns.entries()) {
      if (key === "_mark" && marked) {
        const checked = marked.has(item.id);
        values[key] = checked ? "[x]" : "[ ]";
        if (checked) cells.push({ row, column, class: heading });
        continue;
      }
      const raw = item.values[key] ?? "—";
      const value = typeof raw === "string" ? plain(raw) : raw;
      values[key] = value;
      const color =
        key === "status" ||
        key === "state" ||
        key === "availability" ||
        ((screen.kind === "job" || screen.kind === "desk") &&
          key === "value" &&
          item.values.label === "状态")
          ? states.get(String(value))
          : key === "severity" && (value === "严重" || value === "高")
            ? danger
            : alertColumns.has(key) && Number(value) > 0
              ? warning
              : undefined;
      if (color) cells.push({ row, column, class: color });
    }
    data.push(values);
  }
  return {
    columns,
    cells,
    data,
    more: start + shown < scrolling.length,
  };
}

export function contextLine(page: Display | null) {
  if (!page) return "项目";
  switch (page.kind) {
    case "desk":
      return plain(page.summary ? `${page.title} · ${page.summary}` : page.title);
    case "confirm":
    case "receipt":
      return plain(`${page.title} · ${page.summary}`);
    case "job":
      return plain(
        `${page.title} · ${page.detail.active && page.remaining ? `自动刷新剩余 ${page.remaining} 次` : "按 r 核对"}`,
      );
    case "jobList":
      return plain(`${page.title} · 手动刷新`);
    case "projects":
      return page.search ? `项目列表  ·  搜索：${plain(page.search)}` : "项目列表";
    case "tasks":
    case "entities":
      return plain(
        `${page.title}${page.kind === "tasks" && page.marked.size ? ` · 已选 ${page.marked.size}/200` : ""}  ·  ${describeQuery(page.schema, page.query)}`,
      );
    case "matches":
      return plain(
        `${page.title}  ·  ${page.task.values.display_id}  ·  ${page.task.values.file_name}`,
      );
    case "statistics":
      return plain(`${page.title}  ·  ${describeQuery(page.parent.schema, page.parent.query)}`);
    case "members": {
      const q = page.filters;
      const period =
        q.preset === "custom"
          ? `${q.from} – ${q.to}`
          : { today: "今天", "7d": "近7天", "30d": "近30天" }[q.preset];
      const status = { all: "全部账号", active: "启用", inactive: "停用" }[q.accountStatus];
      return plain(
        `${q.workType === "review" ? "审核" : "标注"}绩效 · ${period} ${q.timezone} · ${status}${q.includeHistorical ? "含历史" : ""} · ${memberSortLabels[q.sort]}${q.direction === "asc" ? "↑" : "↓"}${q.q ? ` · ${q.q}` : ""}`,
      );
    }
    default:
      return page.title;
  }
}

export function focusedFacts(page: Display) {
  const item = page.items[page.row];
  return page.kind === "matches"
    ? [...page.task.facts, ...(item?.facts ?? [])]
    : (item?.facts ?? []);
}

export function infoLines(page: Display | null, width: number) {
  if (!page) return [];
  const facts: Fact[] = focusedFacts(page);
  const labels = facts.map(({ group, label }) =>
    plain(group && group !== label ? `${group} · ${label}` : label),
  );
  const indent = Math.min(Math.floor(width / 3), 34, Math.max(0, ...labels.map(cellWidth))) + 2;
  const lines = [
    contextLine(page),
    ...(page.kind === "desk" && page.counts ? [page.counts] : []),
    ...(!page.items.length && page.empty ? [page.empty] : []),
    ...(page.kind === "job" && page.file ? [`终端主机：${page.file}`] : []),
    ...(page.kind === "confirm" &&
    (page.command.kind === "assignment" || page.command.kind === "mutation") &&
    page.command.blocked
      ? [page.command.blocked]
      : []),
  ].flatMap((line) => wrap(line, width));
  for (const [i, fact] of facts.entries()) {
    const label = labels[i];
    const labelWidth = cellWidth(label);
    const value = plain(fact.value);
    const room = width - labelWidth - cellWidth(value);
    const gap = Math.max(2, indent - labelWidth);
    if (room >= 2) lines.push(label + " ".repeat(room >= gap ? gap : 2) + value);
    else lines.push(...wrap(label, width), ...wrap(value, width));
  }
  return lines;
}
