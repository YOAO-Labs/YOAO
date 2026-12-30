import type {
  DataManagerMatchItem,
  DataManagerMatchesRequest,
  DataManagerTaskOut,
  ProjectOut,
  ProjectTaskQueryRequest,
} from "@yoao/api-types";
import { HttpFailure, plain, type Identity } from "../runtime/session.ts";
import { effectiveFilter, schemaFor } from "./criteria.ts";
import type { Access, DataRow, Fact, Query, Schema } from "./model.ts";

export type Request = (path: string, body?: unknown) => Promise<unknown>;

export type CursorPage<Item> = {
  items: Item[];
  total: number | null;
  hasMore: boolean;
  nextCursor: string | null;
};

type ApiProject = Required<ProjectOut>;
type ApiMatch = Required<DataManagerMatchItem>;

export type ProjectRow = {
  id: ApiProject["id"];
  title: ApiProject["name"];
  typeKey: ApiProject["type_key"];
  dataType: ApiProject["data_type"];
  status: ApiProject["status"];
  totalTasks: ApiProject["total_tasks"];
  completedTasks: ApiProject["completed_tasks"];
  reviewTasks: ApiProject["review_tasks"];
  inProgressTasks: ApiProject["in_progress_tasks"];
  aiCompletedTasks: ApiProject["ai_completed_tasks"];
};

export type MatchRow = {
  id: ApiMatch["id"];
  entityKind: ApiMatch["entity_kind"];
  shapeIndex: ApiMatch["shape_index"];
  trackId: ApiMatch["track_id"];
  className: ApiMatch["class_name"];
  toolUnitId: ApiMatch["tool_unit_id"];
  annotationType: ApiMatch["annotation_type"];
  source: ApiMatch["source"];
  attributes: ApiMatch["attributes"];
  frameIndex: ApiMatch["frame_index"];
};

const PAGE_SIZE = 20;
const PROJECT_LIST = "项目列表";
const TASK_LIST = "任务列表";
const MATCH_LIST = "任务匹配结果";

