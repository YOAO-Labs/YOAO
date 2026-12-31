import type { ModelDeploymentOut, ProjectMLBackendList, TrainedModelOut } from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import { check, collection, facts, safe, uuid, type Route, type Row } from "./desk.ts";
import { fact, labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function validateCandidate(model: TrainedModelOut, projectId: string) {
  check(model?.project_id === projectId, "候选模型与当前项目不符");
  uuid(model.id);
  uuid(model.run_id);
  uuid(model.attempt_id);
  check(
    Array.isArray(model.classes) &&
      Array.isArray(model.bindings) &&
      model.classes.length === model.bindings.length,
    "候选模型类别绑定不完整",
  );
}

export async function candidateDetail(read: Request, projectId: string, id: string) {
  const data = (await read(`/projects/${projectId}/trained-models/${uuid(id)}`)) as {
    model: TrainedModelOut;
    deployments: ModelDeploymentOut[];
  };
  validateCandidate(data.model, projectId);
  check(data.model.id === id, "候选模型与所选版本不符");
  check(
    Array.isArray(data.deployments) && data.deployments.every((d) => d.model_version_id === id),
    "部署检查与所选版本不符",
  );
  return data;
}

export function modelSpec(model: TrainedModelOut) {
  const base = model.provenance.base_model;
  const id = typeof base === "string" ? base : record(base).id;
  return typeof id === "string" && !/[\\/:@]/.test(id) ? safe(id) : "—";
}

function summary(model: TrainedModelOut) {
  const metrics = record(model.evaluation.summary);
  return Object.keys(metrics).length ? metrics : model.evaluation;
}

export function score(model: TrainedModelOut) {
  const metrics = summary(model);
  const n =
    model.task === "segment"
      ? metrics["metrics/mAP50-95(M)"]
      : (metrics["metrics/mAP50-95(B)"] ?? metrics["metrics/mAP50-95"] ?? metrics["mAP50-95"]);
  return Number.isFinite(n) ? safe(n) : "—";
}

function metricValues(source: Record<string, unknown>) {
  const result: Record<string, number | null> = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      /^(?:metrics\/)?(?:precision|recall|mAP50-95|mAP50|mAP75|AR100)(?:\([BM]\))?$/.test(key) &&
      (value === null || (typeof value === "number" && Number.isFinite(value)))
    )
      result[key] = value;
  }
  return result;
}

function evaluationFacts(model: TrainedModelOut) {
  const report = model.evaluation;
  const config = record(report.evaluation);
  const metrics = metricValues(summary(model));
  return [
    ...facts("固定验证集", metrics),
    ...facts("评估范围", {
      评估框架: config.framework,
      评估版本: config.version,
      任务: config.task,
      数据划分: config.split,
      独立测试集: config.independent_test_set,
      输入尺寸: config.imgsz,
      置信度阈值: config.conf,
      IoU阈值: config.iou,
      验证基准摘要: report.validation_digest,
      报告提供分类指标: report.per_class_available,
      比较身份状态: report.comparison_identity_status,
      比较兼容性摘要: report.comparison_compatibility_digest,
    }),
  ];
}

export function evidence(model: TrainedModelOut) {
  const { provenance, artifact, classes, bindings } = model;
  const eligibility = record(provenance.model_return);
  const items = [
    section(
      "source",
      "来源与兼容性",
      `${safe(model.framework)} ${safe(model.framework_version)} · ${modelSpec(model)}`,
      [
        ...facts("训练身份", {
          基础型号: modelSpec(model),
          训练框架: model.framework,
          训练版本: model.framework_version,
          冻结实验ID: provenance.run_id,
          冻结尝试ID: provenance.attempt_id,
          冻结数据ID: provenance.dataset_id,
          数据摘要: provenance.dataset_digest,
          验证基准摘要: provenance.validation_digest,
          配置摘要: provenance.config_digest,
          "权重 SHA-256": artifact.sha256,
          "权重大小（字节）": artifact.size_bytes,
          类别绑定摘要: model.binding_digest,
        }),
        ...facts("模型回流声明", {
          系列: eligibility.model_family,
          规格: eligibility.model_size,
          权重格式: eligibility.artifact_format,
          输出契约: eligibility.output_contract,
          设备: record(eligibility.runtime_qualification).device,
        }),
      ],
    ),
    section(
      "evaluation",
      "验证指标",
      `mAP50-95：${score(model)} · 不代表实际项目改善`,
      evaluationFacts(model),
    ),
    section(
      "bindings",
      "类别绑定",
      `${classes.length} 类 · 按模型顺序`,
      classes.map((name, index) =>
        fact(`${index} · ${safe(name)}`, bindings[index], "模型 → 项目"),
      ),
    ),
  ];
  const perClass = model.evaluation.per_class;
  if (Array.isArray(perClass) && perClass.length) {
    items.push(
      section(
        "per-class",
        "分类别验证指标",
        `报告列出 ${perClass.length} 类`,
        perClass.flatMap((item) => {
          const row = record(item);
          return facts(`${safe(row.index)} · ${safe(row.name)}`, metricValues(row));
        }),
      ),
    );
  }
  return items;
}

function comparisonIdentity(model: TrainedModelOut) {
  const { evaluation, provenance, framework, framework_version, binding_digest } = model;
  const common = [model.task, framework, framework_version, binding_digest];
  if (!common.every(Boolean)) return null;
  if (framework === "libreyolo") {
    const digest = evaluation.comparison_compatibility_digest;
    return evaluation.comparison_identity_status === "verified" &&
      typeof digest === "string" &&
      digest.length === 64
      ? JSON.stringify([...common, digest])
      : null;
  }
  const config = Object.entries(record(evaluation.evaluation));
  const validation = provenance.validation_digest;
  if (!config.length || !validation || evaluation.validation_digest !== validation) return null;
  const indices = Array.isArray(evaluation.per_class)
    ? evaluation.per_class.map((row) => record(row).index).sort()
    : [];
  return JSON.stringify([
    ...common,
    validation,
    model.classes,
    config.sort(([a], [b]) => a.localeCompare(b)),
    indices,
  ]);
}

