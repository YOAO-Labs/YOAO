import type { LineageNode, LineageOut, LineageUsage } from "@yoao/api-types";
import { learningPage } from "./ai-access.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  limit,
  query,
  safe,
  uuid,
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import { fact, section, sections } from "./project-fields.ts";

type Kind = LineageNode["kind"];
const kinds: Record<Kind, string> = {
  dataset: "冻结数据版本",
  run: "训练实验",
  attempt: "执行尝试",
  model: "候选模型",
  deployment: "部署检查",
  release: "历史发布",
  recipe: "项目配方",
  recipe_revision: "配方修订",
  evaluation: "逐样本评估",
};

const inputs: Record<string, [string, Kind?]> = {
  dataset_parent: ["父数据版本", "dataset"],
  training_data: ["训练数据", "dataset"],
  current_attempt: ["当前执行尝试", "attempt"],
  experiment: ["训练实验", "run"],
  exact_attempt: ["来源执行尝试", "attempt"],
  checkpoint_resume: ["续训来源", "attempt"],
  configuration_clone: ["配置克隆来源", "run"],
  clone_context_attempt: ["克隆时参考的尝试", "attempt"],
  recipe_configuration: ["采用的配方修订", "recipe_revision"],
  recipe: ["所属配方", "recipe"],
  weights_initialization: ["初始化权重来源", "model"],
  candidate: ["候选模型", "model"],
  published_candidate: ["发布的候选", "model"],
  published_deployment: ["发布时的部署", "deployment"],
  previous_selection: ["操作前的发布选择", "release"],
  rollback_target: ["回退目标", "release"],
  evaluation_candidate: ["评估的候选", "model"],
  evaluation_deployment: ["评估使用的部署", "deployment"],
  evaluation_data: ["冻结评估数据", "dataset"],
  frozen_provenance: ["冻结训练来源"],
  frozen_release: ["冻结发布身份"],
  frozen_evaluation: ["冻结评估身份"],
  configuration_origin: ["配置来源"],
};
const outputs: Record<string, [string, Kind | "usage"]> = {
  child_datasets: ["后续数据版本", "dataset"],
  runs: ["使用此数据的实验", "run"],
  attempts: ["执行历史", "attempt"],
  models: ["注册的候选", "model"],
  resumed_attempts: ["后续断点续训", "attempt"],
  deployments: ["部署检查", "deployment"],
  releases: ["发布记录", "release"],
  evaluations: ["逐样本评估", "evaluation"],
  subsequent_releases: ["后续发布选择", "release"],
  rollback_uses: ["采用此目标的回退", "release"],
  revisions: ["配方修订", "recipe_revision"],
  initialized_runs: ["由此权重初始化的实验", "run"],
  initialization_recipes: ["固定此权重的配方修订", "recipe_revision"],
  predictions: ["预标注使用量", "usage"],
};
const evidence: Record<string, string> = {
  run_id: "实验 ID",
  ordinal: "执行序号",
  generation: "发布代次",
  snapshot_digest: "快照摘要",
  config_digest: "训练配置摘要",
  spec_digest: "评估配置摘要",
  framework: "框架",
  weights_sha256: "权重 SHA-256",
  binding_digest: "类别绑定摘要",
  dataset_digest: "数据摘要",
  validation_digest: "验证基准摘要",
  checked_at: "最近检查时间",
  archived: "配方已归档",
  deletion_requested_at: "删除请求时间",
  frozen_run_id: "冻结实验 ID",
  frozen_attempt_id: "冻结尝试 ID",
  frozen_dataset_id: "冻结数据 ID",
  frozen_dataset_digest: "冻结数据摘要",
  frozen_validation_digest: "冻结验证基准",
  frozen_config_digest: "冻结配置摘要",
  frozen_model_version_id: "冻结候选 ID",
  frozen_deployment_id: "冻结部署 ID",
  frozen_sha256: "冻结权重 SHA-256",
  frozen_reference_digest: "冻结引用摘要",
  frozen_project_id: "冻结项目 ID",
  initialization_model_id: "初始化模型引用",
  initialization_kind: "初始化方式",
  initialization_project_id: "初始化来源项目",
  initialization_model_version_id: "初始化来源模型",
  initialization_run_id: "初始化来源实验",
  initialization_attempt_id: "初始化来源尝试",
  initialization_source_digest: "初始化来源摘要",
  initialization_policy_digest: "初始化资格摘要",
};

function identity(node: LineageNode, kind: Kind) {
  check(node?.kind === kind, "谱系节点类型与关系不符");
  const fields = facts(kinds[kind], {
    名称: node.name,
    类型: kind,
    ID: uuid(node.id),
    状态: node.status,
    创建时间: node.created_at,
  });
  for (const [key, value] of Object.entries(node.facts ?? {})) {
    if (Object.hasOwn(evidence, key)) fields.push(fact(evidence[key], value, "身份与来源"));
  }
  return fields;
}

