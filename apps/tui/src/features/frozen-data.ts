import type {
  ProjectTaskDatasetOut,
  ProjectTaskDatasetPage,
  TrainingDatasetContractProfile,
  TrainingDatasetPage,
  TrainingDatasetSummary,
  UnrecognizedTrainingDatasetVersionPage,
} from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import { bytes } from "./data-chain.ts";
import { version } from "./dataset-projects.ts";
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
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import { capabilities, comparison, insights } from "./frozen-insights.ts";
import { classes, samples } from "./frozen-samples.ts";
import { labelOf, section, sections } from "./project-fields.ts";

type Task = ProjectTaskDatasetOut["task"];
const tasks: Record<Task, string> = {
  detect: "目标检测",
  segment: "实例分割",
  classify: "图像分类",
  pose: "姿态估计",
  obb: "旋转框检测",
};
const states = {
  pending: "等待构建",
  running: "构建中",
  ready: "已就绪",
  failed: "构建失败",
  cancelled: "已取消",
};

export function trainingData(projectId: string): Route {
  return learningPage(projectId, "训练数据", async (read) => {
    const page = (await read(`/projects/${projectId}/task-datasets`)) as ProjectTaskDatasetPage;
    check(Array.isArray(page?.items));
    const pending = count(page.pending_membership_count);
    const unknown = count(page.unrecognized_version_count);
    const rows = [
      section(
        "versions",
        "全部冻结版本",
        "按名称、任务、状态和创建日期筛选",
        facts("项目", {
          待关联序号: pending,
          未识别版本: unknown,
        }),
        versions(projectId),
      ),
    ];
    for (const item of page.items) {
      const { task, latest_ready_version: latest, status_counts: statesByTask } = item;
      check(item.project_id === projectId && Object.hasOwn(tasks, task), "任务数据集与项目不符");
      const streamId = item.id == null ? undefined : uuid(item.id);
      rows.push(
        section(
          task,
          tasks[task],
          `${count(item.version_count)} 个版本 · 已就绪 ${count(statesByTask.ready)} 个`,
          [
            ...facts("任务数据集", {
              任务: tasks[task],
              "任务数据集 ID": streamId,
              版本数: item.version_count,
              待关联序号: count(item.pending_membership_count),
            }),
            ...Object.entries(states).flatMap(([key, name]) =>
              facts("构建状态", { [name]: statesByTask[key] }),
            ),
            ...capabilities(item.capabilities),
          ],
          versions(projectId, { task, task_dataset_id: streamId }),
        ),
      );
      if (latest) {
        check(
          latest.project_id === projectId &&
            latest.task === task &&
            latest.status === "ready" &&
            (latest.task_dataset_id == null || latest.task_dataset_id === streamId),
          "最近就绪版本与任务数据集不符",
        );
        rows.push(
          section(
            `latest:${task}`,
            `${tasks[task]} · 最近就绪`,
            safe(latest.name),
            versionFacts(latest),
            { kind: "version", projectId, id: uuid(latest.id) },
          ),
        );
      }
    }
    if (unknown)
      rows.push(
        section(
          "unrecognized",
          "未识别的历史版本",
          `${unknown} 个版本未归入任务数据集`,
          facts("历史版本", { 未识别版本: unknown }),
          unrecognized(projectId),
        ),
      );
    return sections(
      rows,
      `${page.items.length} 类任务 · ${pending} 个版本待关联序号 · ${unknown} 个未识别 · i 查看任务能力`,
    );
  });
}

function unrecognized(projectId: string): Route {
  return learningPage(projectId, "未识别的历史版本", async (read, cursor) => {
    const page = (await read(
      `/projects/${projectId}/task-datasets/unrecognized-versions${query({ limit, cursor, include_total: cursor === null })}`,
    )) as UnrecognizedTrainingDatasetVersionPage;
    const paging = pageInfo(page, cursor);
    return collection(
      [
        ["name", "版本"],
        ["status", "状态"],
        ["reason", "未识别原因"],
        ["time", "创建时间"],
      ],
      page.items.map((v): Row => {
        const status = labelOf(states, v.status);
        const reason = safe(v.reason);
        return {
          id: uuid(v.id),
          values: { name: safe(v.name), status, reason, time: safe(v.created_at) },
          facts: facts("历史版本", {
            名称: v.name,
            状态: status,
            原始任务: v.raw_task ?? "任务缺失或非字符串",
            原因: reason,
            错误码: v.error_code,
            创建时间: v.created_at,
            "版本 ID": v.id,
          }),
          link: { kind: "version", projectId, id: v.id },
        };
      }),
      { ...paging, summary: "未分配任务序号，不改变原始冻结数据", empty: "没有未识别的历史版本" },
    );
  });
}

