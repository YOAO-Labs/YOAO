import type {
  EvaluationAttemptOut as Attempt,
  EvaluationReport,
  EvaluationSamplePage,
  EvaluationSampleResult,
  SampleEvaluationOut as Run,
} from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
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
import {
  aggregateRows,
  comparisonScores,
  errors,
  frozenProfile,
  memberFacts,
  objects,
  sampleInfo,
  type Scores,
} from "./evaluation-evidence.ts";
import { fact, labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

const statuses = {
  queued: "等待执行",
  running: "执行中",
  cancelling: "正在确认停止",
  lost: "执行失联",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const purposes = { validation_selection: "模型选择验证", held_out_test: "独立测试" };
const base = (projectId: string) => `/projects/${uuid(projectId)}/sample-evaluations`;
const attemptBase = (ref: AttemptRef) =>
  `${base(ref.projectId)}/${uuid(ref.id)}/attempts/${uuid(ref.attemptId)}`;

type RunRef = { projectId: string; id: string; digest: string };
type AttemptRef = RunRef & { attemptId: string; reportHash: string | null };
type Filters = {
  class_index?: number;
  error?: keyof typeof errors;
  confidence_min?: number;
  confidence_max?: number;
};

function reference(run: Run): RunRef {
  return { projectId: run.project_id, id: run.id, digest: run.spec_digest };
}

function attemptRef(run: Run, attempt: Attempt): AttemptRef {
  const hash = attempt.report?.sha256;
  check(
    !attempt.report || (typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)),
    "报告摘要无效",
  );
  return {
    ...reference(run),
    attemptId: uuid(attempt.id),
    reportHash: typeof hash === "string" ? hash : null,
  };
}

function checkModel(run: Run, ref: Run["spec"]["model_ref"]) {
  check(
    ref?.project_id === run.project_id &&
      ref.model_version_id === run.model_version_id &&
      ref.deployment_id === run.deployment_id,
    "评估模型与所属项目、版本或部署不符",
  );
}

function checkRun(run: Run, projectId: string) {
  check(
    run?.project_id === projectId &&
      run.spec?.evaluation_id === uuid(run.id) &&
      run.spec.dataset_id === uuid(run.dataset_id),
    "评估与项目或冻结版本不符",
  );
  uuid(run.model_version_id);
  uuid(run.deployment_id);
  checkModel(run, run.spec.model_ref);
  check(
    typeof run.spec_digest === "string" &&
      run.spec_digest &&
      run.spec.benchmark_digest === run.benchmark_digest &&
      run.spec.comparison_digest === run.comparison_digest,
    "冻结评估摘要不符",
  );
  check(Array.isArray(run.spec.samples) && Array.isArray(run.attempts));
  if (run.current_attempt_id != null) {
    const current = uuid(run.current_attempt_id);
    check(
      run.attempts.some((a) => a.id === current),
      "当前尝试不属于此评估",
    );
  }
}

async function readRun(read: Request, projectId: string, id: string, digest?: string) {
  const run = (await read(`${base(projectId)}/${uuid(id)}`)) as Run;
  checkRun(run, projectId);
  check(
    run.id === id && (!digest || run.spec_digest === digest),
    "评估或冻结设置已变化，请重新选择",
  );
  return run;
}

async function readAttempt(read: Request, ref: AttemptRef, current = false) {
  const run = await readRun(read, ref.projectId, ref.id, ref.digest);
  const attempt = run.attempts.find((a) => a.id === ref.attemptId);
  check(
    attempt && (!current || run.current_attempt_id === ref.attemptId),
    "评估执行尝试已变化，请重新选择",
  );
  check(!run.deletion_requested_at, "评估正在删除，报告已停止提供");
  if (!current)
    check(
      ref.reportHash && attempt.report?.sha256 === ref.reportHash,
      "所选尝试的报告已变化，请重新选择",
    );
  return { run, attempt };
}

function runSummary(run: Run) {
  const name = safe(run.name),
    status = labelOf(statuses, run.status),
    role = labelOf(purposes, run.spec.role);
  const progress = `${safe(run.progress.succeeded)} / ${run.spec.samples.length}`;
  const fields = facts("评估", {
    名称: name,
    状态: status,
    成功数与总数: progress,
    用途: role,
    待处理: run.progress.pending,
    执行中: run.progress.inflight,
    成功: run.progress.succeeded,
    失败: run.progress.failed,
    错误码: run.error_code,
    原因: run.error_message,
    创建时间: run.created_at,
    完成时间: run.completed_at,
    请求删除时间: run.deletion_requested_at,
    评估ID: run.id,
    当前尝试ID: run.current_attempt_id,
    请求ID: run.request_id,
    候选模型版本ID: run.model_version_id,
    部署ID: run.deployment_id,
    冻结数据版本ID: run.dataset_id,
  });
  if (run.status === "lost" || run.status === "cancelling")
    fields.push(fact("执行说明", "尚不能确认原生推理已结束"));
  return { values: { name, status, progress, role, created_at: safe(run.created_at) }, fields };
}

export function evaluations(projectId: string): Route {
  return history(projectId);
}

function history(projectId: string, left?: AttemptRef): Route {
  return learningPage(projectId, left ? "选择右侧评估" : "样本评估", async (read, cursor) => {
    const page = (await read(base(projectId) + query({ limit, cursor, include_total: true }))) as {
      items: Run[];
      total: number | null;
      next_cursor: string | null;
      has_more: boolean;
    };
    const info = pageInfo(page, cursor);
    const items = page.items.map((run): Row => {
      checkRun(run, projectId);
      const { values, fields } = runSummary(run);
      const row: Row = { id: run.id, values, facts: fields };
      if (!left) row.link = { kind: "evaluation", projectId, id: run.id };
      else {
        const current = run.attempts.find((a) => a.id === run.current_attempt_id);
        const reason =
          run.id === left.id
            ? "左侧评估，不可与自身比较"
            : run.deletion_requested_at
              ? "正在删除"
              : !current
                ? "没有当前尝试"
                : "";
        if (current && !reason) row.link = compare(left, attemptRef(run, current));
        else {
          row.values.status = reason;
          row.facts.push(fact("不可选择", reason));
        }
      }
      return row;
    });
    return collection(
      [
        ["name", "评估"],
        ["status", "状态"],
        ["progress", "成功 / 总数"],
        ["role", "用途"],
        ["created_at", "创建时间"],
      ],
      items,
      {
        ...info,
        empty: "项目暂无样本评估",
        summary: left ? `仅比较当前尝试 · 左侧评估 ${left.id}` : "按创建时间查看冻结成员的评估记录",
      },
    );
  });
}

function attemptInfo(run: Run, a: Attempt): Row {
  const ref = attemptRef(run, a);
  const status = labelOf(statuses, a.status);
  const availability = run.deletion_requested_at
    ? "正在删除，报告不可用"
    : ref.reportHash
      ? "查看报告"
      : "暂无报告";
  const current = a.id === run.current_attempt_id;
  return section(
    a.id,
    `${current ? "当前" : "历史"}尝试 #${count(a.ordinal)}`,
    `${status} · ${availability}`,
    facts("执行尝试", {
      状态: status,
      当前尝试: current,
      评估ID: run.id,
      尝试ID: a.id,
      序号: a.ordinal,
      代次: a.generation,
      开始时间: a.started_at,
      心跳时间: a.heartbeat_at,
      完成时间: a.completed_at,
      错误码: a.error_code,
      原因: a.error_message,
      报告: availability,
      报告SHA256: ref.reportHash,
      报告字节数: a.report?.size_bytes,
    }),
    ref.reportHash && !run.deletion_requested_at ? reportPage(ref) : undefined,
  );
}

export function evaluationAttempt(projectId: string, id: string, attemptId: string): Route {
  uuid(attemptId);
  return learningPage(projectId, "样本评估 · 执行尝试", async (read) => {
    const run = await readRun(read, projectId, id);
    const attempt = run.attempts.find((a) => a.id === attemptId);
    check(attempt, "此评估中找不到作业对应的执行尝试，请返回作业核对 ID");
    return sections([attemptInfo(run, attempt)], `${safe(run.name)} · 评估 ${id}`);
  });
}

export function evaluation(projectId: string, id: string): Route {
  uuid(id);
  return learningPage(projectId, "样本评估详情", async (read) => {
    const run = await readRun(read, projectId, id);
    const { spec } = run;
    const { values, fields } = runSummary(run);
    const current = run.attempts.find((a) => a.id === run.current_attempt_id);
    const rows = [
      section("summary", "评估进度", `${values.status} · 成功 ${values.progress}`, fields),
    ];
    if (current) rows.push(attemptInfo(run, current));
    if (current && !run.deletion_requested_at)
      rows.push(
        section(
          "compare",
          "比较候选",
          "选择右侧评估",
          [
            fact("左侧尝试ID", current.id),
            fact("口径", "仅比较两次评估的当前尝试，差值为右减左，不排名"),
          ],
          history(projectId, attemptRef(run, current)),
        ),
      );
    for (const a of run.attempts) if (a !== current) rows.push(attemptInfo(run, a));
    const rule = spec.schema === 2 ? "掩码 IoU" : "IoU";
    rows.push(
      section(
        "spec",
        "冻结基准与阈值",
        `${values.role} · ${rule} ≥ ${safe(spec.matching_iou)}`,
        facts("冻结设置", {
          用途: values.role,
          已确认独立测试: spec.held_out_confirmed,
          置信度下限: spec.confidence,
          [rule + " 下限"]: spec.matching_iou,
          "NMS IoU": spec.nms_iou,
          "签发时间（Unix 秒）": spec.issued_at,
          "过期时间（Unix 秒）": spec.expires_at,
          设置摘要: run.spec_digest,
          基准摘要: run.benchmark_digest,
          比较摘要: run.comparison_digest,
          快照摘要: spec.snapshot_digest,
          清单摘要: spec.manifest_digest,
          数据包SHA256: spec.package_sha256,
        }),
      ),
      frozenProfile(spec),
      section(
        "classes",
        "冻结类别映射",
        `${spec.classes.length} 类 · 原生 → 基准`,
        spec.native_to_benchmark.map((index, native) =>
          fact(`原生 #${native}`, `#${count(index)} ${safe(spec.classes[index])}`, "基准类别"),
        ),
      ),
      section(
        "members",
        "冻结成员",
        `${spec.samples.length} 个验证样本`,
        [fact("口径", "仅冻结时的记录，不核对当前原图或标签")],
        frozenMembers(reference(run)),
      ),
      section("version", "冻结数据版本", run.dataset_id, [fact("版本ID", run.dataset_id)], {
        kind: "version",
        projectId,
        id: run.dataset_id,
      }),
      section(
        "trained",
        "候选模型版本",
        run.model_version_id,
        [fact("版本ID", run.model_version_id)],
        { kind: "trained", projectId, id: run.model_version_id },
      ),
      section("deployment", "部署谱系", run.deployment_id, [fact("部署ID", run.deployment_id)], {
        kind: "lineage",
        projectId,
        nodeKind: "deployment",
        id: run.deployment_id,
      }),
      section("lineage", "评估谱系", id, [fact("评估ID", id)], {
        kind: "lineage",
        projectId,
        nodeKind: "evaluation",
        id,
      }),
    );
    if (run.async_job_id != null)
      rows.push(
        section("job", "异步作业", uuid(run.async_job_id), [fact("作业ID", run.async_job_id)], {
          kind: "job",
          id: run.async_job_id,
        }),
      );
    return sections(
      rows,
      `${values.name} · ${run.deletion_requested_at ? "正在删除，报告不可用" : values.status}`,
    );
  });
}

function frozenMembers(ref: RunRef) {
  return learningPage(ref.projectId, "评估冻结成员", async (read, _cursor, _actor, access) => {
    const run = await readRun(read, ref.projectId, ref.id, ref.digest);
    return collection(
      [
        ["ordinal", "原始序号"],
        ["size", "尺寸"],
        ["truth", "真值数"],
        ["negative", "确认负样本"],
        ["task", "任务 ID"],
      ],
      run.spec.samples.map((s, index): Row => {
        check(count(s.ordinal) === index, "冻结成员序号不符");
        const taskId = uuid(s.task_id);
        return {
          id: String(s.ordinal),
          values: {
            ordinal: s.ordinal,
            size: `${count(s.width)} × ${count(s.height)}`,
            truth: s.truth.length,
            negative: safe(s.explicit_negative),
            task: taskId,
          },
          facts: memberFacts(s),
          link: access?.capabilities.includes("task.read")
            ? { kind: "task", projectId: ref.projectId, taskId }
            : undefined,
        };
      }),
      { summary: "按冻结序号展示 · 任务链接打开当前资料，不核对原图与标签" },
    );
  });
}

function memberFor(run: Run, sample: EvaluationSampleResult) {
  const frozen = run.spec.samples[count(sample.ordinal)];
  check(
    frozen &&
      frozen.ordinal === sample.ordinal &&
      frozen.task_id === uuid(sample.task_id) &&
      frozen.sha256 === sample.sha256 &&
      frozen.label_sha256 === sample.label_sha256 &&
      frozen.width === sample.width &&
      frozen.height === sample.height,
    "样本与冻结成员身份不符",
  );
  return frozen;
}

async function readReport(read: Request, ref: AttemptRef) {
  const { run, attempt } = await readAttempt(read, ref);
  const report = (await read(`${attemptBase(ref)}/report`)) as EvaluationReport;
  check(
    report?.evaluation_id === ref.id &&
      report.attempt_id === ref.attemptId &&
      report.spec_digest === ref.digest &&
      report.benchmark_digest === run.benchmark_digest &&
      report.comparison_digest === run.comparison_digest &&
      report.schema === run.spec.schema,
    "评估报告身份不符，请重新选择",
  );
  checkModel(run, report.model_ref);
  check(
    report.status === attempt.status &&
      report.complete === (report.status === "succeeded") &&
      report.complete === !!report.aggregate &&
      report.total_samples === run.spec.samples.length &&
      report.samples.length === report.total_samples,
    "报告状态或完整性不符",
  );
  const totals = { pending: 0, failed: 0, succeeded: 0 };
  for (const [index, sample] of report.samples.entries()) {
    check(sample.ordinal === index, "报告样本序号不符");
    memberFor(run, sample);
    totals[sample.status]++;
  }
  check(
    totals.pending === report.pending_samples &&
      totals.failed === report.failed_samples &&
      totals.succeeded === report.succeeded_samples &&
      (!report.complete || totals.succeeded === report.total_samples),
    "报告样本计数不符",
  );
  return { run, report, attempt };
}

function reportPage(ref: AttemptRef) {
  return learningPage(ref.projectId, "执行尝试报告", async (read) => {
    const { run, report, attempt } = await readReport(read, ref);
    const status = `${report.complete ? "完整" : "不完整，无整体指标"} · 成功 ${report.succeeded_samples} · 失败 ${report.failed_samples} · 未完成 ${report.pending_samples}`;
    const rows = [
      section(
        "gallery",
        "逐样本误差",
        `${report.total_samples} 个成员 · 查看文本证据`,
        [fact("筛选", "按类别、误差和置信度筛选；不改变匹配结果")],
        gallery(ref),
      ),
      section(
        "report",
        "报告状态",
        status,
        facts("报告", {
          评估ID: ref.id,
          尝试ID: ref.attemptId,
          状态: labelOf(statuses, report.status),
          完整: report.complete,
          样本总数: report.total_samples,
          成功: report.succeeded_samples,
          失败: report.failed_samples,
          未完成: report.pending_samples,
          设置摘要: ref.digest,
          报告SHA256: ref.reportHash,
          当前尝试: run.current_attempt_id === ref.attemptId,
        }),
      ),
    ];
    if (report.aggregate) rows.push(...aggregateRows(report.aggregate));
    return sections(rows, `${safe(run.name)} · 尝试 #${count(attempt.ordinal)} · ${status}`);
  });
}

function confidence(text: string) {
  if (!text.trim()) return { confidence_min: undefined, confidence_max: undefined };
  const pair = text.split(/[,，]/).map((v) => v.trim());
  check(pair.length === 2 && pair.some(Boolean), "请输入下限,上限，可留空一侧");
  const [min, max] = pair.map((value) => {
    if (!value) return undefined;
    const number = Number(value);
    check(
      /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && number >= 0 && number <= 1,
      "置信度须在 0 和 1 之间",
    );
    return number;
  });
  check(min == null || max == null || min <= max, "置信度下限不能大于上限");
  return { confidence_min: min, confidence_max: max };
}

function gallery(ref: AttemptRef, filters: Filters = {}): Route {
  const { class_index: index, error, confidence_min: min, confidence_max: max } = filters;
  const range = min == null && max == null ? "" : `${min ?? ""},${max ?? ""}`;
  return {
    ...learningPage(ref.projectId, "逐样本误差", async (read, cursor) => {
      const { run } = await readAttempt(read, ref);
      const classes = run.spec.classes;
      check(index == null || index < classes.length, "筛选类别不属于冻结类别集合");
      const page = (await read(
        `${attemptBase(ref)}/samples${query({ ...filters, limit, cursor, include_total: true })}`,
      )) as EvaluationSamplePage;
      check(
        page?.evaluation_id === ref.id &&
          page.attempt_id === ref.attemptId &&
          page.spec_digest === ref.digest &&
          page.report_sha256 === ref.reportHash,
        "评估样本页身份不符",
      );
      const info = pageInfo(page, cursor);
      const items = page.items.map((sample, i): Row => {
        check(!i || sample.ordinal > page.items[i - 1].ordinal, "评估样本序号重复或乱序");
        const member = memberFor(run, sample);
        const { status, summary, fields } = sampleInfo(sample, member);
        return {
          id: String(sample.ordinal),
          values: {
            ordinal: sample.ordinal,
            status,
            summary,
            size: `${count(sample.width)} × ${count(sample.height)}`,
          },
          facts: fields,
          link: samplePage(ref, sample.ordinal),
        };
      });
      const choices: Choice[] = [
        { label: "清空全部筛选", link: gallery(ref) },
        { label: "全部误差类型", link: gallery(ref, { ...filters, error: undefined }) },
        ...(Object.keys(errors) as (keyof typeof errors)[]).map((key) => ({
          label: errors[key],
          link: gallery(ref, { ...filters, error: key }),
        })),
        { label: "全部类别", link: gallery(ref, { ...filters, class_index: undefined }) },
        ...classes.map((name, i) => ({
          label: `类别 #${i} ${safe(name)}`,
          link: gallery(ref, { ...filters, class_index: i }),
        })),
      ];
      const group = index == null ? "全部类别" : `#${index} ${safe(classes[index])}`;
      return collection(
        [
          ["ordinal", "原始序号"],
          ["status", "状态"],
          ["summary", "匹配 / 原因"],
          ["size", "尺寸"],
        ],
        items,
        {
          ...info,
          choices,
          empty: "没有符合筛选条件的样本",
          summary: `${group} · ${error ? errors[error] : "全部误差"} · 置信度 ${range || "不限"} · / 设上下限 · 漏检忽略置信度`,
        },
      );
    }),
    search: {
      label: "置信度下限,上限（0–1，可单侧留空）",
      value: range,
      apply: (text) => gallery(ref, { ...filters, ...confidence(text) }),
    },
  };
}

function samplePage(ref: AttemptRef, ordinal: number) {
  return learningPage(
    ref.projectId,
    `样本 #${count(ordinal)} · 文本证据`,
    async (read, _cursor, _actor, access) => {
      const { run, report } = await readReport(read, ref);
      const sample = report.samples[ordinal];
      check(sample?.ordinal === ordinal, "所选冻结成员不存在");
      const { status, summary, fields } = sampleInfo(sample, run.spec.samples[ordinal]);
      const rows = [section("sample", "冻结样本", summary, fields)];
      if (access?.capabilities.includes("task.read"))
        rows.push(
          section(
            "task",
            "当前任务资料",
            sample.task_id,
            [
              fact("任务ID", sample.task_id),
              fact("口径", "按冻结任务 ID 打开，不核对当前原图与标签"),
            ],
            { kind: "task", projectId: ref.projectId, taskId: sample.task_id },
          ),
        );
      rows.push(...objects(sample, run.spec.classes));
      return sections(rows, `${safe(run.name)} · 原始序号 ${ordinal} · ${status}`);
    },
  );
}

type Comparison = {
  compatible: boolean;
  reasons: string[];
  candidates: {
    evaluation_id: string;
    attempt_id: string;
    status: Run["status"];
    spec_digest: string;
    comparison_digest: string;
    model_ref: Run["spec"]["model_ref"];
    aggregate: EvaluationReport["aggregate"];
  }[];
  delta_right_minus_left: Scores | null;
  sample_pairs: { left_ordinal: number; right_ordinal: number }[];
};

function compare(left: AttemptRef, right: AttemptRef) {
  const { projectId } = left;
  return learningPage(projectId, "样本评估比较", async (read) => {
    check(projectId === right.projectId && left.id !== right.id, "请选择同一项目的两个不同评估");
    const a = await readAttempt(read, left, true),
      b = await readAttempt(read, right, true);
    const result = (await read(
      `${base(projectId)}/compare${query({ left_id: left.id, right_id: right.id })}`,
    )) as Comparison;
    check(
      result?.candidates?.length === 2 && typeof result.compatible === "boolean",
      "比较结果格式不符",
    );
    const rows = [a, b].map(({ run, attempt }, index) => {
      const item = result.candidates[index];
      check(
        item.evaluation_id === run.id &&
          item.attempt_id === attempt.id &&
          item.spec_digest === run.spec_digest &&
          item.comparison_digest === run.comparison_digest &&
          item.status === run.status,
        "比较候选或尝试已变化，请重新选择",
      );
      checkModel(run, item.model_ref);
      check((item.status === "succeeded") === !!item.aggregate, "比较候选状态与指标不符");
      const { values, fields } = runSummary(run);
      return section(
        run.id,
        index ? "右侧评估" : "左侧评估",
        `${values.name} · ${values.status}`,
        fields,
        attempt.report
          ? reportPage(attemptRef(run, attempt))
          : { kind: "evaluation", projectId, id: run.id },
      );
    });
    const [l, r] = result.candidates;
    if (result.compatible)
      check(
        l.aggregate &&
          r.aggregate &&
          result.delta_right_minus_left &&
          l.comparison_digest === r.comparison_digest,
        "缺少可比较的完整指标或基准不符",
      );
    else
      rows.unshift(
        section(
          "incompatible",
          "无法比较",
          result.reasons.map(safe).join("；"),
          result.reasons.map((reason) => fact("原因", reason)),
        ),
      );
    rows.push(
      ...comparisonScores(
        l.aggregate,
        r.aggregate,
        result.compatible ? result.delta_right_minus_left : null,
      ),
    );
    if (result.compatible) {
      const ref = attemptRef(b.run, b.attempt);
      for (const pair of result.sample_pairs) {
        const i = count(pair.left_ordinal),
          j = count(pair.right_ordinal);
        const s = a.run.spec.samples[i],
          t = b.run.spec.samples[j];
        check(
          s?.ordinal === i &&
            t?.ordinal === j &&
            s.sha256 === t.sha256 &&
            s.label_sha256 === t.label_sha256 &&
            s.width === t.width &&
            s.height === t.height,
          "比较成员配对不符",
        );
        rows.push(
          section(
            `pair:${i}`,
            `左 #${i} → 右 #${j}`,
            "查看右侧样本证据",
            facts("同一冻结内容", {
              左侧原始序号: i,
              右侧原始序号: j,
              左侧任务ID: s.task_id,
              右侧任务ID: t.task_id,
            }),
            samplePage(ref, j),
          ),
        );
      }
    }
    return sections(
      rows,
      result.compatible ? "可比较 · 差值为右减左，按原值展示，不排名" : "不可比较 · 仅展示各自指标",
    );
  });
}
