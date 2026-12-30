import type {
  ProjectTaskViewCopyRequest,
  ProjectTaskViewCreate,
  ProjectTaskViewOut,
  ProjectTaskViewUpdate,
} from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import type { ActionMenu, Review, Sheet } from "./commands.ts";
import type { Options } from "./controls.ts";
import { describeQuery, effectiveFilter, restoreView } from "./criteria.ts";
import { isId, safe } from "./desk.ts";
import type { DataRow, Fact, Query, Schema, Scope } from "./model.ts";
import { projectAccess, type ProjectRow, type Request } from "./projects.ts";

const scopeLabels: Record<Scope, string> = {
  tasks: "任务",
  objects: "对象",
  tracks: "轨迹",
};

const MAX_NAME_LENGTH = 120;

export type SavedPrivateView = ProjectTaskViewOut & {
  id: string;
  project_id: string;
  entity_scope: Scope;
  name: string;
  visibility: "private" | "project";
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text);
}

export function validateViewName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("请输入视图名称（1–120 个字符）");
  if (name.length > MAX_NAME_LENGTH) throw new Error(`视图名称不能超过 ${MAX_NAME_LENGTH} 个字符`);
  if (/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(name))
    throw new Error("视图名称不能包含控制字符");
  return name;
}

function factSheet(title: string, summary: string, rows: Fact[]): Sheet {
  const items: DataRow[] = rows.map((fact, index) => ({
    id: `${fact.group ?? ""}:${fact.label}:${index}`,
    values: { group: fact.group ?? "", label: fact.label, value: fact.value },
    facts: [fact],
  }));
  return {
    title,
    summary,
    columns: [
      ["group", "分组"],
      ["label", "项目"],
      ["value", "内容"],
    ],
    items,
  };
}

function readViewList(response: unknown, projectId: string, scope: Scope): ProjectTaskViewOut[] {
  if (!record(response) || !Array.isArray(response.items))
    throw new Error("服务器返回的视图列表格式不正确。");
  return response.items.map((item) => {
    if (
      !record(item) ||
      item.project_id !== projectId ||
      item.entity_scope !== scope ||
      !text(item.name) ||
      (item.invalid_fields !== undefined && !strings(item.invalid_fields))
    ) {
      throw new Error("服务器返回的视图格式不正确或与当前项目、范围不符。");
    }
    return item as ProjectTaskViewOut;
  });
}

function readSavedView(
  response: unknown,
  projectId: string,
  scope: Scope,
  expectedOwnerId?: string,
  expectedVisibility?: "private" | "project",
): SavedPrivateView {
  if (
    !record(response) ||
    !isId(response.id) ||
    response.project_id !== projectId ||
    response.entity_scope !== scope ||
    !text(response.name) ||
    (response.visibility !== "private" && response.visibility !== "project")
  ) {
    throw new Error("服务器返回的视图回执格式不正确，请刷新视图列表核对。");
  }
  if (expectedVisibility && response.visibility !== expectedVisibility)
    throw new Error("服务器返回的视图可见性与本次请求不符，请刷新视图列表核对。");
  if (expectedOwnerId && response.owner_id !== expectedOwnerId)
    throw new Error("服务器返回的视图归属与当前账号不符，请刷新视图列表核对。");
  return response as SavedPrivateView;
}

function isOwnPrivateView(view: ProjectTaskViewOut, actorId: string): view is SavedPrivateView {
  return (
    view.builtin !== true &&
    isId(view.id) &&
    view.visibility === "private" &&
    view.owner_id === actorId
  );
}

function isCopyableView(view: ProjectTaskViewOut): view is SavedPrivateView {
  return view.builtin !== true && isId(view.id);
}

function viewQueryPayload(schema: Schema, query: Query) {
  const filter_json = effectiveFilter(schema, query);
  const columns_json = query.columns_json.filter(Boolean);
  if (!columns_json.length) throw new Error("请至少保留一列后再保存视图。");
  return {
    filter_json,
    sort_json: query.sort_json.map((item) => ({ field: item.field, direction: item.direction })),
    columns_json,
  };
}

