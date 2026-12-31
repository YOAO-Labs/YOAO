import type { Identity } from "../runtime/session.ts";
import type { Layer } from "./operations.ts";
import {
  dataOf,
  first,
  page,
  position,
  type Direction,
  type Page,
  type Screen,
} from "./browser.ts";
import { dataset, datasets } from "./catalog.ts";
import { canStorage } from "./data-chain.ts";
import { canManageAI } from "./ai-access.ts";
import { audit } from "./audit.ts";
import { governance } from "./governance.ts";
import { permits } from "./governance-access.ts";
import { modelsAndLearning, learning } from "./learning.ts";
import { round } from "./active-learning.ts";
import { evaluation } from "./evaluations.ts";
import { experiment } from "./experiments.ts";
import { frozenData } from "./frozen-data.ts";
import { instance, pool } from "./market.ts";
import { pipeline, projectAI } from "./pipelines.ts";
import { failures, predictionJobs } from "./prediction-history.ts";
import { recipe, study } from "./recipes.ts";
import { lineage, trainedModel } from "./trained.ts";
import { location } from "./locations.ts";
import { sample, samples } from "./samples.ts";
import { source } from "./sources.ts";
import { storage } from "./storage.ts";
import type { InputStep, Options } from "./controls.ts";
import {
  check,
  uuid,
  type Choice,
  type Content,
  type DeskAction,
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import { canDiscuss, discussion, feedback, thread } from "./discussion.ts";
import { notifications } from "./inbox.ts";
import { globalSearch, taskInfo } from "./lookup.ts";
import type { Access } from "./model.ts";
import type { PageVisual } from "./visual.ts";
import { overview, performance } from "./overview.ts";
import { projectInfo, templates } from "./project-info.ts";
import { projectAccess, ProjectAccessLost, type Request } from "./projects.ts";
import { batchInfo, batches, queue } from "./queues.ts";

export type Desk = Page<Row> & {
  kind: "desk";
  route: Route;
  access?: Access;
  parent?: Layer;
  summary?: string;
  counts?: string;
  expiration?: Content["expiration"];
  choices?: Choice[];
  actions?: DeskAction[];
  visual?: PageVisual;
  resource?: string;
  navId?: string;
};
export type DeskChoice = { destination: Link; replace?: boolean; navId?: string };

export function searchInput(actor: Identity, desk?: Desk): InputStep {
  const search = desk?.route.search;
  return {
    title: search?.label ?? "全局搜索",
    initial: search?.value ?? "",
    hint:
      !search || search.scope === "global"
        ? `输入 1–64 个字符，搜索项目、任务、数据集${actor.edition === "personal" ? "" : "和成员"}，每类最多 5 条`
        : search.scope === "page"
          ? "每页单独匹配，按 → 继续查找；留空重置"
          : "按当前范围查询，留空重置",
    submit: (text: string) => ({
      destination: search ? search.apply(text) : globalSearch(text),
      navId: search ? desk?.navId : "search",
      replace: !!search,
    }),
  };
}

type WorkspaceItem = Options["items"][number] & { id: string; shortcut?: string };

export function workspace(actor: Identity, screen: Screen | null, desk?: Desk) {
  const items: WorkspaceItem[] = [];
  function add(id: string, label: string, destination: Link, hint?: string, shortcut?: string) {
    items.push({ id, label, hint, shortcut, select: () => ({ destination, navId: id }) });
  }
  const canWork = ["super_admin", "project_admin", "employee"].includes(actor.role);
  const team = actor.edition === "team";
  const data = desk ? null : dataOf(screen);
  const access = desk ? desk.access : data?.access;
  const selected = !desk && screen?.kind === "projects" ? screen.items[screen.row] : undefined;
  const projectId = access?.projectId ?? selected?.id;
  const task =
    !desk && screen?.kind === "tasks"
      ? screen.items[screen.row]
      : !desk && screen?.kind === "matches"
        ? screen.task
        : undefined;
  if (projectId) {
    const manage = access?.capabilities.includes("project.manage");
    add(
      "project",
      manage ? "项目资料与配置" : "项目资料",
      { kind: "project", projectId },
      data?.project.title ?? selected?.title ?? projectId,
    );
    if (manage) add("batches", "项目批次", { kind: "batches", projectId });
    if (manage && access?.isManager && canManageAI(actor)) {
      add("projectAI", "项目预标注", { kind: "preannotation", projectId });
      add("learning", "项目在线学习", { kind: "learning", projectId });
    }
    if (canDiscuss(actor)) add("feedback", "项目讨论", feedback(projectId));
    if (task && access?.capabilities.includes("task.read")) {
      add(
        "task",
        "当前任务资料",
        { kind: "task", taskId: task.id, projectId },
        String(task.values.file_name),
      );
      if (canDiscuss(actor))
        add("discussion", "当前任务讨论", { kind: "discussion", taskId: task.id, projectId });
    }
  }
  add("overview", "平台概览", overview());
  if (canWork) {
    add("annotate", "我的标注", queue("annotate"));
    if (team) {
      add("review", "我的审核", queue("review"));
      add("mine", "我的绩效", performance());
    }
  }
  add(
    "notifications",
    "通知中心",
    notifications(),
    "n 直接打开 · 浏览不标已读，按 a 可标已读或清理",
    "n",
  );
  items.push({
    id: "search",
    shortcut: "k",
    label: "全局搜索",
    hint: "k 直接搜索",
    select: () => searchInput(actor),
  });
  add("datasets", "数据集", datasets(), "b 直接打开 · 样本、来源、质量与训练版本", "b");
  if (canManageAI(actor))
    add("models", "模型与学习", modelsAndLearning(), "m 直接打开 · 预标注、模型市场与训练", "m");
  if (canStorage(actor)) {
    add("storage", "存储管理", storage(), "o 直接打开 · 位置、连接与处理状态", "o");
    add("templates", "项目模板", templates());
  }
  if (permits(actor, "all"))
    add("governance", "平台治理", governance(), "h 直接打开 · 插件、反馈与设置等", "h");
  return { title: "协作与管理", items };
}

export function filters(choices: Choice[]): Options {
  return {
    title: "切换范围",
    items: choices.map(({ link, label, hint, drill }) => ({
      label,
      hint,
      select: () => ({ destination: link, replace: !drill }),
    })),
  };
}

export function deskActions(title: string, actions: DeskAction[]): Options {
  return {
    title,
    items: actions.map(({ label, hint, select }) => ({ label, hint, select })),
  };
}

type Destination = Exclude<Link, { kind: "job" | "receipt" }>;
function resolve(link: Destination): { route: Route; resource?: string } {
  if ("load" in link) return { route: link };
  const project =
    "projectId" in link && link.projectId !== undefined ? uuid(link.projectId) : undefined;
  switch (link.kind) {
    case "actorAudit":
      return { route: audit({ actor_id: uuid(link.id) }), resource: `actorAudit:${link.id}` };
    case "preannotation":
      return { route: projectAI(link.projectId), resource: `preannotation:${project}` };
    case "learning":
      return { route: learning(link.projectId), resource: `learning:${project}` };
    case "pipeline":
      return {
        route: pipeline(uuid(link.id), project),
        resource: `pipeline:${project}:${link.id}`,
      };
    case "pool":
    case "instance":
      return {
        route: (link.kind === "pool" ? pool : instance)(uuid(link.id)),
        resource: `${link.kind}:${link.id}`,
      };
    case "predictionJobs":
    case "videoJobs":
      return {
        route: predictionJobs(link.kind === "videoJobs" ? "video" : "prediction", project),
        resource: `${link.kind}:${project}`,
      };
    case "failures":
      return {
        route: failures(project, link.batchId),
        resource: `failures:${project}:${link.batchId ?? ""}`,
      };
    case "lineage":
      return {
        route: lineage(link.projectId, link.nodeKind, uuid(link.id)),
        resource: `lineage:${project}:${link.nodeKind}:${link.id}`,
      };
    case "run":
    case "version":
    case "trained":
    case "evaluation":
    case "round":
    case "recipe":
    case "study": {
      const open = {
        run: experiment,
        version: frozenData,
        trained: trainedModel,
        evaluation,
        round,
        recipe,
        study,
      }[link.kind];
      return {
        route: open(link.projectId, uuid(link.id)),
        resource: `${link.kind}:${project}:${link.id}`,
      };
    }
    case "datasets":
      return { route: datasets(uuid(link.locationId)), resource: `datasets:${link.locationId}` };
    case "dataset":
      return { route: dataset(uuid(link.datasetId)), resource: `dataset:${link.datasetId}` };
    case "samples":
      return {
        route: samples(
          uuid(link.datasetId),
          link.sourceId === undefined ? undefined : uuid(link.sourceId),
        ),
        resource: `samples:${link.datasetId}:${link.sourceId ?? ""}`,
      };
    case "sample":
      return {
        route: sample(uuid(link.datasetId), uuid(link.itemId)),
        resource: `sample:${link.datasetId}:${link.itemId}`,
      };
    case "source":
      return {
        route: source(uuid(link.datasetId), uuid(link.sourceId)),
        resource: `source:${link.datasetId}:${link.sourceId}`,
      };
    case "location":
      return { route: location(uuid(link.locationId)), resource: `location:${link.locationId}` };
    case "project":
      return { route: projectInfo(link.projectId), resource: `project:${project}` };
    case "batches":
      return { route: batches(link.projectId), resource: `batches:${project}` };
    case "batch":
      return {
        route: batchInfo(link.projectId, uuid(link.batchId)),
        resource: `batch:${link.batchId}`,
      };
    case "task":
      return { route: taskInfo(uuid(link.taskId), project), resource: `task:${link.taskId}` };
    case "discussion":
      return {
        route: discussion(uuid(link.taskId), project),
        resource: `discussion:${link.taskId}`,
      };
    case "thread":
      return { route: thread(uuid(link.rootId), project), resource: `thread:${link.rootId}` };
  }
}

export async function readDesk(
  read: Request,
  actor: Identity,
  link: Destination,
  parent?: Layer,
  repeat?: { previous: Desk; direction: Direction },
): Promise<Desk> {
  const { route, resource } = repeat ? repeat.previous : resolve(link);
  const previous = repeat?.previous;
  const pos = repeat ? position(repeat.previous, repeat.direction) : first();
  const access =
    route.projectId === undefined
      ? undefined
      : await projectAccess(read, uuid(route.projectId), actor);
  const prior = previous?.access ?? (parent?.kind === "desk" ? parent.access : undefined);
  if (
    access &&
    prior?.projectId === access.projectId &&
    ((prior.isManager && !access.isManager) ||
      prior.capabilities.some((c) => !access.capabilities.includes(c)))
  ) {
    throw new ProjectAccessLost(access.projectId, 403, "项目权限已变化，请重新打开项目");
  }
  const result = await route.load(read, pos.cursor, actor, access);
  const { nextCursor, total } = result;
  check(
    nextCursor === null ||
      (typeof nextCursor === "string" &&
        nextCursor &&
        nextCursor !== pos.cursor &&
        !pos.history.includes(nextCursor)),
    "分页游标无效，按 0 从首页重新查询",
  );
  check(total === null || (Number.isSafeInteger(total) && total >= 0));
  if (resource && !repeat) {
    for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor.kind === "desk" && ancestor.resource === resource) {
        parent = ancestor.parent;
        break;
      }
    }
  }
  return deskPage({ route, resource, parent, access }, result, pos, previous);
}

function deskPage(
  { route, resource, parent, access }: Pick<Desk, "route" | "resource" | "parent" | "access">,
  result: Content,
  pos: ReturnType<typeof position>,
  previous?: Desk,
): Desk {
  const { items, nextCursor, total } = result;
  return {
    kind: "desk",
    navId: previous?.navId,
    route,
    resource,
    parent,
    access,
    summary: result.summary,
    counts: result.counts,
    choices: result.choices,
    actions: result.actions,
    visual: result.visual,
    expiration: result.expiration,
    ...page(
      { items, nextCursor, total, hasMore: nextCursor !== null },
      pos,
      route.title,
      result.columns,
      result.empty ?? "当前范围暂无记录",
      previous,
    ),
  };
}

export function expireDesk(desk: Desk, now: number) {
  const due = desk.expiration;
  if (!due || now < due.at) return desk;
  return deskPage(desk, due.update(now), position(desk, "refresh"), desk);
}
