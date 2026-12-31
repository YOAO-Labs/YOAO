import type {
  AnnotationCommentCountsOut,
  AnnotationCommentOut,
  AnnotationFeedbackListPage,
  AnnotationFeedbackOut,
  AnnotationFeedbackThreadPage,
  FeedbackAnchorPosition,
  TaskDiscussionItem,
  TaskDiscussionPage,
  TaskOut,
} from "@yoao/api-types";
import type { Identity } from "../runtime/session.ts";
import {
  check,
  collection,
  limit,
  query,
  safe,
  uuid,
  type Choice,
  type Content,
  type Route,
  type Row,
} from "./desk.ts";
import type { Access, Column, Fact } from "./model.ts";
import { projectAccess, type Request } from "./projects.ts";

type Feedback = AnnotationFeedbackOut;
type Status = Feedback["status"];
type Kind = Feedback["kind"];
type Post = AnnotationCommentOut | Feedback;
const statuses = { open: "未解决", resolved: "已解决", wont_fix: "搁置" };
const kinds = { issue: "问题", comment: "评论", reject: "退回", bug: "缺陷" };
const severity = { info: "提示", warn: "警告", blocker: "阻断" };
const anchors = {
  project: "项目",
  task: "任务",
  annotation: "标注",
  pixel: "像素",
  point_cloud: "点云",
};
const columns: Column[] = [
  ["title", "主题 / 正文"],
  ["source", "类型"],
  ["status", "状态"],
  ["name", "作者"],
  ["task_location", "定位"],
  ["updated_at", "发布时间"],
];

export function canDiscuss(actor: Identity) {
  return ["super_admin", "project_admin", "employee"].includes(actor.role);
}

function authorize(actor: Identity, projectId?: string, access?: Access) {
  check(canDiscuss(actor), "当前角色无权查看讨论和反馈");
  if (projectId !== undefined) {
    check(
      access?.projectId === uuid(projectId) && access.capabilities.includes("project.read"),
      "无权查看此项目的讨论和反馈",
    );
  }
}

