import type {
  TrainingInitializationEligibility,
  TrainingOrigin,
  TrainingRecipeOut,
  TrainingRecipePage,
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
  type Link,
  type Route,
  type Row,
} from "./desk.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import { parameterFacts, tasks } from "./recipe-options.ts";

export type Snapshot = {
  framework?: string;
  framework_version?: string;
  base_model?: { id: string; family?: string; sha256?: string };
  initialization?: TrainingInitializationEligibility["pin"];
  configuration?: {
    identity: {
      schema_id: string;
      schema_digest: string;
      adapter_revision: number;
      task: string;
      model_family: string;
    };
    user_values: Record<string, unknown>;
    effective_values: Record<string, unknown>;
    inactive_fields?: string[];
  };
};
type Origin = TrainingOrigin & {
  label?: string;
  ordinal?: number;
  modified?: boolean;
  source_dataset_id?: string;
};

export function lineage(projectId: string, nodeKind: string, id: string, label: string) {
  return section(`lineage:${nodeKind}:${id}`, label, id, facts(label, { 节点ID: uuid(id) }), {
    kind: "lineage",
    projectId,
    nodeKind,
    id,
  });
}

export function versionRow(projectId: string, id: string, name: string) {
  return section(`${name}:${id}`, name, id, facts(name, { 冻结版本ID: uuid(id) }), {
    kind: "version",
    projectId,
    id,
  });
}

export function originRows(
  projectId: string,
  origin?: Record<string, unknown> | null,
  available = true,
): Row[] {
  if (!origin) return [];
  const o = origin as Origin;
  check(o.kind === "recipe" || o.kind === "clone", "无法识别训练配置来源");
  const info = facts("配置来源", { 名称: o.label, 来源摘要: o.digest, 已修改: o.modified });
  if (o.kind === "recipe") {
    const id = uuid(o.recipe_id);
    const revisionId = uuid(o.revision_id);
    return [
      section(
        "origin",
        "来源配方修订",
        safe(o.label ?? revisionId),
        [...info, ...facts("配方", { 配方ID: id, 修订ID: revisionId, 修订号: o.ordinal })],
        revision(projectId, id, revisionId, o.digest),
      ),
    ];
  }
  const id = uuid(o.run_id);
  const rows = [
    section(
      "origin",
      "来源实验",
      safe(o.label ?? id),
      [...info, ...facts("实验", { 实验ID: id, 尝试ID: o.attempt_id })],
      available ? { kind: "run", projectId, id } : undefined,
    ),
  ];
  if (available && o.attempt_id != null)
    rows.push(lineage(projectId, "attempt", o.attempt_id, "来源尝试谱系"));
  if (o.source_dataset_id != null)
    rows.push(versionRow(projectId, o.source_dataset_id, "来源实验数据"));
  return rows;
}

export function snapshotRows(
  projectId: string,
  snapshot: Snapshot,
  modelId?: string | null,
): Row[] {
  const { base_model: base, configuration: config, initialization } = snapshot;
  const identity = config?.identity;
  const rows = [
    section("template", "训练模板", `${safe(snapshot.framework)} · ${safe(base?.id)}`, [
      ...facts("训练模板", {
        训练器: snapshot.framework,
        版本: snapshot.framework_version,
        基础模型: base?.id,
        系列: base?.family ?? identity?.model_family,
        权重摘要: base?.sha256,
      }),
      ...(identity
        ? facts("参数定义", {
            任务: labelOf(tasks, identity.task),
            定义ID: identity.schema_id,
            定义摘要: identity.schema_digest,
            适配器修订: identity.adapter_revision,
          })
        : []),
    ]),
  ];
  const source = initialization?.model_version_id;
  if (source != null || modelId != null) {
    check(
      !initialization ||
        (initialization.project_id === projectId && (modelId == null || source === modelId)),
      "初始化模型与项目或冻结来源不符",
    );
    const id = uuid(source ?? modelId);
    rows.push(
      section(
        "initialization",
        "初始化模型",
        safe(initialization?.model_name ?? id),
        facts("初始化", {
          模型版本ID: id,
          来源摘要: initialization?.source_digest,
          实验ID: initialization?.run_id,
          尝试ID: initialization?.attempt_id,
        }),
        { kind: "trained", projectId, id },
      ),
    );
    if (initialization)
      rows.push(
        versionRow(projectId, initialization.dataset_id, "初始化来源数据"),
        lineage(projectId, "attempt", initialization.attempt_id, "初始化来源谱系"),
      );
  }
  if (config) {
    const overrides = parameterFacts("自定义参数", config.user_values);
    const effective = parameterFacts("解析值", config.effective_values);
    const inactive = config.inactive_fields;
    rows.push(
      section(
        "overrides",
        "自定义参数",
        `${overrides.length} 项可显示`,
        overrides.length ? overrides : facts("自定义参数", { 参数: "无可显示的自定义值" }),
      ),
      section(
        "effective",
        "解析后的参数",
        `${effective.length} 项可显示${inactive ? ` · ${inactive.length} 项未启用` : ""}`,
        [
          ...facts("未启用", { 参数键: inactive ? inactive.map(safe).join("、") || "无" : null }),
          ...effective,
        ],
      ),
    );
  }
  return rows;
}