function viewListPath(projectId: string, scope: Scope) {
  return `/projects/${encodeURIComponent(projectId)}/task-views?entity_scope=${scope}`;
}

function viewItemPath(projectId: string, viewId: string) {
  return `/projects/${encodeURIComponent(projectId)}/task-views/${encodeURIComponent(viewId)}`;
}

async function verifyExistingView(
  read: Request,
  projectId: string,
  scope: Scope,
  actor: Identity,
  snapshot: SavedPrivateView,
  requireOwnPrivate: boolean,
) {
  await projectAccess(read, projectId, actor);
  const latest = readSavedView(await read(viewItemPath(projectId, snapshot.id)), projectId, scope);
  if (requireOwnPrivate) {
    if (latest.visibility !== "private" || latest.owner_id !== actor.id) {
      throw new HttpFailure(403, "只有视图创建者可以修改或删除此私有视图");
    }
  }
  if (
    (snapshot.updated_at ?? null) !== (latest.updated_at ?? null) ||
    snapshot.name !== latest.name
  ) {
    throw new Error("视图在确认前已被修改（状态已过期），请重新打开视图菜单核对");
  }
}

export function createPrivateViewReview(
  project: ProjectRow,
  schema: Schema,
  query: Query,
  actor: Identity,
  rawName: string,
): Extract<Review, { kind: "mutation" }> {
  const name = validateViewName(rawName);
  const payload: ProjectTaskViewCreate = {
    name,
    visibility: "private",
    entity_scope: schema.entity_scope,
    ...viewQueryPayload(schema, query),
  };
  const scopeLabel = scopeLabels[schema.entity_scope];
  const summaryText = describeQuery(schema, { ...query, view: name });
  return {
    kind: "mutation",
    actionLabel: "确认保存",
    busyLabel: "正在保存私有视图",
    uncertainMessage:
      "私有视图保存结果待核对，未自动重发。请按 v 重新读取视图列表核实，勿直接重复提交",
    sheet: factSheet("确认保存私有视图", `${name} · ${scopeLabel} · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "新建私有视图" },
      {
        group: "本地参数摘要",
        label: "可见范围",
        value: "仅自己（private，不影响他人及共享视图）",
      },
      { group: "本地参数摘要", label: "执行身份", value: plain(actor.name) },
      { group: "视图参数", label: "项目", value: plain(project.title) },
      { group: "视图参数", label: "数据范围", value: scopeLabel },
      { group: "视图参数", label: "视图名称", value: name },
      { group: "视图参数", label: "查询条件", value: plain(summaryText) },
      { group: "视图参数", label: "列数", value: `${payload.columns_json?.length ?? 0} 列` },
      { group: "风险与撤销", label: "可否撤销", value: "可随时在视图菜单中更新、重命名或删除" },
    ]),
    verify: async (read, currentActor) => {
      await projectAccess(read, project.id, currentActor);
    },
    execute: async (send) => {
      const created = readSavedView(
        await send(`/projects/${encodeURIComponent(project.id)}/task-views`, payload, 201),
        project.id,
        schema.entity_scope,
        actor.id,
        "private",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "新建私有视图" },
        { group: "写入回执", label: "视图名称", value: plain(created.name) },
        { group: "写入回执", label: "视图 ID", value: created.id },
        { group: "写入回执", label: "可见范围", value: "仅自己" },
        { group: "写入回执", label: "数据范围", value: scopeLabel },
      ];
      return {
        receipt: factSheet("私有视图已保存", `${created.name} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const items = readViewList(
            await read(viewListPath(project.id, schema.entity_scope)),
            project.id,
            schema.entity_scope,
          );
          const found = items.find(
            (item) =>
              item.id === created.id && item.name === created.name && item.visibility === "private",
          );
          if (!found) {
            throw new Error("服务端回读未找到新建视图，请按 v 刷新视图列表核对");
          }
          return {
            receipt: factSheet("私有视图已保存并核验", `${created.name} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认存在于服务端视图列表" },
              {
                group: "回读核验",
                label: "命中数量",
                value: safe(found.result_count ?? found.task_count),
              },
            ]),
            refresh: { kind: "viewName", view: created.name },
          };
        },
      };
    },
  };
}

export function updatePrivateViewReview(
  project: ProjectRow,
  schema: Schema,
  query: Query,
  actor: Identity,
  view: SavedPrivateView,
): Extract<Review, { kind: "mutation" }> {
  if (!isOwnPrivateView(view, actor.id)) {
    throw new HttpFailure(403, "只有视图创建者可以修改此私有视图");
  }
  const patch: ProjectTaskViewUpdate = viewQueryPayload(schema, query);
  const scopeLabel = scopeLabels[schema.entity_scope];
  return {
    kind: "mutation",
    actionLabel: "确认更新",
    busyLabel: "正在更新私有视图",
    uncertainMessage:
      "私有视图更新结果待核对，未自动重发。请按 v 重新读取视图列表核实，勿直接重复提交",
    sheet: factSheet("确认更新私有视图", `${view.name} · 用当前查询覆盖 · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "用当前查询覆盖私有视图" },
      { group: "本地参数摘要", label: "目标视图", value: plain(view.name) },
      { group: "本地参数摘要", label: "视图 ID", value: view.id },
      { group: "本地参数摘要", label: "数据范围", value: scopeLabel },
      {
        group: "变更内容",
        label: "新查询条件",
        value: plain(describeQuery(schema, { ...query, view: view.name })),
      },
      { group: "变更内容", label: "新列数", value: `${patch.columns_json?.length ?? 0} 列` },
      { group: "并发保护", label: "上次更新", value: safe(view.updated_at) },
      { group: "风险与撤销", label: "可否撤销", value: "原视图筛选与列将被覆盖，可再次修改" },
    ]),
    verify: (read, currentActor) =>
      verifyExistingView(read, project.id, schema.entity_scope, currentActor, view, true),
    execute: async (send) => {
      const updated = readSavedView(
        await send(viewItemPath(project.id, view.id), patch, 200, undefined, "PATCH"),
        project.id,
        schema.entity_scope,
        actor.id,
        "private",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "更新私有视图查询" },
        { group: "写入回执", label: "视图名称", value: plain(updated.name) },
        { group: "写入回执", label: "视图 ID", value: updated.id },
        { group: "写入回执", label: "更新时间", value: safe(updated.updated_at) },
      ];
      return {
        receipt: factSheet("私有视图已更新", `${updated.name} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const items = readViewList(
            await read(viewListPath(project.id, schema.entity_scope)),
            project.id,
            schema.entity_scope,
          );
          const found = items.find(
            (item) =>
              item.id === updated.id &&
              item.visibility === "private" &&
              (updated.updated_at == null || item.updated_at === updated.updated_at),
          );
          if (!found) {
            throw new Error("服务端回读未匹配最新视图状态，请按 v 刷新核对");
          }
          return {
            receipt: factSheet("私有视图已更新并核验", `${updated.name} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端视图已更新" },
              {
                group: "回读核验",
                label: "命中数量",
                value: safe(found.result_count ?? found.task_count),
              },
            ]),
            refresh: { kind: "viewName", view: updated.name },
          };
        },
      };
    },
  };
}