function count(value: unknown) {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function pagination(
  page: { items: unknown[]; next_cursor?: string | null; total?: number | null },
  cursor: string | null,
) {
  check(Array.isArray(page?.items));
  const nextCursor = page.next_cursor ?? null;
  check(
    nextCursor === null ||
      (typeof nextCursor === "string" && nextCursor !== "" && nextCursor !== cursor),
  );
  return { total: count(page.total), nextCursor };
}

function add(facts: Fact[], group: string, label: string, value: unknown) {
  if (value != null && value !== "") facts.push({ group, label, value: safe(value) });
}

function location(post: Post, facts: Fact[]) {
  const field = (label: string, value: unknown) => add(facts, "定位", label, value);
  if (post.annotation_id != null) field("标注 ID", uuid(post.annotation_id));
  const isFeedback = "kind" in post;
  const label = isFeedback ? anchors[post.anchor_type] : "标注";
  field("锚点", label);
  if (!isFeedback) {
    field("帧索引", post.anchor?.frameIndex);
    field("轨迹", post.anchor?.trackId);
    field("来源", post.anchor?.source);
    return post.anchor ? `标注 · 帧 ${safe(post.anchor.frameIndex)}` : label;
  }
  const pos = post.anchor_position as FeedbackAnchorPosition | null | undefined;
  if (!pos) return label;
  field("帧索引", pos.frame);
  if (pos.x != null && pos.y != null) field("归一化坐标", `${safe(pos.x)}, ${safe(pos.y)}`);
  if (Array.isArray(pos.region_bbox)) field("区域边界", pos.region_bbox.map(safe).join(", "));
  field("掩码质检问题", pos.mask_qc_issue_id);
  field("点云质检问题", pos.point_cloud_quality_issue_id);
  field("场景", pos.scene_id);
  field("场景轨迹", pos.scene_track_id);
  if (pos.auxiliary_layers?.length) field("辅助层", pos.auxiliary_layers.map(safe).join("、"));
  field("对比基线", pos.compare_locator?.baseline_kind);
  field("对比方式", pos.compare_locator?.mode);
  field("候选作业", pos.compare_locator?.candidate_job_id);
  field("候选版本", pos.compare_locator?.candidate_job_revision);
  const video = pos.video_context;
  field("轨迹", video?.track_id);
  field("标注版本", video?.annotation_version);
  const range = video?.frame_range;
  if (range) field("帧范围", `${safe(range.from_frame)} – ${safe(range.to_frame)}`);
  const view = video?.viewport;
  if (view)
    field("视口中心 / 缩放", `${safe(view.center_x)}, ${safe(view.center_y)} / ${safe(view.zoom)}`);
  const window = video?.timeline_window;
  if (window) field("时间轴窗口", `${safe(window.from)} – ${safe(window.to)}`);
  return pos.frame != null ? `${label} · 帧 ${safe(pos.frame)}` : label;
}

function postRow(post: Post, projectId: string, taskId?: string | null, task?: TaskOut): Row {
  check(
    post?.is_active === true &&
      typeof post.body === "string" &&
      typeof post.created_at === "string",
  );
  const feedback = "kind" in post;
  if (feedback) {
    check(
      post.project_id === projectId &&
        Object.hasOwn(kinds, post.kind) &&
        Object.hasOwn(anchors, post.anchor_type),
    );
    check(
      Object.hasOwn(statuses, post.status) &&
        (post.severity == null || Object.hasOwn(severity, post.severity)),
    );
    check(
      (post.task_id ?? null) === (taskId ?? null) &&
        (taskId == null) === (post.anchor_type === "project"),
      "反馈与当前任务不符",
    );
    if (post.anchor_type === "annotation") uuid(post.annotation_id);
    if (post.anchor_type === "project" || post.anchor_type === "task")
      check(post.annotation_id == null);
  } else {
    check(
      typeof post.is_resolved === "boolean" &&
        (post.project_id == null || post.project_id === projectId),
    );
    uuid(post.annotation_id);
  }
  const id = uuid(post.id);
  const source = feedback ? kinds[post.kind] : "标注评论";
  const status = feedback ? statuses[post.status] : post.is_resolved ? "已解决" : "未解决";
  const name = safe(post.author_name || post.author_id);
  const body = safe(post.body);
  const title =
    feedback && post.title
      ? safe(post.title)
      : post.body.trim()
        ? body
        : post.attachments?.length
          ? `${post.attachments.length} 个附件`
          : post.canvas_drawing?.shapes?.length
            ? "画布批注"
            : body;
  const facts: Fact[] = [
    { label: "类型", value: source },
    { label: "状态", value: status },
    { label: "作者", value: name },
    { label: "发布时间", value: safe(post.created_at) },
  ];
  if (feedback) {
    if (post.severity) add(facts, "反馈", "严重程度", severity[post.severity]);
    add(facts, "反馈", "标题", post.title);
    add(facts, "反馈", "处理时间", post.resolved_at);
    add(facts, "反馈", "处理人 ID", post.resolved_by_id);
    add(facts, "反馈", "上级 ID", post.thread_parent_id);
  }
  facts.push({ label: "正文", value: body });
  add(facts, "讨论", "更新时间", post.updated_at);
  add(facts, "讨论", "作者 ID", uuid(post.author_id));
  add(facts, "讨论", feedback ? "反馈 ID" : "评论 ID", id);
  if (post.mentions?.length)
    add(facts, "讨论", "提及", post.mentions.map((m) => safe(m.displayName)).join("、"));
  if (post.canvas_drawing?.shapes?.length)
    add(facts, "讨论", "画布批注", `${post.canvas_drawing.shapes.length} 个图形`);
  for (const [i, file] of (post.attachments ?? []).entries()) {
    const size = typeof file.size === "number" ? ` · ${safe(file.size)} 字节` : "";
    add(facts, "讨论", `附件 ${i + 1}`, `${safe(file.fileName)} · ${safe(file.mimeType)}${size}`);
  }
  add(facts, "定位", "项目 ID", projectId);
  if (taskId != null) add(facts, "定位", "任务 ID", uuid(taskId));
  add(facts, "定位", "任务编号", task?.display_id);
  add(facts, "定位", "文件名", task?.file_name);
  const anchor = location(post, facts);
  return {
    id,
    values: {
      title,
      status,
      name,
      source,
      task_location: anchor,
      updated_at: safe(post.created_at),
    },
    facts,
  };
}

export function feedback(projectId: string): Route {
  return feedbackPage(projectId);
}

function feedbackPage(projectId: string, taskId?: string, status?: Status, kind?: Kind): Route {
  return {
    title: `${taskId ? "任务" : "项目"}反馈 · ${kind ? kinds[kind] : "全部类型"} · ${status ? statuses[status] : "全部状态"}`,
    projectId,
    async load(read, cursor, actor, access) {
      authorize(actor, projectId, access);
      const page = (await read(
        `/feedbacks${query({ project_id: uuid(projectId), task_id: taskId, kind, status, root_only: true, include_counts: true, limit, cursor })}`,
      )) as AnnotationFeedbackListPage;
      const paging = pagination(page, cursor);
      const counts = page.status_counts;
      check(counts != null);
      const choices: Choice[] = [
        { label: "全部状态", link: feedbackPage(projectId, taskId, undefined, kind) },
      ];
      const summary = (Object.keys(statuses) as Status[])
        .map((key) => {
          const label = `${statuses[key]} ${count(counts[key])}`;
          choices.push({ label, link: feedbackPage(projectId, taskId, key, kind) });
          return label;
        })
        .join(" · ");
      choices.push({ label: "全部类型", link: feedbackPage(projectId, taskId, status) });
      for (const key of Object.keys(kinds) as Kind[]) {
        choices.push({
          label: `类型：${kinds[key]}`,
          link: feedbackPage(projectId, taskId, status, key),
        });
      }
      if (taskId) choices.push({ label: "任务评论", link: discussion(taskId, projectId) });
      const rows = page.items.map((post) => {
        check(
          post?.thread_parent_id == null &&
            post?.project_id === projectId &&
            (!taskId || post.task_id === taskId),
          "反馈与当前项目或任务不符",
        );
        check((!kind || post.kind === kind) && (!status || post.status === status));
        const row = postRow(post, projectId, post.task_id);
        if (post.kind === "comment" && post.anchor_type === "annotation") {
          row.link = comments(uuid(post.task_id), projectId, {
            annotationId: uuid(post.annotation_id),
          });
        } else {
          row.link = threadPage(row.id, projectId, {
            taskId: post.task_id ?? null,
            kind: post.kind,
            anchor: post.anchor_type,
            annotationId: post.annotation_id ?? null,
          });
        }
        return row;
      });
      return collection(columns, rows, {
        ...paging,
        choices,
        summary: `主帖 · ${summary}`,
        empty: "当前范围没有反馈",
      });
    },
  };
}

async function locate(
  load: (cursor: string | null) => Promise<Content>,
  id: string,
  context: Route,
  includeRoot = false,
) {
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const page = await load(cursor);
    const row = page.items.find((item) => item.id === id);
    if (row) {
      row.link = context;
      return collection(columns, includeRoot ? [row, page.items[0]] : [row], {
        summary: "通知所指内容 · Enter 查看完整讨论",
      });
    }
    cursor = page.nextCursor;
    check(cursor !== null, "通知所指内容已删除或不可见");
    check(!seen.has(cursor), "服务器返回了重复的讨论游标");
    seen.add(cursor);
  }
}

