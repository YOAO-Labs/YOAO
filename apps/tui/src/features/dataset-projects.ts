import type {
  DataManagerSummaryRequest,
  DataManagerSummaryResponse,
  DatasetTrainingVersionList,
  DatasetWorkbench,
  TrainingDatasetOut,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { defaultQuery, schemaFor } from "./criteria.ts";
import { bytes, canStorage } from "./data-chain.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import type { Access } from "./model.ts";
import { labelOf } from "./project-fields.ts";
import { tasks } from "./projects.ts";

export function datasetProjects(datasetId: string): Route {
  return {
    title: "关联项目与标签统计",
    async load(read) {
      const data = (await read(`/datasets/${uuid(datasetId)}/workbench`)) as DatasetWorkbench;
      check(data?.dataset_id === datasetId && Array.isArray(data.projects), "项目统计与数据集不符");
      const items = data.projects.map(
        (p): Row => ({
          id: uuid(p?.id),
          values: {
            project: safe(p.name),
            total: count(p.total_tasks),
            labeled: count(p.labeled_tasks),
            review: count(p.review_tasks),
            done: count(p.completed_tasks),
          },
          facts: facts("项目关联", {
            项目: p.name,
            编号: p.display_id,
            项目类型: p.type_label,
            可见任务: p.total_tasks,
            有标注: p.labeled_tasks,
            待审核: p.review_tasks,
            已完成: p.completed_tasks,
            可管理: p.can_manage,
            "项目 ID": p.id,
            "数据集 ID": datasetId,
          }),
          link: statistics(datasetId, p.id, safe(p.name)),
        }),
      );
      return collection(
        [
          ["project", "项目"],
          ["total", "可见任务"],
          ["labeled", "有标注"],
          ["review", "待审核"],
          ["done", "已完成"],
        ],
        items,
        { summary: "仅此数据集的可见任务 · Enter 查看标签对象分布", empty: "暂无可见的关联项目" },
      );
    },
  };
}

function requireTasks(access: Access | undefined, projectId: string) {
  if (access?.projectId !== projectId || !access.capabilities.includes("task.read"))
    throw new HttpFailure(403, "无权查看此项目的任务统计");
}

function filter(datasetId: string, label?: string) {
  const dataset = { field: "dataset.dataset_id", op: "eq", value: uuid(datasetId) };
  return label === undefined
    ? dataset
    : { op: "and", rules: [dataset, { field: "annotation.class_name", op: "eq", value: label }] };
}

function statistics(datasetId: string, projectId: string, name: string): Route {
  return {
    title: "项目标签统计",
    projectId,
    async load(read, _cursor, _actor, access) {
      requireTasks(access, projectId);
      const body: DataManagerSummaryRequest = { filter_json: filter(datasetId) };
      const data = (await read(
        `/projects/${projectId}/data-manager/summary`,
        body,
      )) as DataManagerSummaryResponse;
      const matched = count(data?.scope?.matched_task_total);
      const total = count(data.annotations?.total);
      const labels = data.annotations.by_class;
      check(labels && typeof labels === "object" && !Array.isArray(labels));
      const entries = Object.entries(labels).sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
      const items = entries.map(([label, n], index): Row => {
        const objects = count(n);
        const share = total ? `${((100 * objects) / total).toFixed(1)}%` : "—";
        const display = label ? safe(label) : "（空标签）";
        return {
          id: `class:${index}`,
          values: { name: display, objects, share },
          facts: facts("已保存标注", {
            类别: display,
            对象数: objects,
            占比: share,
            项目: name,
            "数据集 ID": datasetId,
          }),
          link: matchingTasks(datasetId, projectId, label),
        };
      });
      items.push({
        id: "tasks",
        values: { name: "本数据集全部任务", objects: total, share: "—" },
        facts: facts("当前范围", {
          项目: name,
          可见任务: matched,
          已保存对象: total,
          类别数: entries.length,
        }),
        link: matchingTasks(datasetId, projectId),
      });
      items.push({
        id: "project",
        values: { name: "查看项目资料" },
        facts: facts("项目", { 名称: name, "项目 ID": projectId }),
        link: { kind: "project", projectId },
      });
      return collection(
        [
          ["name", "标签 / 入口"],
          ["objects", "对象数"],
          ["share", "对象占比"],
        ],
        items,
        {
          summary: `${name} · Enter 查看对应任务`,
          counts: `${matched} 个任务 · ${total} 个对象 · ${entries.length} 类`,
        },
      );
    },
  };
}

function matchingTasks(datasetId: string, projectId: string, label?: string): Route {
  return {
    title: "数据集内任务",
    projectId,
    async load(read, cursor, _actor, access) {
      requireTasks(access, projectId);
      const schema = await schemaFor(read, projectId, "tasks");
      const page = await tasks(read, projectId, schema, cursor, {
        ...defaultQuery(schema),
        filter_json: filter(datasetId, label),
      });
      const items = page.items.map(
        (row): Row => ({ ...row, link: { kind: "task", taskId: uuid(row.id), projectId } }),
      );
      return collection(
        [
          ["file_name", "文件名"],
          ["status", "状态"],
          ["display_id", "任务编号"],
        ],
        items,
        {
          total: page.total,
          nextCursor: page.nextCursor,
          summary:
            label === undefined
              ? "本数据集全部可见任务"
              : `本数据集 · 标签：${label ? safe(label) : "（空标签）"}`,
        },
      );
    },
  };
}

const versionStates = {
  pending: "待构建",
  running: "构建中",
  ready: "已就绪",
  failed: "构建失败",
  cancelled: "已取消",
};

export function versions(datasetId: string): Route {
  return {
    title: "关联训练版本",
    async load(read, cursor) {
      const page = (await read(
        `/datasets/${uuid(datasetId)}/training-versions${query({ limit, cursor, include_total: cursor === null })}`,
      )) as DatasetTrainingVersionList;
      const pagination = pageInfo(page, cursor);
      const items = page.items.map((v): Row => {
        const status = labelOf(versionStates, v.status);
        return {
          id: uuid(v.id),
          values: {
            name: safe(v.name),
            status,
            project: safe(v.project_name),
            created_at: safe(v.created_at),
          },
          facts: facts("训练版本", {
            名称: v.name,
            状态: status,
            所属项目: v.project_name,
            创建时间: v.created_at,
            "版本 ID": v.id,
            "项目 ID": v.project_id,
          }),
          link: version(uuid(v.project_id), v.id),
        };
      });
      return collection(
        [
          ["name", "版本"],
          ["status", "状态"],
          ["project", "所属项目"],
          ["created_at", "创建时间"],
        ],
        items,
        {
          ...pagination,
          summary: "仅显示有权管理的项目 · 已冻结版本不随当前样本改变",
          empty: "暂无可见的关联训练版本",
        },
      );
    },
  };
}

export function version(projectId: string, id: string): Route {
  return {
    title: "冻结版本详情",
    projectId,
    async load(read, _cursor, actor, access) {
      if (
        !canStorage(actor) ||
        access?.projectId !== projectId ||
        !access.isManager ||
        !access.capabilities.includes("project.manage")
      )
        throw new HttpFailure(403, "无权查看此项目的冻结版本");
      const v = (await read(
        `/projects/${uuid(projectId)}/training-datasets/${uuid(id)}?include_manifest=false`,
      )) as TrainingDatasetOut;
      check(v?.project_id === projectId && v.id === id, "训练版本与请求不符");
      check(count(v.progress_pct) <= 100);
      const status = labelOf(versionStates, v.status);
      const result = details(
        [
          ...facts("构建", {
            状态: status,
            进度: `${v.progress_pct}%`,
            错误码: v.error_code,
            原因: v.error_message,
            创建时间: v.created_at,
            完成时间: v.completed_at,
          }),
          ...facts("快照", {
            名称: v.name,
            序号: v.version_ordinal,
            任务类型: v.task,
            类别数: v.class_count,
            格式: v.format,
            源媒体: v.source_media_type,
            训练媒体: v.media_type,
            大小: bytes(v.size_bytes),
            字节数: v.size_bytes,
            快照摘要: v.snapshot_digest,
            "包 SHA-256": v.package_sha256,
          }),
          ...facts("归属", {
            "项目 ID": v.project_id,
            "版本 ID": v.id,
            "任务数据集 ID": v.task_dataset_id,
            "父版本 ID": v.parent_id,
            创建者: v.creator_id,
          }),
        ],
        {
          summary: safe(v.name),
          choices: [
            { label: "版本分析与比较", link: { kind: "version", projectId, id } },
            {
              label: "数据版本谱系",
              link: { kind: "lineage", projectId, nodeKind: "dataset", id },
            },
            { label: "项目在线学习", link: { kind: "learning", projectId } },
          ],
        },
      );
      if (v.async_job_id) {
        const job = uuid(v.async_job_id);
        result.items.push({
          id: "job",
          values: { group: "回执", label: "查看构建作业", value: job },
          facts: facts("回执", { "作业 ID": job }),
          link: { kind: "job", id: job },
        });
        result.total = result.items.length;
      }
      return result;
    },
  };
}