function invalidResponse(resource: string): never {
  throw new Error(`服务器返回的${resource}格式不正确。`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, resource: string): Record<string, unknown> {
  return isObject(value) ? value : invalidResponse(resource);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function text(value: unknown, resource: string): string {
  return isString(value) ? value : invalidResponse(resource);
}

function nonempty(value: unknown, resource: string): string {
  return isString(value) && value.length > 0 ? value : invalidResponse(resource);
}

function count(value: unknown, resource: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : invalidResponse(resource);
}

function listOf<T>(value: unknown, check: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(check);
}

function nullableText(value: unknown): string | null {
  return value == null ? null : text(value, MATCH_LIST);
}

function nullableCount(value: unknown, resource: string): number | null {
  return value == null ? null : count(value, resource);
}

function readPage<Item>(
  response: Record<string, unknown>,
  resource: string,
  readItem: (value: unknown) => Item,
): CursorPage<Item> {
  const { items, has_more: hasMore } = response;
  const nextCursor = response.next_cursor == null ? null : nonempty(response.next_cursor, resource);
  if (!Array.isArray(items) || typeof hasMore !== "boolean" || hasMore !== (nextCursor !== null)) {
    return invalidResponse(resource);
  }
  const total = nullableCount(response.total, resource);
  return { items: items.map(readItem), total, hasMore, nextCursor };
}

function readProject(value: unknown): ProjectRow {
  const row = object(value, PROJECT_LIST);
  return {
    id: nonempty(row.id, PROJECT_LIST),
    title: text(row.name, PROJECT_LIST),
    typeKey: nonempty(row.type_key, PROJECT_LIST),
    dataType: nonempty(row.data_type, PROJECT_LIST),
    status: nonempty(row.status, PROJECT_LIST),
    totalTasks: count(row.total_tasks, PROJECT_LIST),
    completedTasks: count(row.completed_tasks, PROJECT_LIST),
    reviewTasks: count(row.review_tasks, PROJECT_LIST),
    inProgressTasks: count(row.in_progress_tasks, PROJECT_LIST),
    aiCompletedTasks: count(row.ai_completed_tasks, PROJECT_LIST),
  };
}

const sourceNames: Record<string, string> = {
  manual: "人工",
  prediction_based: "AI",
  ai_tracker: "追踪",
  interpolated: "插值",
  imported: "外部导入",
  external_import: "外部导入",
};
const statuses: Record<string, string> = {
  pending: "待标注",
  in_progress: "标注中",
  review: "待审核",
  completed: "已完成",
  rejected: "已退回",
  uploading: "上传中",
};

export function taskStatus(value: string): string {
  return Object.hasOwn(statuses, value) ? statuses[value] : plain(value);
}

function taskValue(row: DataManagerTaskOut, key: string): string | number {
  const video = row.video_metadata;
  switch (key) {
    case "assignee":
      return (row.effective_assignee ?? row.assignee)?.name ?? "—";
    case "reviewer":
      return (row.effective_reviewer ?? row.reviewer)?.name ?? "—";
    case "status":
      return taskStatus(row.status);
    case "annotation_source_counts":
      return (
        Object.entries(row.annotation_source_counts ?? {})
          .filter(([, n]) => n > 0)
          .map(([source, n]) => `${sourceNames[source] ?? source} ${n}`)
          .join(" · ") || "—"
      );
    case "duration":
      return video?.duration_ms == null ? "—" : `${(video.duration_ms / 1000).toFixed(1)}s`;
    case "fps":
      return video?.fps == null ? "—" : video.fps.toFixed(2);
    case "frame_count":
      return video?.frame_count ?? "—";
    case "resolution":
      return row.image_width && row.image_height ? `${row.image_width} × ${row.image_height}` : "—";
    case "display_id":
    case "file_name":
    case "batch_id":
    case "scene_name":
    case "frame_index":
    case "last_activity_at":
    case "scene_total_frames":
      return row[key] ?? "—";
    case "annotation_count":
    case "pending_prediction_shape_count":
    case "low_confidence_prediction_shape_count":
    case "pending_tracker_job_count":
    case "unresolved_issue_count":
    case "unresolved_feedback_count":
    case "comment_count":
    case "track_count":
    case "keyframe_count":
    case "outside_range_count":
    case "camera_count":
    case "calibration_issue_count":
    case "prediction_count":
      return count(row[key], TASK_LIST);
    default:
      throw new Error(`当前终端不支持任务列：${key}`);
  }
}

function readTask(value: unknown, projectId: string, columns: Schema["columns"]): DataRow {
  const data = object(value, TASK_LIST);
  if (data.project_id !== projectId) return invalidResponse(TASK_LIST);
  const id = nonempty(data.id, TASK_LIST);
  const displayId = nonempty(data.display_id, TASK_LIST);
  const filename = text(data.file_name, TASK_LIST);
  nonempty(data.status, TASK_LIST);
  const row = data as DataManagerTaskOut;
  const values: DataRow["values"] = {
    display_id: displayId,
    file_name: filename,
    status: taskValue(row, "status"),
  };
  const facts: Fact[] = [
    { label: "任务编号", value: displayId },
    { label: "文件名", value: filename },
    { label: "任务 ID", value: id },
    { label: "状态", value: String(values.status) },
    { label: "预测", value: String(taskValue(row, "prediction_count")) },
  ];
  for (const col of columns) {
    if (Object.hasOwn(values, col.key)) continue;
    const cell = taskValue(row, col.key);
    values[col.key] = cell;
    facts.push({ group: col.group, label: col.label, value: String(cell) });
  }
  return { id, values, facts };
}

function readMatch(value: unknown): MatchRow {
  const row = object(value, MATCH_LIST);
  const { entity_kind: entityKind, attributes = {} } = row;
  if (
    entityKind !== "annotation" &&
    entityKind !== "prediction_shape" &&
    entityKind !== "tracker_job"
  ) {
    return invalidResponse(MATCH_LIST);
  }
  return {
    id: nonempty(row.id, MATCH_LIST),
    entityKind,
    shapeIndex: nullableCount(row.shape_index, MATCH_LIST),
    trackId: nullableText(row.track_id),
    className: nullableText(row.class_name),
    toolUnitId: nullableText(row.tool_unit_id),
    annotationType: nullableText(row.annotation_type),
    source: nullableText(row.source),
    attributes: object(attributes, MATCH_LIST),
    frameIndex: nullableCount(row.frame_index, MATCH_LIST),
  };
}

function projectPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}

export async function projects(
  request: Request,
  cursor: string | null,
  search: string,
): Promise<CursorPage<ProjectRow>> {
  let path = `/projects/query?limit=${PAGE_SIZE}&include_total=${cursor === null}`;
  if (cursor !== null) path += `&cursor=${encodeURIComponent(cursor)}`;
  const value = search.trim();
  if (value) path += `&search=${encodeURIComponent(value)}`;
  return readPage(object(await request(path), PROJECT_LIST), PROJECT_LIST, readProject);
}

export class ProjectAccessLost extends HttpFailure {
  readonly projectId: string;

  constructor(projectId: string, status: number, message: string) {
    super(status, message);
    this.projectId = projectId;
  }
}

export async function projectAccess(
  request: Request,
  projectId: string,
  actor: Pick<Identity, "id" | "edition">,
) {
  const resource = "项目权限";
  let permissions;
  try {
    permissions = object(await request(`${projectPath(projectId)}/access`), resource);
  } catch (error) {
    if (error instanceof HttpFailure && (error.status === 403 || error.status === 404))
      throw new ProjectAccessLost(projectId, error.status, error.message);
    throw error;
  }
  const { project_id, capabilities } = permissions;
  if (
    project_id !== projectId ||
    permissions.user_id !== actor.id ||
    !listOf(capabilities, isString)
  )
    return invalidResponse(resource);
  if (!capabilities.includes("project.read"))
    throw new ProjectAccessLost(projectId, 403, "当前账号没有查看此项目的权限。");
  return {
    projectId,
    capabilities,
    isManager: permissions.is_manager === true,
    isPersonal: actor.edition === "personal",
  } satisfies Access;
}

export async function openProject(
  request: Request,
  projectId: string,
  actor: Pick<Identity, "id" | "edition">,
) {
  const access = await projectAccess(request, projectId, actor);
  return { access, schema: await schemaFor(request, projectId, "tasks") };
}

export async function tasks(
  request: Request,
  projectId: string,
  schema: Schema,
  cursor: string | null,
  query: Query,
): Promise<CursorPage<DataRow>> {
  const body: ProjectTaskQueryRequest = {
    filter_json: effectiveFilter(schema, query),
    columns_json: query.columns_json,
    sort_json: query.sort_json,
    limit: 50,
    cursor,
    include_total: cursor === null,
  };
  const columns = schema.columns.filter((col) => query.columns_json.includes(col.key));
  const response = object(await request(`${projectPath(projectId)}/tasks/query`, body), TASK_LIST);
  return readPage(response, TASK_LIST, (item) => readTask(item, projectId, columns));
}

export async function matches(
  request: Request,
  projectId: string,
  taskId: string,
  schema: Schema,
  cursor: string | null,
  query: Query,
): Promise<CursorPage<MatchRow> & { taskId: string }> {
  const path = `${projectPath(projectId)}/tasks/${encodeURIComponent(taskId)}/data-manager/matches`;
  const body: DataManagerMatchesRequest = {
    filter_json: effectiveFilter(schema, query),
    limit: PAGE_SIZE,
    cursor,
    include_total: cursor === null,
  };
  const response = object(await request(path, body), MATCH_LIST);
  if (response.task_id !== taskId) return invalidResponse(MATCH_LIST);
  return { ...readPage(response, MATCH_LIST, readMatch), taskId };
}