type ExpectedRoot = {
  taskId: string | null;
  kind: Kind;
  anchor?: Feedback["anchor_type"];
  annotationId?: string | null;
};

export function thread(rootId: string, projectId?: string): Route {
  return threadPage(rootId, projectId);
}

export function issueNotice(
  rootId: string,
  projectId: string,
  taskId: string,
  replyId?: string,
): Route {
  return threadPage(rootId, projectId, { taskId, kind: "issue" }, replyId);
}

function threadPage(
  rootId: string,
  projectId?: string,
  expected?: ExpectedRoot,
  replyId?: string,
): Route {
  return {
    title: replyId ? "通知中的回复" : "反馈与回复",
    projectId,
    async load(read, cursor, actor, access) {
      authorize(actor, projectId, access);
      async function readPage(cursor: string | null) {
        const page = (await read(
          `/feedbacks/${uuid(rootId)}/thread${query({ limit, cursor })}`,
        )) as AnnotationFeedbackThreadPage;
        const paging = pagination(page, cursor);
        const root = page.root;
        check(
          root?.id === rootId &&
            root.thread_parent_id == null &&
            root.is_active === true &&
            (projectId === undefined || projectId === root.project_id) &&
            (!expected ||
              (root.kind === expected.kind && (root.task_id ?? null) === expected.taskId)) &&
            (!expected?.anchor ||
              (root.anchor_type === expected.anchor &&
                (root.annotation_id ?? null) === expected.annotationId)) &&
            !(root.kind === "comment" && root.anchor_type === "annotation"),
          "反馈主帖与当前项目或任务不符",
        );
        const owner = uuid(root.project_id);
        if (projectId === undefined) await projectAccess(read, owner, actor);
        const main = postRow(root, owner, root.task_id);
        main.values.source = `主帖 · ${kinds[root.kind]}`;
        main.link = root.task_id
          ? { kind: "task", taskId: root.task_id, projectId: owner }
          : { kind: "project", projectId: owner };
        const rows = [main];
        for (const post of page.items) {
          check(
            post?.id !== rootId &&
              post?.thread_parent_id != null &&
              post.thread_parent_id !== post.id &&
              post.project_id === owner &&
              post.anchor_type === root.anchor_type &&
              (post.annotation_id ?? null) === (root.annotation_id ?? null),
            "回复与主帖不符",
          );
          uuid(post.thread_parent_id);
          const row = postRow(post, owner, root.task_id);
          row.values.source = post.thread_parent_id === rootId ? "回复" : "嵌套回复";
          add(row.facts, "讨论", "主帖 ID", rootId);
          rows.push(row);
        }
        return collection(columns, rows, {
          ...paging,
          summary: `首行为主帖 · Enter 打开关联${root.task_id ? "任务" : "项目"}`,
          counts: `本页回复 ${page.items.length} 条  ·  共 ${paging.total} 条回复`,
        });
      }
      return replyId
        ? locate(readPage, replyId, threadPage(rootId, projectId, expected), true)
        : readPage(cursor);
    },
  };
}

