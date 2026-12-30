import { canAssign } from "../features/assignment.ts";
import { canDrill, projectAreas } from "../features/browser.ts";
import { searchField } from "../features/controls.ts";
import { canExport } from "../features/exports.ts";
import type { Display } from "../features/operations.ts";
import { cellWidth, wrap } from "./table.ts";

export type Action = [key: string, label: string];
export type HelpLine = string | Action[];

const names: Record<string, string> = {
  enter: "Enter",
  escape: "Esc",
  space: "空格",
  tab: "Tab",
  f2: "F2",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  pageup: "PgUp",
  pagedown: "PgDn",
};
export function shortcut(key: string) {
  return names[key] ?? key;
}

export function pageActions(page: Display | null, manageAI: boolean): Action[] {
  if (!page) return [["r", "重试加载项目"]];
  const actions: Action[] = [];
  const entry = (label: string) => {
    if (page.items.length) actions.push(["enter", label]);
  };
  switch (page.kind) {
    case "confirm": {
      if (
        (page.command.kind === "assignment" || page.command.kind === "mutation") &&
        page.command.blocked
      )
        return [
          ["escape", "返回"],
          ["i", "查看原因"],
        ];
      const label = page.uncertain
        ? "原键重试"
        : page.command.kind === "assignment"
          ? "确认分派"
          : page.command.kind === "export"
            ? "提交导出"
            : page.command.actionLabel;
      return [
        ["escape", page.uncertain ? "返回" : "放弃"],
        ["i", "完整信息"],
        ["y", label],
      ];
    }
    case "receipt":
      return [["i", "完整回执"]];
    case "jobList":
      if (page.items[page.row]?.ref) entry("查看");
      break;
    case "job":
      if (manageAI && page.detail.target) actions.push(["enter", "执行尝试"]);
      if (page.detail.logs) actions.push(["g", "日志"]);
      if (page.detail.download) actions.push(["d", "下载到终端主机"]);
      break;
    case "desk":
      if (page.items[page.row]?.link) entry("打开");
      if (page.actions?.length || page.items[page.row]?.actions?.length)
        actions.push(["a", "操作"]);
      if (page.route.search)
        actions.push(["/", page.route.search.scope === "page" ? "页内查找" : "查询"]);
      if (page.choices?.length || page.items[page.row]?.choices?.length)
        actions.push(["f", "范围"]);
      break;
    case "projects":
      entry("打开");
      actions.push(["/", "查找"], ["w", "协作与管理"]);
      break;
    case "tasks":
    case "entities": {
      entry("详情");
      if (searchField(page)) actions.push(["/", "搜索"]);
      actions.push(["f", "筛选"]);
      if (page.schema.sort_fields.length) actions.push(["s", "排序"]);
      actions.push(["x", "选列"], ["v", "视图"]);
      if (page.kind === "tasks") {
        const assign = canAssign(page.access);
        const exportable = canExport(page.access);
        if ((assign || exportable) && page.items.length)
          actions.push(["space", page.marked.has(page.items[page.row].id) ? "取消勾选" : "勾选"]);
        if (page.marked.size) {
          if (assign) actions.push(["a", "分派"]);
          if (exportable) actions.push(["e", "导出"]);
          actions.push(["u", "清空勾选"]);
        }
      }
      break;
    }
    case "statistics":
      if (canDrill(page)) entry("按此类别筛选");
      break;
    case "members":
      entry("详情");
      actions.push(["/", "搜索"], ["f", "范围"], ["s", "排序"], ["p", "汇总"]);
      break;
    case "member":
      actions.push(["enter", "事件明细"], ["p", "对比上期"]);
      break;
    case "entity":
      if (page.parent.schema.entity_scope === "tracks") entry("轨迹成员");
      break;
  }
  actions.push(["r", "刷新"]);
  if (!page.items.length) actions.push(["i", "完整信息"]);
  return actions;
}

export function shortcuts(
  page: Display | null,
  width: number,
  actions: Action[],
  manageAI: boolean,
  controls: Action[],
): HelpLine[] {
  const lines: HelpLine[] = [];
  function group(title: string, items: Action[]) {
    if (!items.length) return;
    lines.push(title);
    let row: Action[] = [];
    let used = 0;
    for (const item of items) {
      const size = cellWidth(shortcut(item[0])) + cellWidth(item[1]) + 3;
      if (row.length && used + size > width) {
        lines.push(row);
        row = [];
        used = 0;
      }
      row.push(item);
      used += size;
    }
    lines.push(row);
  }
  if (page?.kind === "confirm") {
    return wrap("请先返回确认页核对内容。按 i 查看完整信息，Esc 返回或放弃。", width);
  }
  group("当前页面", actions);
  if (page?.kind === "desk" && page.route.search) {
    const search = page.route.search;
    lines.push(
      ...wrap(
        `/ ${search.label}${search.scope === "page" ? " · 各页单独匹配，→ 继续" : ""}`,
        width,
      ),
    );
  } else if (page?.kind === "job") {
    lines.push(...wrap("关闭详情不会取消后台作业", width));
  } else if (page && page.kind !== "jobList" && page.kind !== "receipt" && page.kind !== "desk") {
    if (searchField(page)) lines.push(...wrap("搜索框留空后提交可重置搜索。", width));
    if (actions.some(([key]) => key === "space"))
      lines.push(...wrap("点击勾选框可跨页选择，最多 200 个。更改筛选后需重新勾选。", width));
    group(
      "Data Manager",
      projectAreas(page).map(({ key, label }) => [key, label]),
    );
  }
  if (page) {
    const list: Action[] = [];
    if (page.row > 0) list.push(["up", "上一行"], ["pageup", "列表上移一屏"]);
    if (page.row + 1 < page.items.length)
      list.push(["down", "下一行"], ["pagedown", "列表下移一屏"]);
    if (page.items.length) list.push(["i", "完整字段与统计"]);
    list.push(...controls);
    if (page.history.length || page.hasMore) list.push(["0", "从首页重查"]);
    group("列表", list);
  }
  if (
    page?.visual &&
    ((page.visual.charts?.length ?? 0) > 0 || (page.visual.kpis?.length ?? 0) > 0)
  ) {
    const chartKeys: Action[] = [["t", "展开或收起图表"]];
    if ((page.visual.charts?.length ?? 0) > 1) chartKeys.push(["z", "切换下一个图表"]);
    group("可视化", chartKeys);
  }
  group("导航", [
    ["tab", "切换导航与列表"],
    ["f2", "展开或收起侧栏"],
  ]);
  lines.push(
    ...wrap("侧栏：↑↓ 选择，← → 收起或展开。", width),
    ...wrap("Enter 打开，Esc 返回列表。", width),
  );
  const common: Action[] = [
    ["j", "作业中心"],
    ["h", "平台治理"],
    ["b", "数据集"],
  ];
  if (page?.kind !== "projects") common.unshift(["w", "协作与管理"]);
  if (manageAI) common.push(["o", "存储管理"], ["m", "模型与学习"]);
  common.push(
    ["k", "全局搜索"],
    ["n", "通知中心（浏览不标已读）"],
    ["c", "连接管理"],
    ["l", "注销"],
    ["q", "退出"],
  );
  group("常用入口", common);
  return lines;
}
