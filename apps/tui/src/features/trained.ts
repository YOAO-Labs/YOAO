import type { ModelDecisionPage, ModelReleaseOut, TrainedModelOut } from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import { frameworkChoices } from "./frameworks.ts";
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
import { fact, labelOf, section, sections } from "./project-fields.ts";
import {
  candidateDetail,
  comparison,
  deployment,
  evidence,
  modelSpec,
  score,
  services,
  validateCandidate,
} from "./trained-evidence.ts";
export { lineage } from "./trained-lineage.ts";

type Task = NonNullable<ModelReleaseOut["task"]>;
type Page<T> = { items: T[]; total: number | null; has_more: boolean; next_cursor: string | null };
const tasks = { detect: "目标检测", segment: "实例分割" };
const dispositions = {
  active: "普通候选",
  research: "待进一步评估",
  declined: "暂不采用",
  archived: "已归档",
};
const archives = {
  exclude: "未归档及默认模型",
  include: "全部模型（含归档）",
  only: "仅已归档模型",
};
const inputs = { q: "模型名称", created_from: "创建日期下界", created_to: "创建日期上界" };
type Filters = Partial<Record<keyof typeof inputs, string>> & {
  task?: Task;
  archive: keyof typeof archives;
  framework?: string;
};

function candidate(model: TrainedModelOut) {
  const disposition =
    model.disposition == null ? "未标记" : labelOf(dispositions, model.disposition);
  const task = labelOf(tasks, model.task ?? "");
  const status = model.is_current_release ? `默认预标 · ${disposition}` : disposition;
  const fields = facts("候选模型", {
    名称: model.name,
    模型ID: model.id,
    项目ID: model.project_id,
    类型: task,
    媒体: model.media_type,
    当前标记: disposition,
    最新决策序号: model.decision_sequence,
    已归档: model.archived,
    当前默认预标: model.is_current_release,
    型号: modelSpec(model),
    框架: model.framework,
    训练版本: model.framework_version,
    类别数: model.classes.length,
    [model.task === "segment" ? "掩码 mAP50-95" : "框 mAP50-95"]: score(model),
    实验ID: model.run_id,
    执行尝试ID: model.attempt_id,
    创建时间: model.created_at,
  });
  return { status, task, fields };
}

export function trainedModels(projectId: string): Route {
  return candidates(projectId, { archive: "exclude" });
}

function candidates(
  projectId: string,
  filters: Filters,
  compareId?: string,
  input: keyof typeof inputs = "q",
): Route {
  const title = compareId ? "选择对比候选" : "候选模型";
  return {
    ...learningPage(
      projectId,
      input === "q" ? title : `${title} · 按 / 输入${inputs[input]}`,
      async (read, cursor) => {
        const page = (await read(
          `/projects/${projectId}/trained-models` + query({ ...filters, limit, cursor }),
        )) as Page<TrainedModelOut>;
        const paging = pageInfo(page, cursor);
        const { task, archive, framework, created_from, created_to, q } = filters;
        const rows = page.items.map((model): Row => {
          validateCandidate(model, projectId);
          check(
            (!task || model.task === task) && (!framework || model.framework === framework),
            "候选模型与筛选范围不符",
          );
          const info = candidate(model);
          const base = model.id === compareId;
          return {
            id: model.id,
            values: {
              name: safe(model.name),
              status: base ? "对比基准" : info.status,
              task: info.task,
              score: score(model),
              framework: safe(model.framework),
              spec: modelSpec(model),
              classes: model.classes.length,
              created: safe(model.created_at),
            },
            facts: info.fields,
            link:
              compareId && !base
                ? comparison(projectId, compareId, model.id)
                : { kind: "trained", projectId, id: model.id },
          };
        });
        const choices: Choice[] = [
          {
            label: "清除筛选",
            link: candidates(
              projectId,
              { archive: "exclude", task: compareId ? task : undefined },
              compareId,
            ),
          },
          ...(["exclude", "include", "only"] as const).map((value) => ({
            label: archives[value],
            link: candidates(projectId, { ...filters, archive: value }, compareId),
          })),
        ];
        if (!compareId) {
          for (const value of [undefined, "detect", "segment"] as const) {
            choices.push({
              label: value ? tasks[value] : "全部任务",
              link: candidates(projectId, { ...filters, task: value }),
            });
          }
        }
        choices.push(
          ...frameworkChoices(
            projectId,
            page.items.map((model) => model.framework),
            (value) => candidates(projectId, { ...filters, framework: value }, compareId),
          ),
        );
        for (const field of ["q", "created_from", "created_to"] as const) {
          choices.push({
            label: `按 / 输入${inputs[field]}`,
            hint: safe(filters[field]),
            link: candidates(projectId, filters, compareId, field),
          });
        }
        const summary = [
          archives[archive],
          task ? tasks[task] : "全部任务",
          framework,
          q && `名称：${safe(q)}`,
          (created_from || created_to) &&
            `UTC ${created_from ?? "不限"} 至 ${created_to ?? "不限"}`,
          compareId && `基准：${compareId}`,
        ]
          .filter(Boolean)
          .join(" · ");
        return collection(
          [
            ["name", "模型名称"],
            ["status", "标记与发布"],
            ["task", "类型"],
            ["score", task === "segment" ? "掩码 mAP50-95" : "mAP50-95"],
            ["framework", "框架"],
            ["spec", "型号"],
            ["classes", "类别数"],
            ["created", "创建时间"],
          ],
          rows,
          { ...paging, choices, summary, empty: "当前筛选范围没有候选模型" },
        );
      },
    ),
    search: {
      label: input === "q" ? "搜索模型名称" : `${inputs[input]}（UTC，含当天，YYYY-MM-DD）`,
      value: filters[input] ? safe(filters[input]) : "",
      apply(text) {
        const value = text.trim();
        if (input === "q")
          check(value.length <= 120 || Array.from(value).length <= 120, "模型名称最多 120 个字符");
        else if (value)
          check(
            /^\d{4}-\d{2}-\d{2}$/.test(value) &&
              Number.isFinite(Date.parse(value)) &&
              new Date(value).toISOString().startsWith(value),
            "请输入有效日期（YYYY-MM-DD）",
          );
        const next = { ...filters, [input]: value || undefined };
        check(
          !next.created_from || !next.created_to || next.created_from <= next.created_to,
          "开始日期不能晚于结束日期",
        );
        return candidates(projectId, next, compareId);
      },
    },
  };
}