type Scope = "all" | "task" | { annotationId: string };

export function discussion(taskId: string, projectId?: string): Route {
  return comments(taskId, projectId, "all");
}

export function commentNotice(
  commentId: string,
  projectId: string,
  taskId: string,
  annotationId?: string,
): Route {
  return comments(taskId, projectId, annotationId ? { annotationId } : "task", commentId);
}

async function taskContext(read: Request, actor: Identity, taskId: string, projectId?: string) {
  const task = (await read(`/tasks/${uuid(taskId)}`)) as TaskOut;
  check(
    task?.id === taskId && (projectId === undefined || projectId === task.project_id),
    "讨论与当前项目或任务不符",
  );
  if (projectId === undefined) await projectAccess(read, uuid(task.project_id), actor);
  return task;
}

function taskChoices(taskId: string, projectId: string): Choice[] {
  return [
    { label: "全部评论", link: discussion(taskId, projectId) },
    { label: "仅任务留言", link: comments(taskId, projectId, "task") },
    { label: "按标注查看评论", link: annotationCounts(taskId, projectId) },
    { label: "未解决问题", link: feedbackPage(projectId, taskId, "open", "issue") },
    { label: "全部任务反馈", link: feedbackPage(projectId, taskId) },
  ];
}

function annotationCounts(taskId: string, projectId: string): Route {
  return {
    title: "有评论的可用标注",
    projectId,
    async load(read, _cursor, actor, access) {
      authorize(actor, projectId, access);
      const task = await taskContext(read, actor, taskId, projectId);
      const result = (await read(
        `/tasks/${taskId}/discussion/annotation-counts`,
      )) as AnnotationCommentCountsOut;
      check(result?.counts && typeof result.counts === "object" && !Array.isArray(result.counts));
      const rows = Object.entries(result.counts).map(([key, n]) => {
        const annotationId = uuid(key);
        check(count(n) > 0);
        return {
          id: annotationId,
          values: { title: annotationId, count: n },
          facts: [
            { label: "标注 ID", value: annotationId },
            { label: "任务 ID", value: taskId },
            { label: "评论数", value: String(n) },
          ],
          link: comments(taskId, projectId, { annotationId }),
        };
      });
      return collection(
        [
          ["title", "标注 ID"],
          ["count", "评论数"],
        ],
        rows,
        {
          summary: safe(task.display_id),
          choices: taskChoices(taskId, projectId),
          empty: "没有带评论的可用标注",
        },
      );
    },
  };
}