export function renamePrivateViewReview(
  project: ProjectRow,
  schema: Schema,
  actor: Identity,
  view: SavedPrivateView,
  rawName: string,
): Extract<Review, { kind: "mutation" }> {
  if (!isOwnPrivateView(view, actor.id)) {
    throw new HttpFailure(403, "只有视图创建者可以重命名此私有视图");
  }
  const name = validateViewName(rawName);
  if (name === view.name) throw new Error("新名称与当前视图名称相同");
  const patch: ProjectTaskViewUpdate = { name };
  const scopeLabel = scopeLabels[schema.entity_scope];
  return {
    kind: "mutation",
    actionLabel: "确认重命名",
    busyLabel: "正在重命名私有视图",
    uncertainMessage: "重命名结果待核对，未自动重发。请按 v 重新读取视图列表核实，勿直接重复提交",
    sheet: factSheet("确认重命名私有视图", `${view.name} → ${name} · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "重命名私有视图" },
      { group: "本地参数摘要", label: "数据范围", value: scopeLabel },
      { group: "变更内容", label: "原名称", value: plain(view.name) },
      { group: "变更内容", label: "新名称", value: name },
      { group: "变更内容", label: "视图 ID", value: view.id },
      { group: "并发保护", label: "上次更新", value: safe(view.updated_at) },
      { group: "风险与撤销", label: "可否撤销", value: "可随时再次重命名" },
    ]),
    verify: (read, currentActor) =>
      verifyExistingView(read, project.id, schema.entity_scope, currentActor, view, true),
    execute: async (send) => {
      const updated = readSavedView(
        await send(viewItemPath(project.id, view.id), patch, 200, undefined, "PATCH"),
        project.id,
        schema.entity_scope,
        actor.id,
        "private",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "重命名私有视图" },
        { group: "写入回执", label: "原名称", value: plain(view.name) },
        { group: "写入回执", label: "新名称", value: plain(updated.name) },
        { group: "写入回执", label: "视图 ID", value: updated.id },
      ];
      return {
        receipt: factSheet("私有视图已重命名", `${updated.name} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const items = readViewList(
            await read(viewListPath(project.id, schema.entity_scope)),
            project.id,
            schema.entity_scope,
          );
          const found = items.find((item) => item.id === updated.id && item.name === updated.name);
          if (!found) {
            throw new Error("服务端回读未匹配新视图名称，请按 v 刷新核对");
          }
          return {
            receipt: factSheet("私有视图已重命名并核验", `${updated.name} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认服务端视图名称已变更" },
            ]),
            refresh: { kind: "viewName", view: updated.name, clearIfName: view.name },
          };
        },
      };
    },
  };
}

export function copyToPrivateViewReview(
  project: ProjectRow,
  schema: Schema,
  actor: Identity,
  source: SavedPrivateView,
  rawName: string,
): Extract<Review, { kind: "mutation" }> {
  if (!isCopyableView(source)) {
    throw new Error("内置视图不可直接复制，请切换后使用「保存当前查询为私有视图」");
  }
  const name = validateViewName(rawName);
  const payload: ProjectTaskViewCopyRequest = { name, visibility: "private" };
  const scopeLabel = scopeLabels[schema.entity_scope];
  return {
    kind: "mutation",
    actionLabel: "确认复制",
    busyLabel: "正在复制为私有视图",
    uncertainMessage: "复制视图结果待核对，未自动重发。请按 v 重新读取视图列表核实，勿直接重复提交",
    sheet: factSheet("确认复制为私有视图", `${source.name} → ${name} · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "复制已有视图为新私有视图" },
      { group: "本地参数摘要", label: "源视图", value: plain(source.name) },
      {
        group: "本地参数摘要",
        label: "源可见性",
        value: source.visibility === "project" ? "项目共享" : "仅自己",
      },
      { group: "本地参数摘要", label: "目标可见性", value: "仅自己（private，不改动源视图）" },
      { group: "本地参数摘要", label: "新视图名称", value: name },
      { group: "本地参数摘要", label: "数据范围", value: scopeLabel },
      { group: "风险与撤销", label: "可否撤销", value: "可随时删除新副本，不影响源视图" },
    ]),
    verify: (read, currentActor) =>
      verifyExistingView(read, project.id, schema.entity_scope, currentActor, source, false),
    execute: async (send) => {
      const copied = readSavedView(
        await send(`${viewItemPath(project.id, source.id)}/copy`, payload, 201),
        project.id,
        schema.entity_scope,
        actor.id,
        "private",
      );
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "复制为私有视图" },
        { group: "写入回执", label: "源视图", value: plain(source.name) },
        { group: "写入回执", label: "新视图名称", value: plain(copied.name) },
        { group: "写入回执", label: "新视图 ID", value: copied.id },
      ];
      return {
        receipt: factSheet("私有视图已复制", `${copied.name} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const items = readViewList(
            await read(viewListPath(project.id, schema.entity_scope)),
            project.id,
            schema.entity_scope,
          );
          const found = items.find(
            (item) =>
              item.id === copied.id && item.name === copied.name && item.visibility === "private",
          );
          if (!found) {
            throw new Error("服务端回读未找到复制的新视图，请按 v 刷新核对");
          }
          return {
            receipt: factSheet("私有视图已复制并核验", `${copied.name} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认副本存在于服务端视图列表" },
            ]),
          };
        },
      };
    },
  };
}

