import type { TaskOut } from "@yoao/api-types";
import { check, collection, query, safe, uuid, type Link, type Route, type Row } from "./desk.ts";
import { canDiscuss } from "./discussion.ts";
import { projectAccess, taskStatus } from "./projects.ts";
import type { Fact } from "./model.ts";

function required(value: unknown): string {
  check(typeof value === "string" && value.trim());
  return safe(value);
}

const groups = { projects: "项目", tasks: "任务", datasets: "数据集", members: "成员" } as const;
function hit(group: keyof typeof groups, item: Record<string, unknown>): Row {
  const id = uuid(item.id);
  const kind = groups[group];
  const name = required(group === "tasks" ? item.file_name : item.name);
  const facts: Fact[] = [{ label: group === "tasks" ? "文件名" : "名称", value: name }];
  let detail: string;
  let link: Link | undefined;
  switch (group) {
    case "projects": {
      const number = required(item.display_id);
      const type = required(item.type_label);
      detail = `${number} · ${type}`;
      facts.push(
        { label: "项目编号", value: number },
        { label: "项目类型", value: type },
        { label: "数据类型", value: required(item.data_type) },
        { label: "类型标识", value: required(item.type_key) },
      );
      link = { kind: "project", projectId: id };
      break;
    }
    case "tasks": {
      const number = required(item.display_id);
      const project = required(item.project_name);
      const projectId = uuid(item.project_id);
      detail = `${number} · ${project}`;
      facts.push(
        { label: "任务编号", value: number },
        { label: "项目", value: project },
        { label: "项目 ID", value: projectId },
      );
      link = { kind: "task", taskId: id, projectId };
      break;
    }
    case "datasets":
      detail = required(item.data_type);
      facts.push({ label: "数据类型", value: detail });
      link = { kind: "dataset", datasetId: id };
      break;
    case "members": {
      const role = required(item.role);
      const email = required(item.email);
      detail = `${role} · ${email}`;
      facts.push({ label: "角色", value: role }, { label: "邮箱", value: email });
      break;
    }
  }
  facts.push({ label: `${kind} ID`, value: id });
  return { id: `${group}:${id}`, values: { kind, name, detail }, facts, link };
}

export function globalSearch(text: string): Route {
  const term = text.trim();
  check(term && [...term].length <= 64, "请输入 1–64 个字符的搜索词");
  return {
    title: "全局搜索",
    search: { label: "全局搜索", value: term, scope: "global", apply: globalSearch },
    async load(read, _cursor, actor) {
      const data = (await read(`/search${query({ q: term, limit: 5 })}`)) as Record<
        string,
        unknown
      >;
      const items: Row[] = [];
      for (const group of Object.keys(groups) as (keyof typeof groups)[]) {
        if (group === "members" && actor.edition === "personal") continue;
        const rows = data?.[group];
        check(Array.isArray(rows) && rows.length <= 5);
        for (const row of rows) {
          check(row && typeof row === "object");
          items.push(hit(group, row));
        }
      }
      return collection(
        [
          ["kind", "类型"],
          ["name", "名称"],
          ["detail", "编号 / 范围"],
        ],
        items,
        {
          summary: `每类最多 5 条 · ${safe(term)}`,
          total: null,
          empty: "没有可见的匹配结果，按 / 修改搜索词",
        },
      );
    },
  };
}

export function taskInfo(taskId: string, projectId?: string): Route {
  return {
    title: "任务资料",
    projectId,
    async load(read, _cursor, actor, access) {
      if (access) check(access.capabilities.includes("task.read"), "当前身份无权查看任务");
      const task = (await read(`/tasks/${uuid(taskId)}`)) as TaskOut;
      check(
        task?.id === taskId && (!projectId || task.project_id === projectId),
        "任务与当前项目不符",
      );
      const project = uuid(task.project_id);
      const rights = access ?? (await projectAccess(read, project, actor));
      if (!access) check(rights.capabilities.includes("task.read"), "当前身份无权查看任务");
      const rows: Row[] = [];
      function add(label: string, value: unknown, link?: Link) {
        const shown = safe(value);
        rows.push({
          id: label,
          values: { label, value: shown, action: link ? "Enter 打开" : "" },
          facts: [{ label, value: shown }],
          link,
        });
      }
      add("任务编号", required(task.display_id));
      add("文件名", required(task.file_name));
      add("状态", taskStatus(required(task.status)));
      if (task.reject_reason_type) add("退回类型", task.reject_reason_type);
      if (task.reject_reason) add("退回原因", task.reject_reason);
      if (task.skip_reason) add("跳过原因", task.skip_reason);
      if (canDiscuss(actor))
        add("讨论", "查看评论与问题", { kind: "discussion", taskId, projectId: project });
      add("所属项目", project, { kind: "project", projectId: project });
      if (task.batch_id) {
        const batchId = uuid(task.batch_id);
        const allowed = rights.capabilities.some(
          (c) =>
            c === "project.manage" ||
            c === "annotation.write" ||
            (c === "review.write" && !rights.isPersonal),
        );
        add(
          "批次 ID",
          batchId,
          allowed ? { kind: "batch", projectId: project, batchId } : undefined,
        );
      }
      add("任务指定标注员", task.assignee?.name ?? task.assignee_id);
      if (!rights.isPersonal) add("任务指定审核员", task.reviewer?.name ?? task.reviewer_id);
      add("标注数", task.total_annotations);
      add("预测数", task.total_predictions);
      add("是否已标注", task.is_labeled);
      add("文件类型", required(task.file_type));
      if (task.image_width && task.image_height)
        add("分辨率", `${task.image_width} × ${task.image_height}`);
      const video = task.video_metadata;
      if (video) {
        add("时长（毫秒）", video.duration_ms);
        add("帧率", video.fps);
        add("帧数", video.frame_count);
        add("编码", video.codec);
        if (video.playback_error) add("播放错误", video.playback_error);
        if (video.probe_error) add("探测错误", video.probe_error);
      }
      add("创建时间", required(task.created_at));
      add("更新时间", task.updated_at);
      if (task.skipped_at) add("跳过时间", task.skipped_at);
      if (task.submitted_at) add("提交时间", task.submitted_at);
      if (task.reviewer_claimed_at) add("领取审核时间", task.reviewer_claimed_at);
      if (task.reviewed_at) add("审核时间", task.reviewed_at);
      if (task.reopened_count) {
        add("重新打开次数", task.reopened_count);
        add("上次重新打开", task.last_reopened_at);
      }
      add("任务 ID", taskId);
      return collection(
        [
          ["label", "字段"],
          ["value", "结果"],
          ["action", "关联"],
        ],
        rows,
        { summary: "只读 · 不认领任务" },
      );
    },
  };
}