function validate(item: TrainingRecipeOut, projectId: string, id?: string) {
  const rev = item?.revision;
  check(
    item?.project_id === projectId &&
      rev?.project_id === projectId &&
      rev.recipe_id === uuid(item.id) &&
      (id == null || item.id === id),
    "配方或修订不属于当前项目与选择",
  );
  uuid(rev.id);
  check(
    count(rev.ordinal) > 0 &&
      rev.ordinal <= count(item.head_revision) &&
      typeof item.archived === "boolean" &&
      typeof item.compatible === "boolean" &&
      typeof item.source_available === "boolean",
  );
}

function metadata(item: TrainingRecipeOut) {
  const rev = item.revision;
  return facts("配方", {
    名称: rev.name,
    说明: rev.description,
    配方ID: item.id,
    修订号: rev.ordinal,
    最新修订: item.head_revision,
    修订ID: rev.id,
    已归档: item.archived,
    与当前目录兼容: item.compatible,
    不兼容原因: item.incompatibility,
    来源可用: item.source_available,
    快照摘要: rev.snapshot_digest,
    创建人ID: rev.creator_id,
    创建时间: rev.created_at,
  });
}

function library(projectId: string, includeArchived: boolean, recipeId?: string): Route {
  return learningPage(projectId, recipeId ? "配方修订历史" : "训练配方", async (read, cursor) => {
    const suffix = recipeId ? `/${uuid(recipeId)}/revisions` : "";
    const params = query({
      limit,
      cursor,
      include_archived: recipeId ? undefined : includeArchived,
    });
    const page = (await read(
      `/projects/${projectId}/training-recipes${suffix}${params}`,
    )) as TrainingRecipePage;
    const info = pageInfo(page, cursor);
    return collection(
      [
        ["name", "配方名称"],
        ["status", "状态"],
        ["ordinal", "修订"],
        ["reason", "不兼容原因"],
        ["created_at", "创建时间"],
      ],
      page.items.map((item): Row => {
        validate(item, projectId, recipeId);
        const { id, revision: rev } = item;
        check(
          recipeId || (rev.ordinal === item.head_revision && (includeArchived || !item.archived)),
          "返回的配方与筛选不符",
        );
        const state = item.archived ? "已归档" : item.compatible ? "兼容" : "不兼容";
        return {
          id: recipeId ? rev.id : id,
          values: {
            name: safe(rev.name),
            status: state,
            ordinal: `${rev.ordinal} / ${item.head_revision}`,
            reason: safe(item.incompatibility),
            created_at: safe(rev.created_at),
          },
          facts: metadata(item),
          link: recipeId
            ? revision(projectId, id, rev.id, rev.snapshot_digest)
            : { kind: "recipe", projectId, id },
        };
      }),
      {
        ...info,
        summary: recipeId
          ? "修订号 / 最新修订 · 选择修订查看当时的配置"
          : includeArchived
            ? "含已归档配方"
            : "未归档配方",
        empty: recipeId ? "此配方暂无修订" : "当前范围暂无训练配方",
        choices: recipeId
          ? undefined
          : [
              {
                label: includeArchived ? "仅未归档" : "含已归档配方",
                link: library(projectId, !includeArchived),
              },
            ],
      },
    );
  });
}

function revision(projectId: string, id: string, revisionId?: string, digest?: string): Route {
  return learningPage(projectId, revisionId ? "配方修订" : "训练配方详情", async (read) => {
    const params = query({ revision_id: revisionId == null ? undefined : uuid(revisionId) });
    const item = (await read(
      `/projects/${projectId}/training-recipes/${uuid(id)}${params}`,
    )) as TrainingRecipeOut;
    validate(item, projectId, id);
    const rev = item.revision;
    check(
      revisionId == null
        ? rev.ordinal === item.head_revision
        : rev.id === revisionId && rev.snapshot_digest === digest,
      "配方修订或摘要不一致，请返回刷新",
    );
    const state = item.archived ? "已归档" : item.compatible ? "兼容" : "不兼容";
    const rows = [
      section(
        "recipe",
        "配方信息",
        item.incompatibility ? safe(item.incompatibility) : state,
        metadata(item),
      ),
    ];
    if (revisionId == null) {
      rows.push(
        section(
          "history",
          "修订历史",
          `最新修订 ${item.head_revision}`,
          facts("修订", { 最新修订: item.head_revision }),
          library(projectId, true, id),
        ),
      );
    } else {
      const link: Link = { kind: "recipe", projectId, id };
      rows.push(
        section(
          "head",
          "查看最新修订",
          `修订 ${item.head_revision}`,
          facts("修订", { 最新修订: item.head_revision }),
          link,
        ),
      );
    }
    return sections(
      [
        ...rows,
        ...originRows(projectId, rev.origin, item.source_available),
        ...snapshotRows(projectId, rev.snapshot, rev.initialization_model_id),
        lineage(projectId, "recipe_revision", rev.id, "修订谱系"),
        lineage(projectId, "recipe", id, "配方谱系"),
      ],
      `${safe(rev.name)} · 修订 ${rev.ordinal} / ${item.head_revision} · ${state}`,
    );
  });
}

export function recipes(projectId: string): Route {
  return library(projectId, false);
}

export function recipe(projectId: string, id: string): Route {
  return revision(projectId, id);
}