export function deletePrivateViewReview(
  project: ProjectRow,
  schema: Schema,
  actor: Identity,
  view: SavedPrivateView,
): Extract<Review, { kind: "mutation" }> {
  if (!isOwnPrivateView(view, actor.id)) {
    throw new HttpFailure(403, "只有视图创建者可以删除此私有视图");
  }
  const scopeLabel = scopeLabels[schema.entity_scope];
  return {
    kind: "mutation",
    actionLabel: "确认删除",
    busyLabel: "正在删除私有视图",
    uncertainMessage: "删除视图结果待核对，未自动重发。请按 v 重新读取视图列表核实，勿直接重复提交",
    sheet: factSheet("确认删除私有视图", `${view.name} · 不可撤销 · 本地参数摘要`, [
      { group: "本地参数摘要", label: "预览说明", value: "本地参数摘要（服务端无预览接口）" },
      { group: "本地参数摘要", label: "操作", value: "永久删除私有视图" },
      { group: "本地参数摘要", label: "目标视图", value: plain(view.name) },
      { group: "本地参数摘要", label: "视图 ID", value: view.id },
      { group: "本地参数摘要", label: "数据范围", value: scopeLabel },
      { group: "并发保护", label: "上次更新", value: safe(view.updated_at) },
      {
        group: "风险与撤销",
        label: "可否撤销",
        value: "不可撤销（删除后无法恢复，但不影响项目任务或标注数据）",
      },
    ]),
    verify: (read, currentActor) =>
      verifyExistingView(read, project.id, schema.entity_scope, currentActor, view, true),
    execute: async (send) => {
      await send(viewItemPath(project.id, view.id), undefined, 204, undefined, "DELETE");
      const baseFacts: Fact[] = [
        { group: "写入回执", label: "操作", value: "删除私有视图" },
        { group: "写入回执", label: "已删除视图", value: plain(view.name) },
        { group: "写入回执", label: "视图 ID", value: view.id },
      ];
      return {
        receipt: factSheet("私有视图已删除", `${view.name} · 等待回读`, baseFacts),
        readBack: async (read) => {
          const items = readViewList(
            await read(viewListPath(project.id, schema.entity_scope)),
            project.id,
            schema.entity_scope,
          );
          if (items.some((item) => item.id === view.id)) {
            throw new Error("服务端回读仍存在该视图，请按 v 刷新核对");
          }
          return {
            receipt: factSheet("私有视图已删除并核验", `${view.name} · 已回读确认`, [
              ...baseFacts,
              { group: "回读核验", label: "核验结果", value: "已确认该视图从服务端列表移除" },
            ]),
            refresh: { kind: "viewName", view: "自定义", clearIfName: view.name },
          };
        },
      };
    },
  };
}

