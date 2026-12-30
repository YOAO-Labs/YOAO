import type { Identity } from "../runtime/session.ts";
import { dataOf, projectAreas, type Area, type Screen } from "./browser.ts";
import { workspace } from "./collaboration.ts";
import type { Options } from "./controls.ts";
import type { Route } from "./desk.ts";
import { governanceEntries } from "./governance.ts";
import { market } from "./market.ts";
import type { Layer } from "./operations.ts";
import { predictionProjects } from "./prediction-history.ts";
import { trainingQueue } from "./training-hub.ts";

type Node = { id: string; label: string; children?: Node[] };
type Action =
  | { kind: "projects" | "jobs" | "servers" }
  | { kind: "area"; area: Area }
  | { kind: "desk"; select: Options["items"][number]["select"] };

function location(layer?: Layer) {
  for (let page = layer; page; page = page.parent) {
    if (page.kind === "job" || page.kind === "jobList") return "jobs";
    if (page.kind === "desk" && page.navId) return page.navId;
  }
}

export function navigation(actor: Identity, screen: Screen | null, layer?: Layer) {
  const actions = new Map<string, Action>();
  const roots: Node[] = [];
  const desk = layer?.kind === "desk" ? layer : undefined;
  const data = dataOf(screen);
  const context = data && (!layer || desk?.access?.projectId === data.project.id) ? screen : null;
  const areas = projectAreas(context);
  const active = areas.find((item) => item.active);
  const current = layer ? location(layer) : active ? `area:${active.area}` : "projects";
  const menu = workspace(actor, context, desk);
  const links = new Map(menu.items.map((item) => [item.id, item]));
  const ancestors: string[] = [];
  function group(id: string, label: string, parent = roots) {
    const children: Node[] = [];
    parent.push({ id, label, children });
    return children;
  }
  function add(parent: Node[], id: string, label: string, action: Action) {
    parent.push({ id, label });
    actions.set(id, action);
  }
  function entries(parent: Node[], ...ids: string[]) {
    for (const id of ids) {
      const item = links.get(id);
      if (item) add(parent, id, item.label, { kind: "desk", select: item.select });
    }
  }
  function route(parent: Node[], id: string, label: string, open: () => Route) {
    add(parent, id, label, { kind: "desk", select: () => ({ destination: open(), navId: id }) });
  }
  if (areas.length) {
    const manager = group("manager", "Data Manager");
    for (const { area, key, label } of areas)
      add(manager, `area:${area}`, `${key} ${label}`, { kind: "area", area });
  }
  if (links.has("project")) {
    entries(
      group("context", "项目协作"),
      "project",
      "batches",
      "projectAI",
      "learning",
      "feedback",
      "task",
      "discussion",
    );
  }
  const work = group("work", "工作区");
  entries(work, "overview");
  add(work, "projects", actor.role === "super_admin" ? "项目管理" : "项目总览", {
    kind: "projects",
  });
  entries(work, "annotate", "review");
  const ai = group("ai", "智能与模型");
  if (links.has("models")) {
    entries(ai, "models");
    route(ai, "prediction", "AI 预标注", predictionProjects);
    route(ai, "market", "模型市场", market);
    route(ai, "training", "训练队列", trainingQueue);
  }
  entries(group("assets", "数据与资产"), "datasets", "storage", "templates");
  const analysis = group("analysis", "绩效与分析");
  entries(analysis, "mine");
  const plugins = group("extensions", "插件市场");
  const system = group("system", "系统与设置");
  const folders = new Map<string, Node[]>();
  for (const [id, , kind, label, , open] of governanceEntries(actor)) {
    if (id === "nodes") route(ai, id, label, open);
    else if (id === "people" || id === "analytics") route(analysis, id, label, open);
    else if (kind === "插件") route(plugins, id, label, open);
    else {
      if (!folders.has(kind)) folders.set(kind, group(`system:${kind}`, kind, system));
      route(folders.get(kind)!, id, label, open);
    }
  }
  entries(system, "governance");
  add(system, "servers", "连接管理", { kind: "servers" });
  entries(roots, "notifications", "search");
  add(roots, "jobs", "作业中心", { kind: "jobs" });
  function reveal(node: Node): boolean {
    if (node.id === current) return true;
    if (!node.children?.some(reveal)) return false;
    ancestors.push(node.id);
    return true;
  }
  const items = roots.filter((node) => node.children?.length !== 0);
  items.some(reveal);
  return { items, actions, current, ancestors };
}