export function comparison(projectId: string, baseId: string, otherId: string): Route {
  return learningPage(projectId, "候选模型对比", async (read) => {
    const { model: base } = await candidateDetail(read, projectId, baseId);
    const { model: other } = await candidateDetail(read, projectId, otherId);
    const a = comparisonIdentity(base);
    const compatible = a !== null && a === comparisonIdentity(other);
    const reference = (model: TrainedModelOut, label: string) =>
      section(
        model.id,
        label,
        safe(model.name),
        [
          fact("模型 ID", model.id),
          fact("类别绑定摘要", model.binding_digest),
          ...evaluationFacts(model),
        ],
        { kind: "trained", projectId, id: model.id },
      );
    const rows = [reference(base, "基准候选"), reference(other, "对比候选")];
    if (!compatible)
      return sections(rows, "验证范围、框架、类别绑定或比较身份不一致或不完整，请分别查看报告。");
    const left = metricValues(summary(base));
    const right = metricValues(summary(other));
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      rows.push(
        section(key, key, `${safe(left[key])} / ${safe(right[key])}`, [
          fact("基准候选", base.id),
          fact(key, left[key], safe(base.name)),
          fact("对比候选", other.id),
          fact(key, right[key], safe(other.name)),
        ]),
      );
    }
    return sections(rows, "同一验证范围 · 基准值 / 对比值 · 未报告的指标显示为 —");
  });
}

const deploymentStates = {
  checking: "检查中",
  ready: "加载与试用通过",
  failed: "检查未通过",
  draining: "停止新引用",
  retired: "已退役",
};

export function deployment(
  projectId: string,
  model: TrainedModelOut,
  item: ModelDeploymentOut,
): Row {
  const id = uuid(item.id);
  const registry = uuid(item.registry_id);
  const { receipt, trial } = item;
  const state = labelOf(deploymentStates, item.status);
  const runtime = record(receipt.inference_runtime);
  const shapes = Array.isArray(trial.result) ? trial.result : null;
  const fields = [
    ...facts("最近一次部署检查", {
      状态: state,
      部署ID: id,
      候选ID: item.model_version_id,
      推理实例ID: registry,
      检查时间: item.checked_at,
      创建时间: item.created_at,
      原因: item.error_message,
    }),
    ...facts("安装回执", {
      训练版本: model.framework_version,
      推理框架: runtime.framework,
      推理版本: runtime.version,
      推理设备: record(runtime.qualification).device,
      回执模型ID: receipt.model_version_id,
      "权重 SHA-256": receipt.sha256,
      类别摘要: receipt.classes_digest,
      输出契约: receipt.output_contract,
    }),
  ];
  if (item.status === "ready") {
    fields.push(
      ...facts("固定验证样本试用记录", {
        样本任务ID: trial.task_id,
        验证基准摘要: trial.validation_digest,
        试用推理版本: record(trial.inference_runtime).version,
        "推理耗时（毫秒）": trial.inference_time_ms,
        分数: trial.score,
        检出数: shapes?.length,
        范围:
          trial.sample_scope === "one_fixed_validation_image"
            ? "单张固定验证图片"
            : trial.sample_scope,
        说明: "仅显示上次检查结果，未查看原图或掩码，也未核验当前实例或发布状态。",
      }),
    );
    shapes?.forEach((raw, index) => {
      const shape = record(raw);
      const box = record(shape.value);
      const labels = Array.isArray(box.rectanglelabels)
        ? box.rectanglelabels.map(safe).join("、")
        : shape.class_name;
      fields.push(fact(`结果 ${index + 1}`, labels, "试用类别"));
    });
  }
  return section(id, `部署 · ${state}`, `${registry} · ${safe(item.checked_at)}`, fields, {
    kind: "lineage",
    projectId,
    nodeKind: "deployment",
    id,
  });
}

export function services(projectId: string): Route {
  return learningPage(projectId, "试用前提 · 推理服务", async (read) => {
    const page = (await read(
      `/projects/${projectId}/ml-backends/available`,
    )) as ProjectMLBackendList;
    check(Array.isArray(page.items));
    const rows = page.items.map(({ backend, enabled }): Row => {
      const id = uuid(backend.id);
      check(backend.project_id == null || backend.project_id === projectId, "推理服务项目不符");
      const issues = [];
      if (!enabled) issues.push("项目未启用");
      if (backend.auth_method !== "token") issues.push("未配置所需认证");
      if (backend.state !== "connected") issues.push("服务未连接");
      const status = issues.join("、") || "满足基础条件";
      return {
        id,
        values: { name: safe(backend.name), status, id },
        facts: facts("推理服务", {
          名称: backend.name,
          实例ID: id,
          项目启用: enabled,
          连接状态: backend.state,
          已配置所需认证: backend.auth_method === "token",
          基础条件: status,
          上次检查: backend.last_checked_at,
        }),
        link: { kind: "instance", id },
      };
    });
    return collection(
      [
        ["name", "推理服务"],
        ["status", "加载前提"],
        ["id", "实例 ID"],
      ],
      rows,
      {
        summary: "项目启用、认证和连接状态仅是加载前提，不代表模型兼容或试用通过。",
        empty: "尚无已注册推理服务",
      },
    );
  });
}
