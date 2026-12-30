import type { TrainingRunDetail, TrainingRunOut } from "@yoao/api-types";
import { learningPage, parameters } from "./ai-access.ts";
import { trainingRunActions } from "./ai-writes.ts";
import {
  check,
  collection,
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
import { frameworkChoices } from "./frameworks.ts";
import { curves, differences, scores } from "./experiment-comparison.ts";
import {
  attemptFacts,
  checkRun,
  description,
  executionInputs,
  frozen,
  readExecution,
  readRun,
  record,
  states,
  tasks,
  type Selection,
} from "./experiment-data.ts";
import { evaluation, events, logs, recovery, telemetry } from "./experiment-observations.ts";
import { fact, labelOf, section, sections } from "./project-fields.ts";

type Filters = {
  q?: string;
  task?: string;
  status?: string;
  framework?: string;
  created_from?: string;
  created_to?: string;
};
type RunList = {
  items: TrainingRunOut[];
  has_more: boolean;
  next_cursor: string | null;
  total: number | null;
};

export function experiments(projectId: string): Route {
  return list(projectId, {});
}

export function comparison(projectId: string): Route {
  return list(projectId, {}, []);
}

function dates(text: string) {
  const [from, to, ...extra] = text.trim().split("..");
  const valid = (date: string) =>
    !date ||
    (/^\d{4}-\d{2}-\d{2}$/.test(date) &&
      !date.startsWith("0000") &&
      Number.isFinite(Date.parse(date)) &&
      new Date(date).toISOString().slice(0, 10) === date);
  check(
    !extra.length && valid(from) && (to === undefined || valid(to)),
    "日期格式为 YYYY-MM-DD..YYYY-MM-DD，可省略一端",
  );
  check(!to || !from || from <= to, "创建日期的起始日不能晚于结束日");
  return { created_from: from, created_to: to ?? from };
}

function list(projectId: string, filters: Filters, picks?: Selection[], byDate = false): Route {
  const range =
    filters.created_from || filters.created_to
      ? `${filters.created_from ?? ""}..${filters.created_to ?? ""}`
      : "";
  return {
    ...learningPage(projectId, picks ? "实验对比 · 选择实验" : "训练实验", async (read, cursor) => {
      check((filters.q?.length ?? 0) <= 120, "名称或基础权重最多 120 个字符");
      const page = (await read(
        `/projects/${projectId}/training-runs${query({ limit, cursor, ...filters })}`,
      )) as RunList;
      const pagination = pageInfo(page, cursor);
      const items = page.items.map((run): Row => {
        checkRun(run, projectId);
        const item = description(run);
        let link: Link | undefined = { kind: "run", projectId, id: run.id };
        if (picks) {
          const picked = picks.find((p) => p.runId === run.id);
          if (picked) item.values.name = `已选 · ${item.values.name}`;
          link = run.current_attempt_id ? chooseAttempt(projectId, run.id, picks) : undefined;
        }
        return { id: run.id, ...item, link };
      });
      const choices: Choice[] = [];
      if (picks) {
        if (picks.length >= 2)
          choices.push({ label: "查看已选对比", link: results(projectId, picks) });
        if (picks.length) choices.push({ label: "清空已选实验", link: comparison(projectId) });
      } else choices.push({ label: "实验对比", link: comparison(projectId) });
      choices.push(
        { label: "重置筛选", link: list(projectId, {}, picks) },
        {
          label: byDate ? "/ 搜索名称或基础权重" : "/ 按创建日期查询（UTC）",
          link: list(projectId, filters, picks, !byDate),
        },
      );
      for (const [key, options] of Object.entries({
        task: { "": "全部任务", ...tasks },
        status: { "": "全部状态", ...states },
      })) {
        for (const [value, label] of Object.entries(options))
          choices.push({
            label,
            link: list(projectId, { ...filters, [key]: value }, picks, byDate),
          });
      }
      choices.push(
        ...frameworkChoices(
          projectId,
          page.items.map((run) => run.config.framework),
          (framework) => list(projectId, { ...filters, framework }, picks, byDate),
        ),
      );
      const summary = [
        picks && `已选 ${picks.length}/4 · 回车选择执行`,
        byDate && "/ 输入 UTC 日期范围",
        filters.q && `搜索「${safe(filters.q)}」`,
        filters.task && labelOf(tasks, filters.task),
        filters.framework,
        filters.status && labelOf(states, filters.status),
        range && `UTC ${range}`,
      ]
        .filter(Boolean)
        .join(" · ");
      return collection(
        [
          ["name", "实验名称"],
          ["status", "状态"],
          ["progress", "上报 / 计划"],
          ["task", "任务"],
          ["framework", "训练框架"],
          ["base", "基础权重"],
          ["created_at", "创建时间"],
        ],
        items,
        {
          ...pagination,
          summary: summary || "按创建时间倒序 · f 筛选或对比",
          choices,
          empty: "没有符合条件的实验，按 f 调整筛选",
        },
      );
    }),
    search: {
      label: byDate ? "创建日期 UTC · YYYY-MM-DD..YYYY-MM-DD，可省略一端" : "实验名称或基础权重",
      value: byDate ? range : (filters.q ?? ""),
      apply: (text) =>
        list(
          projectId,
          { ...filters, ...(byDate ? dates(text) : { q: text.trim() }) },
          picks,
          byDate,
        ),
    },
  };
}

function chooseAttempt(projectId: string, runId: string, picks: Selection[]): Route {
  return learningPage(projectId, "实验对比 · 选择执行", async (read) => {
    const { run, attempts } = await readRun(read, projectId, runId);
    const rows = attempts.map((a): Row => {
      const next = picks.slice();
      const index = next.findIndex((p) => p.runId === runId);
      next[index < 0 ? next.length : index] = { runId, attemptId: a.id };
      return {
        id: a.id,
        values: {
          name: `第 ${a.ordinal} 次${run.current_attempt_id === a.id ? " · 当前" : ""}`,
          status: labelOf(states, a.status),
          created_at: safe(a.started_at),
        },
        facts: attemptFacts(a),
        link: next.length >= 2 ? results(projectId, next) : list(projectId, {}, next),
      };
    });
    return collection(
      [
        ["name", "执行记录"],
        ["status", "状态"],
        ["created_at", "开始时间"],
      ],
      rows,
      { summary: `${safe(run.name)} · 比较所选执行，不随新执行切换`, empty: "此实验暂无执行记录" },
    );
  });
}

function results(projectId: string, picks: Selection[]): Route {
  return learningPage(projectId, "实验对比", async (read) => {
    const data = await Promise.all(picks.map((p) => readExecution(read, projectId, p)));
    const rows = [
      section(
        "scores",
        "指标结果",
        "最佳权重、最近轮次与口径分组",
        [fact("比较原则", "只有评估身份和对应指标口径兼容的结果才参与组内排名")],
        scores(projectId, picks),
      ),
      section(
        "inputs",
        "冻结输入差异",
        "实际参数、来源与运行环境",
        [fact("比较原则", "读取实验冻结的值，不使用当前参数定义补算")],
        differences(projectId, picks),
      ),
      section(
        "curves",
        "逐轮曲线",
        "原始指标与指数平滑",
        [fact("比较原则", "保留缺失值，不补零；不兼容的曲线分组展示")],
        curves(projectId, picks),
      ),
    ];
    const choices: Choice[] = [];
    if (picks.length < 4)
      rows.push(
        section(
          "add",
          "继续选择实验",
          `已选 ${picks.length}/4`,
          [fact("上限", "4 个不同实验")],
          list(projectId, {}, picks),
        ),
      );
    data.forEach(({ run, attempt }, i) => {
      const name = `${"ABCD"[i]} · ${safe(run.name)} #${attempt.ordinal}`;
      rows.push(
        section(
          run.id,
          name,
          labelOf(states, attempt.status),
          attemptFacts(attempt),
          attemptPage(projectId, picks[i]),
        ),
      );
      choices.push({ label: `切换执行 · ${name}`, link: chooseAttempt(projectId, run.id, picks) });
      const reduced = picks.filter((p) => p.runId !== run.id);
      choices.push({
        label: `移除 · ${name}`,
        link: reduced.length >= 2 ? results(projectId, reduced) : list(projectId, {}, reduced),
      });
    });
    return { ...sections(rows, "f 切换或移除执行 · 选择实验行查看评估与日志"), choices };
  });
}

function configPage(projectId: string, runId: string) {
  return learningPage(projectId, "训练配置 · 冻结值", async (read) => {
    const { run } = await readRun(read, projectId, runId);
    const rows: Row[] = frozen(run).map((field, index) => ({
      id: String(index),
      values: {
        label: field.label,
        value: field.value,
        group: field.group ?? "",
        source: field.origin ?? "",
      },
      facts: field.origin ? [field, fact("参数来源", field.origin)] : [field],
    }));
    if (run.config.configuration) {
      for (const field of [
        ...parameters("保存的训练参数", run.config.parameters),
        ...parameters("自行提交值", record(run.config.configuration).user_values),
      ])
        rows.push({
          id: String(rows.length),
          values: { label: field.label, value: field.value, group: field.group ?? "", source: "" },
          facts: [field],
        });
    }
    return collection(
      [
        ["label", "字段 / 参数"],
        ["value", "冻结值"],
        ["group", "分组"],
        ["source", "来源"],
      ],
      rows,
      {
        summary: run.config.configuration
          ? "以冻结的生效参数为准，未生效项单独标注"
          : "旧配置仅有已保存参数和固定选项，其他默认值未知",
      },
    );
  });
}

function modelLinks(data: TrainingRunDetail, attemptId?: string) {
  const rows: Row[] = [];
  for (const model of data.registered_models ?? []) {
    if (attemptId && model.attempt_id !== attemptId) continue;
    rows.push(
      section(
        `model:${model.id}`,
        "已注册模型",
        safe(model.name),
        facts("注册记录", { 模型名称: model.name, 模型版本: model.id, 来源执行: model.attempt_id }),
        { kind: "trained", projectId: data.run.project_id, id: model.id },
      ),
    );
  }
  return rows;
}

export function experiment(projectId: string, id: string): Route {
  return learningPage(projectId, "训练实验详情", async (read, _cursor, actor) => {
    const data = await readRun(read, projectId, id);
    const { run, attempts, registration_eligibility: eligibility } = data;
    const info = description(run);
    const rows: Row[] = [
      section(
        "run",
        info.values.name,
        `${info.values.status} · ${info.values.progress} 轮`,
        info.facts,
      ),
      section(
        "config",
        "训练配置与参数",
        `${info.values.framework} · ${info.values.base}`,
        [fact("配置摘要", run.config_digest)],
        configPage(projectId, id),
      ),
      section(
        "dataset",
        "训练数据版本",
        run.dataset_id,
        facts("冻结数据", {
          数据版本: run.dataset_id,
          训练包摘要: run.config.dataset_digest,
          验证集摘要: run.config.validation_digest,
        }),
        { kind: "version", projectId, id: run.dataset_id },
      ),
    ];
    for (const a of attempts) {
      const current = a.id === run.current_attempt_id;
      rows.push(
        section(
          a.id,
          `第 ${a.ordinal} 次执行${current ? " · 当前" : ""}`,
          `${labelOf(states, a.status)}${a.resume_from_id ? " · 续训" : ""} · ${safe(a.started_at)}`,
          attemptFacts(a),
          attemptPage(projectId, { runId: id, attemptId: a.id }),
        ),
      );
    }
    if (!attempts.length)
      rows.push(
        section("none", "执行记录", "暂无执行", [fact("当前执行ID", run.current_attempt_id)]),
      );
    if (run.origin) {
      const o = run.origin;
      const link: Link | undefined =
        o.kind === "recipe"
          ? { kind: "recipe", projectId, id: uuid(o.recipe_id) }
          : o.kind === "clone"
            ? { kind: "run", projectId, id: uuid(o.run_id) }
            : undefined;
      rows.push(
        section(
          "origin",
          "配置来源",
          safe(o.label),
          facts("配置来源", {
            类型: o.kind,
            名称: o.label,
            已修改参数: o.modified,
            摘要: o.digest,
            快照摘要: o.snapshot_digest,
            配方ID: o.recipe_id,
            修订ID: o.revision_id,
            修订号: o.ordinal,
            来源实验: o.run_id,
            来源执行: o.attempt_id,
            来源数据版本: o.source_dataset_id,
          }),
          link,
        ),
      );
      if (o.revision_id)
        rows.push(
          section(
            "revision",
            "来源配方修订",
            uuid(o.revision_id),
            [fact("修订ID", o.revision_id)],
            { kind: "lineage", projectId, nodeKind: "recipe_revision", id: uuid(o.revision_id) },
          ),
        );
    }
    const init = record(run.config.initialization);
    const modelId = run.initialization_model_id ?? init.model_version_id;
    if (modelId)
      rows.push(
        section(
          "initial",
          "初始化模型",
          safe(init.model_name),
          facts("仅权重初始化", {
            版本ID: modelId,
            来源实验: init.run_id,
            来源执行: init.attempt_id,
          }),
          { kind: "trained", projectId, id: uuid(modelId) },
        ),
      );
    if (run.study_id)
      rows.push(
        section("study", "参数搜索", uuid(run.study_id), [fact("搜索ID", run.study_id)], {
          kind: "study",
          projectId,
          id: run.study_id,
        }),
      );
    rows.push(
      section(
        "eligibility",
        "模型回流资格",
        eligibility ? (eligibility.qualified ? "符合条件" : "不符合条件") : "尚未确认",
        facts("回流资格", {
          符合条件: eligibility?.qualified,
          原因: eligibility?.reason,
          已注册模型数: data.registered_models?.length,
        }),
      ),
      ...modelLinks(data),
      section("lineage", "实验谱系", run.id, [fact("实验ID", run.id)], {
        kind: "lineage",
        projectId,
        nodeKind: "run",
        id,
      }),
    );
    if (run.async_job_id)
      rows.push(
        section("job", "关联作业", uuid(run.async_job_id), [fact("作业ID", run.async_job_id)], {
          kind: "job",
          id: run.async_job_id,
        }),
      );
    const actions = trainingRunActions(projectId, run, actor);
    return {
      ...sections(rows, `${info.values.name} · 选择执行查看指标、遥测、产物、评估与日志`),
      ...(actions.length ? { actions } : {}),
    };
  });
}

function attemptPage(projectId: string, pick: Selection): Route {
  return learningPage(projectId, "实验执行记录", async (read) => {
    const data = await readExecution(read, projectId, pick);
    const { run, attempt: a } = data;
    const context = facts("所选执行", { 实验: run.name, 执行序号: a.ordinal, 执行ID: a.id });
    const rows = [
      section("attempt", `第 ${a.ordinal} 次执行`, labelOf(states, a.status), [
        ...attemptFacts(a),
        ...executionInputs(data),
      ]),
    ];
    if (a.id === run.current_attempt_id && ["failed", "cancelled"].includes(run.status))
      rows.push(
        section(
          "recovery",
          "续训资格",
          "检查点、环境与限制原因",
          context,
          recovery(projectId, pick),
        ),
      );
    rows.push(
      section(
        "events",
        "事件与逐轮指标",
        "阶段、轮次和原始上报值",
        context,
        events(projectId, pick),
      ),
      section(
        "telemetry",
        "资源与耗时",
        "逐条遥测、采集时间与峰值",
        context,
        telemetry(projectId, pick),
      ),
      section("logs", "脱敏日志", "按序号读取", context, logs(projectId, pick)),
      section(
        "artifacts",
        "产物与记录",
        `${Object.keys(a.artifacts).length} 项 · 仅元数据`,
        context,
        artifacts(projectId, pick),
      ),
    );
    if (a.status === "succeeded")
      rows.push(
        section(
          "evaluation",
          "最终评估",
          "最佳权重与分类别指标",
          context,
          evaluation(projectId, pick),
        ),
      );
    rows.push(
      ...modelLinks(data, a.id),
      section("compare", "实验对比", "使用本次执行", context, list(projectId, {}, [pick])),
      section("lineage", "执行谱系", a.id, context, {
        kind: "lineage",
        nodeKind: "attempt",
        id: a.id,
        projectId,
      }),
    );
    if (a.resume_from_id && data.attempts.some((p) => p.id === a.resume_from_id))
      rows.push(
        section(
          "resume",
          "续训来源执行",
          a.resume_from_id,
          [fact("来源执行", a.resume_from_id)],
          attemptPage(projectId, { runId: run.id, attemptId: a.resume_from_id }),
        ),
      );
    return sections(
      rows,
      `${safe(run.name)} · 第 ${a.ordinal} 次执行 · ${a.id === run.current_attempt_id ? "当前" : "历史"}`,
    );
  });
}

function artifacts(projectId: string, pick: Selection) {
  return learningPage(projectId, "产物元数据", async (read) => {
    const { attempt } = await readExecution(read, projectId, pick);
    const roles = {
      weights: "推理权重",
      checkpoint: "续训检查点",
      metrics: "评估指标",
      config: "训练配置",
      log: "训练日志",
      telemetry: "观测摘要",
      manifest: "产物清单",
    };
    const rows = Object.entries(attempt.artifacts).map(([name, value], index) => {
      const item = record(value);
      const role = labelOf(roles, safe(item.role));
      const filename = /^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(name) ? safe(name) : "[已隐藏]";
      return {
        id: String(index),
        values: { file_name: filename, role, size: safe(item.size_bytes), epoch: safe(item.epoch) },
        facts: facts("产物元数据", {
          文件名: filename,
          用途: role,
          字节数: item.size_bytes,
          轮次: item.epoch,
          "原始 SHA256": item.sha256,
          执行ID: attempt.id,
        }),
      };
    });
    return collection(
      [
        ["file_name", "文件名"],
        ["role", "用途"],
        ["size", "字节数"],
        ["epoch", "轮次"],
      ],
      rows,
      { summary: `第 ${attempt.ordinal} 次执行 · 不读取产物内容`, empty: "本次执行尚无已记录产物" },
    );
  });
}