const inputs = { q: "版本名称", created_from: "创建起始日", created_to: "创建截止日" };
type Filters = Partial<Record<keyof typeof inputs, string>> & {
  task?: Task;
  task_dataset_id?: string;
  status?: string;
};
type Target = { id: string; profile: TrainingDatasetContractProfile };

function versionSize(v: TrainingDatasetSummary) {
  const n = v.summary?.samples ?? v.summary?.eligible;
  return typeof n === "number" ? count(n) : null;
}

function versionFacts(v: TrainingDatasetSummary) {
  check(count(v.progress_pct) <= 100);
  return facts("冻结版本", {
    名称: v.name,
    序号: v.version_ordinal,
    任务: v.task ? labelOf(tasks, v.task) : "未识别",
    状态: labelOf(states, v.status),
    进度: `${v.progress_pct}%`,
    样本数: versionSize(v),
    类别数: v.class_count,
    训练包: bytes(v.size_bytes),
    字节数: v.size_bytes,
    创建时间: v.created_at,
    完成时间: v.completed_at,
    错误码: v.error_code,
    原因: v.error_message,
    "版本 ID": v.id,
    "任务数据集 ID": v.task_dataset_id,
    格式: v.format,
    几何: v.contract_profile?.geometry,
    训练桥接: v.contract_profile?.bridge,
  });
}

function blocked(target: Target, v: TrainingDatasetSummary) {
  if (v.id === target.id) return "当前版本不能作为自身基线";
  const a = target.profile,
    b = v.contract_profile;
  if (!b) return "冻结契约资料不完整";
  if (b.media_type !== "image") return "仅支持图片输出";
  if (
    a.task !== b.task ||
    a.format !== b.format ||
    a.geometry !== b.geometry ||
    a.bridge !== b.bridge
  )
    return "任务、格式、几何或训练桥接不兼容";
}