function managePrivateViewMenu(
  project: ProjectRow,
  schema: Schema,
  query: Query,
  actor: Identity,
  view: SavedPrivateView,
): ActionMenu {
  const defaultCopy = `${view.name} 副本`.slice(0, MAX_NAME_LENGTH);
  return {
    title: `管理私有视图 · ${view.name}`,
    items: [
      {
        label: "用当前查询更新此视图",
        hint: "覆盖此视图的筛选、排序与列",
        select: () => updatePrivateViewReview(project, schema, query, actor, view),
      },
      {
        label: "重命名此视图",
        hint: `当前名称：${view.name}`,
        select: () => ({
          title: "重命名私有视图",
          initial: view.name,
          hint: "输入新视图名称（1–120 个字符），不能与本人已有私有视图重名",
          submit: (value: string) => renamePrivateViewReview(project, schema, actor, view, value),
        }),
      },
      {
        label: "复制为新私有视图",
        hint: "保留原视图不变",
        select: () => ({
          title: "复制为私有视图",
          initial: defaultCopy,
          hint: "输入新私有视图名称（1–120 个字符）",
          submit: (value: string) => copyToPrivateViewReview(project, schema, actor, view, value),
        }),
      },
      {
        label: "删除此私有视图",
        hint: "不可撤销 · 不影响任务与标注数据",
        select: () => deletePrivateViewReview(project, schema, actor, view),
      },
    ],
  };
}