function decisions(projectId: string, id: string) {
  return learningPage(projectId, "标记与备注历史", async (read, cursor) => {
    check(
      cursor === null || (/^[1-9]\d*$/.test(cursor) && Number.isSafeInteger(Number(cursor))),
      "决策分页序号无效",
    );
    const page = (await read(
      `/projects/${projectId}/trained-models/${uuid(id)}/decisions` +
        query({ limit, before: cursor }),
    )) as ModelDecisionPage;
    check(Array.isArray(page.items));
    let before = cursor === null ? Infinity : Number(cursor);
    const items = page.items.map((item): Row => {
      check(
        item.project_id === projectId && item.model_version_id === id,
        "标记或备注与当前模型不符",
      );
      check(count(item.sequence) > 0 && item.sequence < before, "决策序号与当前页不符");
      before = item.sequence;
      const status = labelOf(dispositions, item.disposition);
      return {
        id: uuid(item.id),
        values: {
          status,
          note: safe(item.note),
          creator: safe(item.creator_label),
          sequence: item.sequence,
          created: safe(item.created_at),
        },
        facts: facts("模型决策", {
          标记: status,
          备注: item.note,
          序号: item.sequence,
          记录人: item.creator_label,
          记录人ID: item.creator_id,
          记录时间: item.created_at,
          记录ID: item.id,
          模型ID: id,
        }),
      };
    });
    check(page.next_before == null || page.next_before === before, "决策分页序号与末条记录不符");
    return collection(
      [
        ["status", "标记"],
        ["note", "备注"],
        ["creator", "记录人"],
        ["sequence", "序号"],
        ["created", "记录时间"],
      ],
      items,
      {
        total: null,
        nextCursor: page.next_before == null ? null : String(page.next_before),
        summary: `${id} · 标记不改变默认预标选择`,
        empty: "还没有模型标记或备注",
      },
    );
  });
}

export function trainedModel(projectId: string, id: string): Route {
  return learningPage(projectId, "候选模型详情", async (read) => {
    const { model, deployments } = await candidateDetail(read, projectId, id);
    const { task, status, fields } = candidate(model);
    const rows = [
      section("model", safe(model.name), `${task} · ${status}`, fields),
      section(
        "decisions",
        "标记与备注",
        status,
        [fact("当前标记与发布", status), fact("最新决策序号", model.decision_sequence)],
        decisions(projectId, id),
      ),
      section("lineage", "来源与使用", "追溯冻结数据、评估、发布与预标注", [fact("模型 ID", id)], {
        kind: "lineage",
        nodeKind: "model",
        projectId,
        id,
      }),
      section("run", "训练实验", model.run_id, [fact("实验 ID", model.run_id)], {
        kind: "run",
        projectId,
        id: model.run_id,
      }),
      section(
        "attempt",
        "来源执行尝试",
        model.attempt_id,
        [fact("执行尝试 ID", model.attempt_id)],
        { kind: "lineage", nodeKind: "attempt", projectId, id: model.attempt_id },
      ),
      ...evidence(model),
    ];
    if (model.task === "detect" || model.task === "segment") {
      rows.push(
        section(
          "compare",
          "对比另一候选",
          `选择${task}模型`,
          [fact("基准模型 ID", id)],
          candidates(projectId, { task: model.task, archive: "exclude" }, id),
        ),
        section(
          "releases",
          "发布与回退记录",
          `${task} · 项目默认预标`,
          [fact("当前模型是默认预标", model.is_current_release)],
          releases(projectId, model.task),
        ),
      );
    }
    rows.push(
      section(
        "services",
        "加载与试用前提",
        "项目启用、认证和连接状态",
        [fact("部署检查数", deployments.length)],
        services(projectId),
      ),
    );
    for (const item of deployments) rows.push(deployment(projectId, model, item));
    return sections(
      rows,
      `${safe(model.name)} · ${deployments.length ? `${deployments.length} 条部署检查，按 i 查看试用记录` : "暂无部署检查"}`,
    );
  });
}