function versions(
  projectId: string,
  filters: Filters = {},
  field: keyof typeof inputs = "q",
  target?: Target,
): Route {
  const { task, status, q, created_from, created_to, task_dataset_id } = filters;
  const title = target ? "选择比较基线" : "冻结版本";
  return {
    ...learningPage(projectId, title, async (read, cursor) => {
      check(!q || q.length <= 120 || Array.from(q).length <= 120, "版本名称最多 120 个字符");
      for (const date of [created_from, created_to]) {
        if (!date) continue;
        check(
          /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date) &&
            Number.isFinite(Date.parse(date)) &&
            new Date(date).toISOString().startsWith(date),
          "请按 YYYY-MM-DD 输入有效日期",
        );
      }
      check(!created_from || !created_to || created_from <= created_to, "创建起始日不能晚于截止日");
      const page = (await read(
        `/projects/${projectId}/training-datasets${query({ ...filters, limit, cursor, include_total: cursor === null })}`,
      )) as TrainingDatasetPage;
      const paging = pageInfo(page, cursor);
      const rows = page.items.map((v): Row => {
        check(
          v.project_id === projectId &&
            (!task || v.task === task) &&
            (!status || v.status === status) &&
            (!task_dataset_id ||
              v.task_dataset_id == null ||
              task_dataset_id === v.task_dataset_id),
          "冻结版本与项目或筛选范围不符",
        );
        const id = uuid(v.id);
        const reason = target && blocked(target, v);
        const fields = versionFacts(v);
        if (reason) fields.push(...facts("比较", { 基线不可用: reason }));
        return {
          id,
          values: {
            name: safe(v.name),
            status: target ? (reason ?? "可比较") : labelOf(states, v.status),
            task: v.task ? labelOf(tasks, v.task) : "未识别",
            samples: safe(versionSize(v)),
            classes: safe(v.class_count),
            size: bytes(v.size_bytes),
            created: safe(v.created_at),
          },
          facts: fields,
          link: !target
            ? { kind: "version", projectId, id }
            : reason
              ? undefined
              : comparison(projectId, target.id, id),
        };
      });
      const choices: Choice[] = [
        {
          label: "清空筛选",
          link: versions(projectId, target ? { task, status } : {}, "q", target),
        },
        ...(["q", "created_from", "created_to"] as const).map((key) => ({
          label: `/ 输入${inputs[key]}`,
          hint: filters[key] ? safe(filters[key]) : undefined,
          link: versions(projectId, filters, key, target),
        })),
      ];
      if (!target) {
        choices.push({
          label: "全部状态",
          link: versions(projectId, { ...filters, status: undefined }, field),
        });
        for (const [key, label] of Object.entries(states))
          choices.push({ label, link: versions(projectId, { ...filters, status: key }, field) });
        choices.push({
          label: "全部任务",
          link: versions(
            projectId,
            { ...filters, task: undefined, task_dataset_id: undefined },
            field,
          ),
        });
        for (const key of Object.keys(tasks) as Task[])
          choices.push({
            label: tasks[key],
            link: versions(
              projectId,
              {
                ...filters,
                task: key,
                task_dataset_id: key === task ? task_dataset_id : undefined,
              },
              field,
            ),
          });
      }
      const summary = [
        task && tasks[task],
        status && labelOf(states, status),
        q && `名称：${safe(q)}`,
        (created_from || created_to) && `UTC ${created_from ?? "不限"} 至 ${created_to ?? "不限"}`,
        `/ 输入${inputs[field]}`,
      ]
        .filter(Boolean)
        .join(" · ");
      return collection(
        [
          ["name", "版本"],
          ["status", target ? "基线资格" : "状态"],
          ["task", "任务"],
          ["samples", "样本"],
          ["classes", "类别"],
          ["size", "训练包"],
          ["created", "创建时间"],
        ],
        rows,
        { ...paging, choices, summary, empty: "没有符合条件的版本，按 f 调整筛选" },
      );
    }),
    search: {
      label: inputs[field] + (field === "q" ? "" : "（UTC，YYYY-MM-DD）"),
      value: filters[field] ?? "",
      apply: (text) =>
        versions(projectId, { ...filters, [field]: text.trim() || undefined }, field, target),
    },
  };
}

export function frozenData(projectId: string, id: string): Route {
  const summary = version(projectId, uuid(id));
  return learningPage(projectId, summary.title, async (read, cursor, actor, access) => {
    let v: TrainingDatasetSummary | undefined;
    const page = await summary.load(
      async (path) => {
        v = (await read(path)) as TrainingDatasetSummary;
        return v;
      },
      cursor,
      actor,
      access,
    );
    check(v);
    const rows: Row[] = [];
    const choices: Choice[] = [];
    function add(key: string, label: string, value: string, link?: Link) {
      const group = link ? "关联" : "快照";
      rows.push({
        id: key,
        values: { group, label, value },
        facts: facts(group, { [label]: value, "当前版本 ID": id }),
        link,
      });
      if (link) choices.push({ label, link });
    }
    const profile = v.contract_profile;
    if (v.status === "ready") {
      add("insights", "数据洞察", "划分、统计与冻结证据", insights(projectId, id));
      add("classes", "类别分布", "查看训练集和验证集", classes(projectId, id));
      add("samples", "冻结样本", "查看包内成员或排除记录", samples(projectId, id));
      if (profile && v.task && profile.task === v.task && profile.media_type === "image") {
        add(
          "compare",
          "版本比较",
          "选择同任务的已就绪基线",
          versions(projectId, { task: v.task, status: "ready" }, "q", { id, profile }),
        );
      } else add("compare", "版本比较", "缺少可比较的图片训练契约");
    } else page.summary = `${page.summary} · 版本就绪后可查看数据洞察`;
    add("lineage", "版本谱系", "查看关联实验与数据版本", {
      kind: "lineage",
      projectId,
      nodeKind: "dataset",
      id,
    });
    if (v.parent_id != null)
      add("parent", "父版本", uuid(v.parent_id), { kind: "version", projectId, id: v.parent_id });
    add("size", "样本数", safe(versionSize(v)));
    add("geometry", "几何", safe(profile?.geometry));
    add("bridge", "训练桥接", safe(profile?.bridge));
    page.items.unshift(...rows);
    return { ...page, total: page.items.length, choices };
  });
}