function commentRow({ source, data }: TaskDiscussionItem, task: TaskOut, scope: Scope): Row {
  check(data && typeof data === "object");
  if (source === "feedback") {
    check(
      typeof scope === "string" &&
        "kind" in data &&
        data.kind === "comment" &&
        data.anchor_type === "task" &&
        data.thread_parent_id == null,
    );
  } else {
    check(
      source === "annotation_comment" &&
        "is_resolved" in data &&
        !("kind" in data) &&
        (scope === "all" ||
          (typeof scope === "object" && scope.annotationId === data.annotation_id)),
      "评论与当前标注不符",
    );
  }
  const row = postRow(data, task.project_id, task.id, task);
  row.id = `${source}:${row.id}`;
  if (source === "feedback") row.values.source = "任务留言";
  return row;
}

function comments(
  taskId: string,
  projectId: string | undefined,
  scope: Scope,
  commentId?: string,
): Route {
  const annotationId = typeof scope === "object" ? scope.annotationId : undefined;
  return {
    title: commentId
      ? "通知中的评论"
      : scope === "all"
        ? "任务讨论 · 全部评论"
        : annotationId
          ? "标注评论"
          : "任务留言",
    projectId,
    async load(read, cursor, actor, access) {
      authorize(actor, projectId, access);
      const task = await taskContext(read, actor, taskId, projectId);
      async function readPage(cursor: string | null) {
        const params = query({
          scope: typeof scope === "string" ? scope : "annotation",
          annotation_id: annotationId,
          limit,
          cursor,
        });
        const page = (await read(
          `/tasks/${taskId}/discussion/page${params}`,
        )) as TaskDiscussionPage;
        const paging = pagination(page, cursor);
        const rows = page.items.map((item) => commentRow(item, task, scope));
        return collection(columns, rows, {
          ...paging,
          choices: taskChoices(taskId, task.project_id),
          summary: `${safe(task.display_id)} · ${safe(task.file_name)} · f 查看问题和反馈`,
          empty: "当前范围没有评论",
        });
      }
      if (!commentId) return readPage(cursor);
      const source = annotationId ? "annotation_comment" : "feedback";
      return locate(readPage, `${source}:${commentId}`, comments(taskId, task.project_id, scope));
    },
  };
}