type Releases = Page<ModelReleaseOut> & {
  task: Task;
  generation: number;
  current_release_id: string | null;
  current: ModelReleaseOut | null;
};

function validateRelease(item: ModelReleaseOut, projectId: string, task: Task) {
  check(item.project_id === projectId && item.task === task, "发布记录与当前项目或任务不符");
  uuid(item.id);
  check(count(item.generation) > 0);
  check(
    (item.model_version_id === null) === (item.deployment_id === null),
    "发布模型与部署身份不完整",
  );
  if (item.model_version_id !== null) uuid(item.model_version_id);
  if (item.deployment_id !== null) uuid(item.deployment_id);
  if (item.previous_release_id !== null) uuid(item.previous_release_id);
  if (item.rollback_from_id !== null) uuid(item.rollback_from_id);
}

export function releases(projectId: string, task: Task = "detect"): Route {
  return learningPage(projectId, `发布与回退 · ${tasks[task]}`, async (read, cursor) => {
    const page = (await read(
      `/projects/${projectId}/model-releases` + query({ task, limit, cursor }),
    )) as Releases;
    const paging = pageInfo(page, cursor);
    check(page.task === task, "返回的默认预标任务类型不符");
    const current = page.current;
    const choices: Choice[] = (["detect", "segment"] as const).map((value) => ({
      label: tasks[value],
      link: releases(projectId, value),
    }));
    if (current) {
      validateRelease(current, projectId, task);
      check(
        current.id === page.current_release_id && current.generation === page.generation,
        "当前默认选择与发布记录不符",
      );
      choices.push({
        label: "当前发布谱系",
        hint: current.id,
        link: { kind: "lineage", projectId, nodeKind: "release", id: current.id },
      });
      if (current.model_version_id)
        choices.push({
          label: "当前默认预标模型",
          hint: current.model_version_id,
          link: { kind: "trained", projectId, id: current.model_version_id },
        });
    }
    const rows = page.items.map((item): Row => {
      validateRelease(item, projectId, task);
      const selected = item.id === page.current_release_id;
      const action = item.rollback_from_id
        ? "回退"
        : item.model_version_id
          ? "发布"
          : "停用默认预标";
      const status = selected ? `当前选择 · ${action}` : action;
      return {
        id: item.id,
        values: {
          generation: item.generation,
          status,
          model: safe(item.model_version_id),
          created: safe(item.created_at),
        },
        facts: [
          ...facts("发布记录", {
            任务: tasks[task],
            代次: item.generation,
            操作: action,
            当前选择: selected,
            发布ID: item.id,
            候选ID: item.model_version_id,
            部署ID: item.deployment_id,
            上次发布ID: item.previous_release_id,
            回退目标ID: item.rollback_from_id,
            创建时间: item.created_at,
          }),
          ...facts("发布时的身份", {
            推理实例ID: item.snapshot.registry_id,
            框架: item.snapshot.framework,
            训练版本: item.snapshot.framework_version,
            "权重 SHA-256": item.snapshot.sha256,
            类别绑定摘要: item.snapshot.binding_digest,
            引用摘要: item.snapshot.reference_digest,
          }),
        ],
        link: { kind: "lineage", projectId, nodeKind: "release", id: item.id },
      };
    });
    const selected = current
      ? (current.model_version_id ?? "默认预标已停用")
      : page.current_release_id
        ? `当前记录不可用 · ${uuid(page.current_release_id)}`
        : "未设置默认预标";
    return collection(
      [
        ["generation", "代次"],
        ["status", "操作"],
        ["model", "模型 ID"],
        ["created", "创建时间"],
      ],
      rows,
      {
        ...paging,
        choices,
        summary: `当前代次 ${count(page.generation)} · ${selected}`,
        empty: "该任务尚无发布或回退记录",
      },
    );
  });
}