function destination(projectId: string, { kind, id }: LineageNode): Link | undefined {
  if (kind === "dataset") return { kind: "version", projectId, id };
  if (kind === "model") return { kind: "trained", projectId, id };
  if (kind === "run" || kind === "recipe" || kind === "evaluation") return { kind, projectId, id };
}

function usagePage(usage: LineageUsage | null | undefined) {
  check(usage && typeof usage.truncated === "boolean", "服务器未返回预标注使用量");
  const n = usage.retained_count;
  const amount = n == null ? "无法核对" : `${usage.truncated ? "至少 " : ""}${count(n)} 条`;
  return details(
    facts("预标注使用量", {
      可核对的结果: amount,
      达到读取上限: usage.truncated,
      读取上限: usage.limit,
      统计范围:
        usage.scope === "retained_attributable_predictions"
          ? "仍保留且能核对到此模型的结果"
          : usage.scope,
      不可用原因:
        usage.unavailable_reason === "candidate_identity_incomplete"
          ? "权重或类别绑定身份不完整"
          : usage.unavailable_reason,
    }),
    { summary: "不含已删除或无法核对的结果。0 条不代表模型从未使用。" },
  );
}

function relationPage(projectId: string, kind: Kind, id: string, relation: string): Route {
  check(Object.hasOwn(outputs, relation), "不支持此谱系关系");
  const [name, target] = outputs[relation];
  return learningPage(projectId, `模型谱系 · ${name}`, async (read, cursor) => {
    check(target !== "usage" || (kind === "model" && cursor === null), "预标注使用量不支持分页");
    const page = (await read(
      `/projects/${projectId}/model-lineage/${kind}/${id}` + query({ limit, relation, cursor }),
    )) as LineageOut;
    check(
      page.node?.kind === kind &&
        page.node.id === id &&
        page.relation === relation &&
        page.sections.includes(relation),
      "返回的谱系记录与所选关系不符",
    );
    if (target === "usage") return usagePage(page.usage);
    const nextCursor = page.next_cursor ?? null;
    check(
      nextCursor === null ||
        (typeof nextCursor === "string" && nextCursor !== "" && nextCursor !== cursor),
      "谱系分页游标无效",
    );
    check(Array.isArray(page.items));
    return collection(
      [
        ["name", kinds[target]],
        ["status", "状态"],
        ["created", "创建时间"],
        ["id", "ID"],
      ],
      page.items.map(
        (item): Row => ({
          id: item.id,
          values: {
            name: safe(item.name),
            status: safe(item.status),
            created: safe(item.created_at),
            id: uuid(item.id),
          },
          facts: identity(item, target),
          link: { kind: "lineage", projectId, nodeKind: target, id: item.id },
        }),
      ),
      {
        summary: `${kinds[kind]} · ${safe(page.node.name)} · ${id}`,
        total: null,
        nextCursor,
        empty: "没有可用的相关记录",
      },
    );
  });
}

export function lineage(projectId: string, nodeKind: string, id: string): Route {
  check(Object.hasOwn(kinds, nodeKind), "无法识别谱系节点类型");
  const kind = nodeKind as Kind;
  return learningPage(projectId, `模型谱系 · ${kinds[kind]}`, async (read, cursor) => {
    check(cursor === null, "请选择具体的谱系关系再翻页");
    const page = (await read(
      `/projects/${projectId}/model-lineage/${kind}/${uuid(id)}` + query({ limit }),
    )) as LineageOut;
    check(
      page.node?.kind === kind && page.node.id === id && page.relation == null,
      "返回的谱系节点与当前记录不符",
    );
    check(Array.isArray(page.inputs) && Array.isArray(page.sections));
    const rows = [
      section(
        "node",
        kinds[kind],
        safe(page.node.name),
        identity(page.node, kind),
        destination(projectId, page.node),
      ),
    ];
    for (const { relation, target, gap } of page.inputs) {
      check(Object.hasOwn(inputs, relation), "无法识别谱系来源关系");
      const [name, expected] = inputs[relation];
      if (!target) {
        rows.push(section(relation, name, safe(gap), [fact("来源缺口", gap, name)]));
        continue;
      }
      check(expected && !gap, "谱系来源记录不一致");
      rows.push(
        section(relation, name, `${safe(target.name)} · ${target.id}`, identity(target, expected), {
          kind: "lineage",
          projectId,
          nodeKind: expected,
          id: target.id,
        }),
      );
    }
    for (const relation of page.sections) {
      const link = relationPage(projectId, kind, id, relation);
      rows.push(
        section(
          relation,
          outputs[relation][0],
          "查看使用记录",
          [fact("来源 ID", id), fact("关系", relation)],
          link,
        ),
      );
    }
    return sections(rows, `${id} · ${page.inputs.length ? "来源与使用" : "未保存来源记录"}`);
  });
}
