import type {
  CatalogEntry,
  ModelCapability,
  PipelineStage,
  ProjectOut,
  ProjectPipelineOut,
} from "@yoao/api-types";
import { parameters } from "./ai-access.ts";
import { check, collection, facts, isId, safe, type Link, type Row } from "./desk.ts";
import type { Fact } from "./model.ts";
import {
  catalogPage,
  classMatches,
  enabledServices,
  media,
  modelFacts,
  snapshot,
  variants,
} from "./pipeline-models.ts";
import { fact, labelOf } from "./project-fields.ts";
import type { Request } from "./projects.ts";

export function ordered(raw: ProjectPipelineOut["stages"]) {
  check(Array.isArray(raw));
  for (const [i, stage] of raw.entries()) {
    check(Number.isSafeInteger(stage?.stage), `第 ${i + 1} 项的阶段号无效`);
    check(
      stage.parent_stage == null || Number.isSafeInteger(stage.parent_stage),
      `阶段 ${stage.stage} 的父阶段号无效`,
    );
  }
  return (raw as PipelineStage[]).toSorted((a, b) => a.stage - b.stage);
}

export function modality(root?: PipelineStage) {
  if (root?.source?.data_type === "video" || root?.task === "tracker")
    return root?.source?.execution_unit === "frame" ? "视频 · 逐帧检测" : "视频 · 整段追踪";
  return "图像";
}

function target(stage: PipelineStage) {
  return stage.write?.target ?? (stage.parent_stage == null ? "geometry" : "attributes");
}

function roiMode(value: unknown) {
  return value === "geometry" ? "整图框提示" : value === "crop" ? "裁剪" : safe(value);
}

function stageParameters(stage: PipelineStage) {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stage.params ?? {})) {
    if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      value == null ||
      (typeof value === "string" &&
        /^(device|precision|output_mode|input_mode)$/.test(key) &&
        /^(cpu|gpu|auto|cuda|fp16|fp32|bf16|box|mask|both|crop|geometry)$/i.test(value))
    ) {
      fields[key] = value;
    }
  }
  return [...variants("模型变体", stage.model_variants), ...parameters("推理参数", fields)];
}

function controlled(id: string | null | undefined) {
  return id === "project-release" || id === "project-release:segment" || id?.startsWith("trained:");
}

type Evidence = { model?: ModelCapability; entry?: CatalogEntry; name?: string; issues: string[] };

async function stageModels(read: Request, stages: PipelineStage[], project?: ProjectOut) {
  const services = project && stages.length ? await enabledServices(read, project.id) : undefined;
  const evidence = new Map<PipelineStage, Evidence>();
  const pending = new Set<PipelineStage>();
  for (const stage of stages) {
    const service = services?.get(stage.ml_backend_id);
    const e: Evidence = { name: service?.name, issues: [] };
    evidence.set(stage, e);
    if (!isId(stage.ml_backend_id)) e.issues.push("模型服务 ID 无效");
    else if (project && !service) e.issues.push("项目未启用此服务或服务不可用");
    else if (!stage.model_id) e.issues.push("未指定模型，无法核对能力");
    else if (controlled(stage.model_id)) {
      if (!project) e.issues.push("项目模型需在所属项目核对发布和部署");
      else pending.add(stage);
    } else if (service) {
      const caps = snapshot(service);
      e.model = caps?.models?.find((m) => m.id === stage.model_id);
      if (!e.model)
        e.issues.push(caps?.models?.length ? "能力快照未列出该模型" : "没有模型能力快照");
      for (const warning of caps?.warnings ?? []) {
        if (!warning.model_id || warning.model_id === stage.model_id)
          e.issues.push(`${safe(warning.field)}：${safe(warning.message)}`);
      }
    } else pending.add(stage);
  }
  let cursor: string | null = null;
  const seen = new Set<string>();
  while (pending.size) {
    const { page, paging } = await catalogPage(
      read,
      project?.id,
      cursor,
      project ? "project_trained" : "builtin",
      200,
    );
    for (const stage of pending) {
      const release =
        stage.model_id === "project-release:segment"
          ? page.current_releases?.segment
          : stage.model_id === "project-release"
            ? (page.current_releases?.detect ?? page.current_release)
            : undefined;
      const entry = page.items.find((item) => {
        if (project) return item.model_id === (release?.entry_id ?? stage.model_id);
        return (
          item.model_id === stage.model_id &&
          item.placements?.some((p) => p.registry_id === stage.ml_backend_id) &&
          Object.entries(stage.model_variants ?? {}).every(
            ([key, value]) => item.model_variants?.[key] === value,
          )
        );
      });
      if (!entry) continue;
      const e = evidence.get(stage)!;
      const location = entry.placements?.find(
        (p) =>
          p.registry_id === stage.ml_backend_id &&
          (!release || p.deployment_id === release.deployment_id),
      );
      e.entry = entry;
      e.name ??= location?.name;
      e.model = entry.capabilities;
      if (project && entry.operations.pipeline?.allowed === false)
        e.issues.push(safe(entry.operations.pipeline.reason ?? "目录未授权管线使用"));
      if (!location?.ready) e.issues.push(safe(location?.reason ?? "目录未列出该服务的就绪部署"));
      pending.delete(stage);
    }
    if (!paging.nextCursor) break;
    cursor = paging.nextCursor;
    check(!seen.has(cursor), "模型目录分页游标重复");
    seen.add(cursor);
  }
  for (const stage of pending) evidence.get(stage)!.issues.push("目录未匹配模型、变体或发布绑定");
  return evidence;
}