export async function viewsOptions(
  read: Request,
  project: ProjectRow,
  schema: Schema,
  query: Query,
  actor: Identity,
): Promise<Options> {
  const views = readViewList(
    await read(viewListPath(project.id, schema.entity_scope)),
    project.id,
    schema.entity_scope,
  );
  const items: Options["items"] = views.map((item) => {
    const visibility = item.builtin
      ? "内置"
      : item.visibility === "project"
        ? "项目共享"
        : "仅自己";
    const count = item.result_count ?? item.task_count;
    const hint = item.invalid_fields?.length
      ? `失效字段：${item.invalid_fields.join("、")}`
      : typeof count === "number"
        ? `${visibility} · ${count} 条`
        : visibility;
    return {
      label: item.name,
      hint,
      select: () => restoreView(schema, item),
    };
  });

  const ownPrivate = views.filter((item): item is SavedPrivateView =>
    isOwnPrivateView(item, actor.id),
  );
  const sharedCopyable = views.filter(
    (item): item is SavedPrivateView => isCopyableView(item) && !isOwnPrivateView(item, actor.id),
  );

  items.push({
    label: "保存当前查询为私有视图",
    hint: "仅自己可见 · 保存当前筛选、排序与列",
    select: () => ({
      title: "保存私有视图",
      initial: "",
      hint: "输入视图名称（1–120 个字符），仅自己可见",
      submit: (value: string) => createPrivateViewReview(project, schema, query, actor, value),
    }),
  });

  if (ownPrivate.length) {
    items.push({
      label: "管理我的私有视图",
      hint: `共 ${ownPrivate.length} 个 · 更新 / 重命名 / 复制 / 删除`,
      select: () => ({
        title: "选择要管理的私有视图",
        items: ownPrivate.map((view) => ({
          label: view.name,
          hint:
            typeof (view.result_count ?? view.task_count) === "number"
              ? `仅自己 · ${view.result_count ?? view.task_count} 条`
              : "仅自己",
          select: () => managePrivateViewMenu(project, schema, query, actor, view),
        })),
      }),
    });
  }

  if (sharedCopyable.length) {
    items.push({
      label: "复制共享视图为私有视图",
      hint: `共 ${sharedCopyable.length} 个可复制 · 不改动原视图`,
      select: () => ({
        title: "选择要复制的视图",
        items: sharedCopyable.map((view) => ({
          label: view.name,
          hint: view.visibility === "project" ? "项目共享 → 复制为仅自己" : "复制为仅自己",
          select: () => ({
            title: "复制为私有视图",
            initial: `${view.name} 副本`.slice(0, MAX_NAME_LENGTH),
            hint: "输入新私有视图名称（1–120 个字符）",
            submit: (value: string) => copyToPrivateViewReview(project, schema, actor, view, value),
          }),
        })),
      }),
    });
  }

  return { title: "切换或管理视图", items };
}
