import type {
  FailedPredictionList,
  PreannotateProjectSummaryResponse,
  PreannotateQueueResponse,
} from "@yoao/api-types";
import { aiPage, learningPage } from "./ai-access.ts";
import { failedPredictionActions } from "./ai-writes.ts";
import { batchStates } from "./batch-info.ts";
import {
  check,
  collection,
  count,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { jobPage, jobStates } from "./jobs.ts";
import type { Request } from "./projects.ts";

function scoped(projectId: string | undefined, title: string, load: Route["load"]) {
  return projectId === undefined ? aiPage(title, load) : learningPage(projectId, title, load);
}

function matches(text: string, values: unknown[]) {
  const needle = text.trim().toLowerCase();
  return (
    !needle || values.some((value) => value != null && safe(value).toLowerCase().includes(needle))
  );
}

export function predictionProjects(search = ""): Route {
  const page = aiPage("项目预标注", async (read) => {
    const data = (await read("/admin/preannotate-summary")) as PreannotateProjectSummaryResponse;
    check(Array.isArray(data?.items));
    const items = data.items
      .filter((p) => matches(search, [p.project_name, p.project_display_id, p.ml_backend_name]))
      .map((p): Row => {
        const projectId = uuid(p.project_id);
        const ready = count(p.ready_batches ?? 0),
          eligible = count(p.active_batches ?? 0),
          failed = count(p.recent_failures ?? 0);
        return {
          id: projectId,
          values: {
            name: safe(p.project_name),
            model: safe(p.ml_backend_name),
            status: safe(p.ml_backend_state),
            ready,
            eligible,
            failed,
          },
          facts: facts("预标注", {
            项目: p.project_name,
            编号: p.project_display_id,
            "项目 ID": projectId,
            类型: p.type_key,
            数据: p.data_type,
            模型: p.ml_backend_name,
            "服务 ID": p.ml_backend_id,
            连接状态: p.ml_backend_state,
            最大并发: p.ml_backend_max_concurrency,
            已就绪批次: ready,
            可预标批次: eligible,
            未隐藏失败项: failed,
            上次批量作业: p.last_job_at,
          }),
          link: { kind: "preannotation", projectId },
        };
      });
    return collection(
      [
        ["name", "项目"],
        ["model", "模型服务"],
        ["status", "状态"],
        ["ready", "就绪批次"],
        ["eligible", "可预标"],
        ["failed", "失败项"],
      ],
      items,
      {
        summary: `${items.length} / ${data.items.length} 个可见项目 · Enter 查看项目配置和作业`,
        empty: search ? "未匹配到项目或服务，可用 / 清空搜索" : "暂无可预标注项目",
      },
    );
  });
  return {
    ...page,
    search: { label: "项目名称、编号或模型服务", value: search, apply: predictionProjects },
  };
}

export function batchQueue(projectId?: string): Route {
  return scoped(projectId, "预标注批次", async (read, cursor) => {
    const data = (await read(
      `/admin/preannotate-queue${query({ project_id: projectId, limit, cursor, include_total: cursor === null })}`,
    )) as PreannotateQueueResponse;
    const page = pageInfo(data, cursor);
    const items = data.items.map((b): Row => {
      const id = uuid(b.batch_id),
        pid = uuid(b.project_id);
      check(!projectId || pid === projectId, "批次不属于当前项目");
      const status = batchStates.get(b.batch_status) ?? safe(b.batch_status);
      return {
        id,
        values: {
          name: safe(b.batch_name),
          status,
          project: safe(b.project_name),
          failed: count(b.failed_count),
          predictions: count(b.prediction_count),
          tasks: count(b.total_tasks),
        },
        facts: facts("批次", {
          项目: b.project_name,
          编号: b.project_display_id,
          "项目 ID": pid,
          批次: b.batch_name,
          "批次 ID": id,
          状态: status,
          任务数: b.total_tasks,
          预测数: b.prediction_count,
          失败数: b.failed_count,
          最近运行: b.last_run_at,
          服务端允许重试: b.can_retry,
        }),
        link: learningPage(pid, "批次预标注", async () =>
          collection(
            [
              ["name", "查看"],
              ["summary", "范围"],
            ],
            [
              {
                id: "batch",
                values: { name: "批次资料", summary: safe(b.batch_name) },
                facts: facts("范围", { "批次 ID": id }),
                link: { kind: "batch", projectId: pid, batchId: id },
              },
              {
                id: "failed",
                values: { name: "批次失败作业", summary: "按作业关联的失败记录定位" },
                facts: facts("范围", { "批次 ID": id }),
                link: { kind: "failures", projectId: pid, batchId: id },
              },
              {
                id: "project",
                values: { name: "项目预标注", summary: safe(b.project_name) },
                facts: facts("范围", { "项目 ID": pid }),
                link: { kind: "preannotation", projectId: pid },
              },
            ],
            { summary: safe(b.batch_name) },
          ),
        ),
      };
    });
    return collection(
      [
        ["name", "批次"],
        ["status", "状态"],
        ["project", "项目"],
        ["failed", "失败"],
        ["predictions", "预测"],
        ["tasks", "任务"],
      ],
      items,
      { ...page, empty: "当前范围没有预标注批次" },
    );
  });
}

type JobKind = "prediction" | "video";
export function predictionJobs(
  kind: JobKind,
  projectId?: string,
  status = "",
  search = "",
  imports = false,
): Route {
  const video = kind === "video";
  const label = video ? "视频跟踪作业" : imports ? "预测导入记录" : "预标注作业";
  const page = scoped(projectId, label, async (read, cursor) => {
    check(
      search.length <= (video ? 80 : 200),
      video ? "模型标识不超过 80 个字符" : "搜索不超过 200 个字符",
    );
    const jobs = await jobPage(read, { kind, projectId: projectId ?? null }, cursor, {
      status,
      search,
      imports,
    });
    const states = jobStates(kind);
    const choices: Choice[] = [
      { label: "全部状态", link: predictionJobs(kind, projectId, "", search, imports) },
    ];
    for (const [key, [name]] of Object.entries(states)) {
      const n = jobs.videoCounts?.[key];
      choices.push({
        label: n == null ? name : `${name} · ${count(n)}`,
        link: predictionJobs(kind, projectId, key, search, imports),
      });
    }
    if (!video)
      choices.push({
        label: imports ? "全部预标注类型" : "仅预测导入",
        link: predictionJobs(kind, projectId, status, search, !imports),
      });
    const items = jobs.items.map((item): Row => {
      check(item.ref?.kind === kind);
      return {
        id: item.id,
        values: item.values,
        facts: item.facts,
        link: { kind: "receipt", ref: item.ref },
      };
    });
    const scope = status ? states[status][0] : "全部状态";
    return collection(jobs.columns, items, {
      choices,
      total: jobs.total,
      nextCursor: jobs.nextCursor,
      summary: `${scope}${search ? ` · ${safe(search)}` : ""} · ${video ? "f 查看各状态数量" : "Enter 查看回执"} · 退出不取消作业`,
      empty: `当前范围没有${label}`,
    });
  });
  return {
    ...page,
    search: {
      label: video ? "精确模型标识" : "搜索作业",
      value: search,
      apply: (value) => predictionJobs(kind, projectId, status, value.trim(), imports),
    },
  };
}

export async function failedPage(
  read: Request,
  cursor: string | null,
  size: number,
  dismissed = false,
) {
  const data = (await read(
    `/admin/failed-predictions${query({ limit: size, cursor, include_total: cursor === null, include_dismissed: dismissed })}`,
  )) as FailedPredictionList;
  return { data, page: pageInfo(data, cursor) };
}

function batchFailures(projectId: string, batchId: string): Route {
  return learningPage(projectId, "批次失败作业", async (read, cursor) => {
    const page = await jobPage(read, { kind: "prediction", projectId }, cursor, {
      batchId: uuid(batchId),
    });
    const items = page.items.map((item): Row => {
      check(item.ref?.kind === "prediction");
      return {
        id: item.id,
        values: item.values,
        facts: item.facts,
        link: { kind: "receipt", ref: item.ref },
      };
    });
    return collection(page.columns, items, {
      total: null,
      nextCursor: page.nextCursor,
      summary: "本页按批次匹配含失败记录的作业 · i 查看失败 ID",
      empty: page.nextCursor ? "本页未匹配，按 → 继续查看" : "本页没有关联的失败作业",
    });
  });
}

export function failures(
  projectId?: string,
  batchId?: string,
  dismissed = false,
  search = "",
): Route {
  if (batchId !== undefined) return batchFailures(uuid(projectId), batchId);
  const local = Boolean(projectId || search);
  const route = scoped(projectId, "预测失败项", async (read, cursor, actor) => {
    const { data, page } = await failedPage(read, cursor, limit, dismissed);
    const items: Row[] = [];
    for (const fp of data.items) {
      const pid = uuid(fp.project_id);
      if (projectId && pid !== projectId) continue;
      const diagnostic = safe(fp.message?.split(/[\r\n]/, 1)[0]?.slice(0, 400));
      if (
        !matches(search, [
          fp.project_name,
          fp.task_display_id,
          fp.error_type,
          diagnostic,
          fp.backend_name,
          fp.model_version,
        ])
      )
        continue;
      const id = uuid(fp.id),
        taskId = fp.task_id === null ? null : uuid(fp.task_id);
      check(dismissed || !fp.dismissed_at);
      const status = fp.dismissed_at ? "已隐藏" : "待处理";
      const actions = failedPredictionActions(fp, actor);
      items.push({
        id,
        values: {
          name: safe(fp.project_name ?? pid),
          error: safe(fp.error_type),
          status,
          task: safe(fp.task_display_id ?? taskId),
          model: safe(fp.backend_name),
          created: safe(fp.created_at),
        },
        facts: facts("失败预测", {
          错误类型: fp.error_type,
          诊断摘要: diagnostic,
          失败时间: fp.created_at,
          "失败记录 ID": id,
          项目: fp.project_name,
          "项目 ID": pid,
          任务编号: fp.task_display_id,
          "任务 ID": taskId,
          模型服务: fp.backend_name,
          "服务 ID": fp.ml_backend_id,
          模型版本: fp.model_version,
          重试次数: count(fp.retry_count),
          上次重试: fp.last_retry_at,
          处理状态: status,
          隐藏时间: fp.dismissed_at,
        }),
        link: taskId
          ? { kind: "task", taskId, projectId: pid }
          : { kind: "preannotation", projectId: pid },
        ...(actions.length ? { actions } : {}),
      });
    }
    const choices = [
      {
        label: dismissed ? "仅待处理" : "包含已隐藏",
        link: failures(projectId, undefined, !dismissed, search),
      },
      { label: "预测导入记录", link: predictionJobs("prediction", projectId, "", "", true) },
    ];
    return collection(
      [
        ["name", "项目"],
        ["error", "错误类型"],
        ["status", "处理"],
        ["task", "任务"],
        ["model", "模型服务"],
        ["created", "失败时间"],
      ],
      items,
      {
        ...page,
        total: local ? null : page.total,
        choices,
        summary: `${dismissed ? "含已隐藏" : "仅待处理"}${local ? " · 在每页可见记录内匹配" : ""} · i 查看诊断`,
        empty: local ? `本页没有匹配项${page.nextCursor ? "，按 → 继续查看" : ""}` : "暂无失败记录",
      },
    );
  });
  return {
    ...route,
    search: {
      label: "在各页内匹配项目、任务、错误或模型",
      scope: "page",
      value: search,
      apply: (value) => failures(projectId, undefined, dismissed, value.trim()),
    },
  };
}