function checkModel(stage: PipelineStage, evidence: Evidence, parentModel?: ModelCapability) {
  const { model, issues } = evidence;
  if (model?.resource_profile?.batchable === false)
    issues.push("模型声明 batchable=false，不支持批量预标注");
  if (stage.task && model?.task && stage.task !== model.task)
    issues.push(`任务与模型声明 ${safe(model.task)} 不符`);
  if (
    stage.prompt_type === "text" &&
    model?.supported_prompts?.length &&
    !model.supported_prompts.includes("text")
  )
    issues.push("未声明文本提示能力");
  if (stage.class_filter?.length && model?.classes?.length) {
    const indices = new Set(model.classes.map((c) => c.index));
    if (stage.class_filter.some((i) => !indices.has(i))) issues.push("类别索引不在模型类别表中");
  }
  if (stage.parent_stage == null) return;
  const outputs = parentModel?.supported_geometric_outputs;
  if (
    outputs?.length &&
    !outputs.some((g) =>
      ["bbox", "polygon", "raster_mask", "box", "mask", "both"].includes(g.trim().toLowerCase()),
    )
  )
    issues.push(`上游阶段 ${stage.parent_stage} 未声明可裁剪的 ROI 几何`);
  const attributes = model?.output_attribute_types;
  if (
    target(stage) === "attributes" &&
    attributes?.length &&
    model?.task !== "ocr" &&
    !attributes.includes("class")
  )
    issues.push("属性输出缺少 class");
  const inputs = model?.supported_inputs;
  if (inputs?.length) {
    if (
      target(stage) !== "attributes" &&
      !inputs.includes("crop") &&
      !inputs.includes("bbox_prompt")
    )
      issues.push("几何下游不支持 crop 或 bbox_prompt");
    else if (stage.input?.mode === "geometry" && !inputs.includes("bbox_prompt"))
      issues.push("不支持整图框提示 bbox_prompt");
    else if (stage.input?.mode === "crop" && !inputs.includes("crop"))
      issues.push("不支持裁剪输入 crop");
  }
}

function dependencies(stages: PipelineStage[], evidence: Map<PipelineStage, Evidence>) {
  const depths = new Map<number, number>();
  const prior = new Map<number, PipelineStage>();
  const writes = new Map<string, PipelineStage>();
  for (const stage of stages) {
    const e = evidence.get(stage)!;
    const { issues } = e;
    const parentId = stage.parent_stage;
    const parent = parentId == null ? undefined : prior.get(parentId);
    checkModel(stage, e, parent && evidence.get(parent)?.model);
    if (prior.has(stage.stage)) issues.push("阶段号重复");
    if (parentId == null) depths.set(stage.stage, 1);
    else {
      if (parentId >= stage.stage) issues.push("父阶段号必须小于子阶段号");
      else if (!parent) issues.push(`父阶段 ${parentId} 不存在`);
      else {
        const d = depths.get(parentId);
        if (d != null) {
          depths.set(stage.stage, d + 1);
          if (d >= 3) issues.push("依赖超过三层");
        }
        if (target(parent) !== "geometry" && target(parent) !== "intermediate")
          issues.push(`父阶段 ${parentId} 不产出几何`);
      }
      if (!["attributes", "geometry", "intermediate"].includes(String(target(stage))))
        issues.push("write.target 无效");
      if (stage.write?.target_stage != null && stage.write.target_stage !== "root")
        issues.push("仅支持回写根阶段");
      for (const [key, mode] of [
        ["input", stage.input?.mode],
        ["roi", stage.roi?.mode],
      ]) {
        if (mode != null && mode !== "crop" && mode !== "geometry") issues.push(`${key}.mode 无效`);
      }
      const pad = stage.roi?.pad;
      if (pad != null && (typeof pad !== "number" || pad < 0 || pad > 0.5))
        issues.push("roi.pad 应在 0 到 0.5 之间");
      if (target(stage) === "attributes" && Array.isArray(stage.write?.keys)) {
        for (const key of stage.write.keys) {
          const field = `${stage.label ? `${stage.label}_` : ""}${key}`;
          const other = writes.get(field);
          if (other) {
            issues.push(`与阶段 ${other.stage} 的属性 ${safe(field)} 冲突`);
            evidence.get(other)!.issues.push(`与阶段 ${stage.stage} 的属性 ${safe(field)} 冲突`);
          }
          writes.set(field, stage);
        }
      }
    }
    if (stage.on_failure === "drop_box" && (!parent || parent.parent_stage != null))
      issues.push("仅根阶段的直接子阶段可用 drop_box");
    prior.set(stage.stage, stage);
  }
  return depths;
}

