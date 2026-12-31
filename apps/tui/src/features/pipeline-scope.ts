import type { BatchOut, TaskListResponse } from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import {
  check,
  collection,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import type { Request } from "./projects.ts";

function eligible(batch: BatchOut) {
  return (
    batch.status === "active" ||
    (batch.status === "draft" && batch.annotator_id == null && batch.reviewer_id == null)
  );
}

async function pending(
  read: Request,
  projectId: string,
  batchId: string | null,
  cursor: string | null,
  size: number,
) {
  const page = (await read(
    "/tasks" +
      query({
        project_id: projectId,
        status: "pending",
        batch_id: batchId,
        unbatched: batchId === null || undefined,
        limit: size,
        cursor,
        include_total: true,
      }),
  )) as TaskListResponse;
  const paging = pageInfo(page, cursor);
  for (const task of page.items) {
    check(
      task.project_id === projectId &&
        (task.batch_id ?? null) === batchId &&
        task.status === "pending",
      "任务与所选项目、批次或待标注范围不符",
    );
  }
  return { tasks: page.items, paging };
}

function pendingTasks(projectId: string, batchId: string | null): Route {
  return learningPage(projectId, "待标注任务", async (read, cursor) => {
    let scope = "未归批";
    if (batchId !== null) {
      const batch = (await read(`/projects/${projectId}/batches/${uuid(batchId)}`)) as BatchOut;
      check(
        batch?.project_id === projectId && batch.id === batchId,
        "批次与当前项目或所选范围不符",
      );
      check(eligible(batch) && !batch.admin_locked, "批次已分派、锁定或状态已变，请返回刷新范围");
      scope = `${safe(batch.display_id)} · ${safe(batch.name)}`;
    }
    const { tasks, paging } = await pending(read, projectId, batchId, cursor, limit);
    return collection(
      [
        ["task", "任务"],
        ["predictions", "已有预测"],
        ["annotations", "标注数"],
        ["created", "创建时间"],
      ],
      tasks.map(
        (task): Row => ({
          id: uuid(task.id),
          values: {
            task: safe(task.display_id),
            predictions: safe(task.total_predictions),
            annotations: safe(task.total_annotations),
            created: safe(task.created_at),
          },
          facts: facts(scope, {
            任务: task.display_id,
            任务ID: task.id,
            批次ID: task.batch_id,
            状态: "待标注",
            已有预测: task.total_predictions,
            标注数: task.total_annotations,
            创建时间: task.created_at,
            更新时间: task.updated_at,
          }),
          link: { kind: "task", projectId, taskId: task.id },
        }),
      ),
      {
        ...paging,
        summary: `${scope} · 待标注 ${safe(paging.total)} · 未核验编辑锁和预测跳过策略`,
        empty: "该范围内没有待标注任务",
      },
    );
  });
}

export function executionScope(projectId: string): Route {
  return learningPage(projectId, "批量预标注范围", async (read) => {
    const batches = (await read(
      `/projects/${projectId}/batches` + query({ status: "active,draft" }),
    )) as BatchOut[];
    check(Array.isArray(batches));
    const rows: Row[] = [];
    for (const batch of batches) {
      check(batch?.project_id === projectId, "批次与当前项目不符");
      if (!eligible(batch)) continue;
      const id = uuid(batch.id);
      const state = batch.admin_locked
        ? "管理锁定"
        : batch.status === "active"
          ? "已激活"
          : "未分派草稿";
      rows.push({
        id,
        values: {
          name: `${safe(batch.display_id)} · ${safe(batch.name)}`,
          state,
          total: safe(batch.total_tasks),
          pending: batch.admin_locked ? "不可选" : "打开查看",
        },
        facts: facts("批次范围", {
          批次: batch.name,
          编号: batch.display_id,
          批次ID: id,
          状态: state,
          管理锁定: batch.admin_locked,
          批次任务总数: batch.total_tasks,
          范围: "整批或批内待标注任务",
          显式选择上限: "每次请求 200 个任务",
        }),
        link: batch.admin_locked
          ? { kind: "batch", projectId, batchId: id }
          : pendingTasks(projectId, id),
      });
    }
    const { paging } = await pending(read, projectId, null, null, 1);
    rows.unshift({
      id: "unbatched",
      values: { name: "未归批任务", state: "按任务", total: "—", pending: safe(paging.total) },
      facts: facts("未归批", {
        待标注任务: paging.total,
        范围: "按待标注任务选择，每次请求最多 200 个",
      }),
      link: pendingTasks(projectId, null),
    });
    return collection(
      [
        ["name", "范围"],
        ["state", "状态"],
        ["pending", "待标注"],
        ["total", "批次任务总数"],
      ],
      rows,
      {
        summary: "已激活批次或未分派标注员和质检员的草稿 · 待标注数不等于可执行数",
      },
    );
  });
}