export async function graph(
  read: Request,
  stages: PipelineStage[],
  name: string,
  metadata: Fact[],
  project?: ProjectOut,
  ownerId?: string | null,
) {
  const roots = stages.filter((s) => s.parent_stage == null);
  const root = roots.length === 1 ? roots[0] : undefined;
  const evidence = await stageModels(read, stages, project);
  const depths = dependencies(stages, evidence);
  const problems: string[] = [];
  if (!root) problems.push(`应有且仅有一个根阶段，实际 ${roots.length} 个`);
  if (root?.source?.execution_unit === "frame" && stages.length > 1)
    problems.push("逐帧预标注不支持多阶段");
  if (project && media(project) === "video" && stages.length > 1)
    problems.push("视频项目只可选择单阶段管线");
  if (project && media(project) === "image" && modality(root).startsWith("视频"))
    problems.push("视频管线与图像项目不匹配");
  const cpu =
    stages.length > 0 &&
    stages.every(
      (s) => String(evidence.get(s)?.model?.resource_profile?.device).toLowerCase() === "cpu",
    );
  const queue = cpu ? "CPU" : "GPU";
  const rows = stages.map((s, i): Row => {
    const { model, name: serviceName, issues, entry } = evidence.get(s)!;
    const isRoot = s.parent_stage == null;
    const write = labelOf(
      { geometry: "几何", attributes: "属性", intermediate: "中间几何" },
      String(target(s)),
    );
    const info = [
      ...issues.map((v) => fact(`阶段 ${s.stage}`, v, "检查提示")),
      ...facts("阶段", {
        阶段号: s.stage,
        父阶段: s.parent_stage ?? "根阶段",
        层级: depths.get(s.stage),
        标签: s.label,
        任务: s.task,
        模型: s.model_id,
        服务: serviceName,
        服务ID: isId(s.ml_backend_id) ? s.ml_backend_id : "无效",
        文本提示: s.prompt_type === "text" ? "运行时提供" : s.prompt_type,
        类别索引筛选: s.class_filter?.map(safe).join("、") || "不限",
        写入: write,
      }),
      ...facts(
        isRoot ? "数据来源" : "上游匹配",
        isRoot
          ? {
              来源: s.source?.kind,
              数据类型: s.source?.data_type,
              执行单元: s.source?.execution_unit,
            }
          : {
              父类筛选: s.parent_class_filter?.map(safe).join("、") || "不限",
              输入模式: roiMode(s.input?.mode),
              ROI模式: roiMode(s.roi?.mode),
              ROI外扩比例: s.roi?.pad,
              属性键:
                Array.isArray(s.write?.keys) && s.write.keys.length
                  ? s.write.keys.map(safe).join("、")
                  : target(s) === "attributes"
                    ? "全部属性"
                    : null,
              回写目标: s.write?.target_stage ?? (target(s) === "attributes" ? "root" : null),
              失败策略:
                s.on_failure === "drop_box" ? "丢弃父框（drop_box）" : "保留父框（keep_parent）",
            },
      ),
      ...stageParameters(s),
      ...(model ? modelFacts(model) : []),
      ...(project && model && target(s) !== "attributes"
        ? classMatches(project, model, s.class_filter, entry?.output_classes)
        : []),
    ];
    let link: Link | undefined;
    if (project && isId(entry?.version_id))
      link = { kind: "trained", projectId: project.id, id: entry.version_id };
    else if (isId(s.ml_backend_id)) link = { kind: "instance", id: s.ml_backend_id };
    return {
      id: `stage:${s.stage}:${i}`,
      values: {
        stage: isRoot ? `${s.stage} · 根` : `${s.stage} ← ${s.parent_stage}`,
        model: safe(s.model_id),
        state: issues[0] ?? "—",
        write,
        device: safe(model?.resource_profile?.device),
      },
      facts: info,
      link,
    };
  });
  const issueCount = stages.filter((s) => evidence.get(s)!.issues.length).length;
  rows.unshift({
    id: "graph",
    values: {
      stage: "管线",
      model: safe(name),
      state: problems[0] ?? `${issueCount} 个阶段有提示`,
      device: `${queue}（估算）`,
      write: "—",
    },
    facts: [
      ...problems.map((v) => fact("拓扑", v, "检查提示")),
      ...metadata,
      ...facts("拓扑", {
        根阶段: root?.stage,
        顺序: stages.map((s) => s.stage).join("、"),
        有提示的阶段: issueCount,
        快照估算队列: queue,
        分流规则: "非空且每个阶段都显式声明 CPU 才走 CPU；混用或缺失按 GPU 估算",
      }),
    ],
    link: ownerId ? { kind: "preannotation", projectId: ownerId } : undefined,
  });
  return collection(
    [
      ["stage", "阶段 ← 父"],
      ["model", "模型"],
      ["state", "检查提示"],
      ["write", "写入"],
      ["device", "设备"],
    ],
    rows,
    {
      summary: `${safe(name)} · ${stages.length} 阶段 · 仅按配置与能力快照检查，非派发结果 · i 查看参数`,
    },
  );
}
