import type { ProjectOut, ProjectPipelineOut } from "@yoao/api-types";
import type { Identity } from "../runtime/session.ts";
import { aiPage, learningPage } from "./ai-access.ts";
import {
  check,
  collection,
  facts,
  isId,
  query,
  safe,
  uuid,
  type Choice,
  type Route,
  type Row,
} from "./desk.ts";
import { graph, modality, ordered } from "./pipeline-graph.ts";
import {
  capabilities,
  enabledServices,
  media,
  modelChoices,
  pools,
  projectSettings,
  services,
  variants,
} from "./pipeline-models.ts";
import { executionScope } from "./pipeline-scope.ts";
import { fact, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

type Scope = ProjectPipelineOut["scope"];
const scopes = { private: "项目私有", organization: "组织共享", public: "全局公共" };
const modes = { image: "图像", video: "视频" };
type Filter = { scope?: Scope; mode?: keyof typeof modes; text?: string };

function visible(p: ProjectPipelineOut, actor: Identity, projectId?: string) {
  if (p.scope === "private")
    return (
      isId(p.project_id) &&
      p.organization_id == null &&
      (projectId === undefined || p.project_id === projectId) &&
      (actor.role === "super_admin" || p.created_by === actor.id)
    );
  return (
    p.project_id == null &&
    (p.scope === "organization"
      ? isId(p.organization_id)
      : p.scope === "public" && p.organization_id == null)
  );
}

function metadata(p: ProjectPipelineOut) {
  return facts("已保存管线", {
    名称: p.name,
    管线ID: uuid(p.id),
    可见范围: scopes[p.scope],
    所属项目: p.project_id,
    所属组织: p.organization_id,
    项目默认: p.is_default,
    创建人: p.created_by_name,
    创建者ID: uuid(p.created_by),
    使用次数: p.usage_count,
    创建时间: p.created_at,
    更新时间: p.updated_at,
  });
}

async function library(read: Request, actor: Identity, projectId?: string, scope?: Scope) {
  const items = (await read("/project-pipelines" + query({ scope }))) as ProjectPipelineOut[];
  check(Array.isArray(items));
  return items.filter((p) => (!scope || scope === p.scope) && visible(p, actor, projectId));
}

function compatible(p: ProjectPipelineOut, project: ProjectOut) {
  if (!p.stages.length) return false;
  if (media(project) === "video") return p.stages.length === 1;
  const root = p.stages.find((s) => s.parent_stage == null);
  return (
    root?.task !== "tracker" &&
    (root?.source as { data_type?: string } | undefined)?.data_type !== "video"
  );
}

function listPage(projectId: string | undefined, filter: Filter): Route {
  const load: Route["load"] = async (read, _cursor, actor) => {
    const project = projectId === undefined ? undefined : await projectSettings(read, projectId);
    const rows: Row[] = [];
    const keyword = filter.text?.toLowerCase();
    for (const p of await library(read, actor, projectId, filter.scope)) {
      if (project && !compatible(p, project)) continue;
      const stages = ordered(p.stages);
      const root = stages.find((s) => s.parent_stage == null);
      const mode = modality(root);
      if (filter.mode && !mode.startsWith(modes[filter.mode])) continue;
      if (
        keyword &&
        !safe(p.name).toLowerCase().includes(keyword) &&
        !stages.some((s) => `${safe(s.model_id)} ${safe(s.task)}`.toLowerCase().includes(keyword))
      )
        continue;
      rows.push({
        id: uuid(p.id),
        values: {
          name: safe(p.name),
          scope: scopes[p.scope] + (p.is_default ? " · 默认" : ""),
          mode,
          stages: stages.length,
          updated: safe(p.updated_at),
        },
        facts: [
          ...metadata(p),
          ...facts("拓扑", { 模态: mode, 阶段数: stages.length, 根阶段: root?.stage }),
          ...stages.map((s) =>
            fact(
              `阶段 ${s.stage}`,
              `${s.parent_stage == null ? "根" : `父 ${s.parent_stage}`} · ${safe(s.model_id)} · ${safe(s.task)}`,
              "依赖",
            ),
          ),
        ],
        link: { kind: "pipeline", id: p.id, projectId },
      });
    }
    const choices: Choice[] = [];
    for (const scope of [undefined, "private", "organization", "public"] as const) {
      choices.push({
        label: scope ? scopes[scope] : "全部可见范围",
        link: listPage(projectId, { ...filter, scope }),
      });
    }
    for (const mode of [undefined, "image", "video"] as const) {
      choices.push({
        label: mode ? modes[mode] : "全部模态",
        link: listPage(projectId, { ...filter, mode }),
      });
    }
    choices.push({ label: "清除筛选", link: pipelines(projectId) });
    return collection(
      [
        ["name", "管线"],
        ["scope", "范围"],
        ["mode", "模态"],
        ["stages", "阶段"],
        ["updated", "更新时间"],
      ],
      rows,
      {
        summary: [
          project ? safe(project.name) : "管线库",
          filter.scope ? scopes[filter.scope] : "全部范围",
          filter.mode ? modes[filter.mode] : "全部模态",
          filter.text && safe(filter.text),
        ]
          .filter(Boolean)
          .join(" · "),
        empty: "没有符合当前条件的已保存管线",
        choices,
      },
    );
  };
  const route =
    projectId === undefined
      ? aiPage("预标注管线库", load)
      : learningPage(projectId, "项目可选管线", load);
  return {
    ...route,
    search: {
      label: "搜索管线、模型 ID 或任务类型",
      value: filter.text ?? "",
      apply: (text) => listPage(projectId, { ...filter, text: text.trim() }),
    },
  };
}

export function pipelines(projectId?: string): Route {
  return listPage(projectId, {});
}

export function pipeline(id: string, projectId?: string): Route {
  const load: Route["load"] = async (read, _cursor, actor) => {
    const p = (await read(`/project-pipelines/${uuid(id)}`)) as ProjectPipelineOut;
    check(p?.id === id && visible(p, actor, projectId), "管线不可见或与所选项目不符，请返回刷新");
    const project = projectId === undefined ? undefined : await projectSettings(read, projectId);
    return graph(
      read,
      ordered(p.stages),
      p.name,
      metadata(p),
      project,
      project ? undefined : p.project_id,
    );
  };
  return projectId === undefined
    ? aiPage("管线阶段与依赖", load)
    : learningPage(projectId, "管线阶段与依赖", load);
}

function projectGraph(projectId: string): Route {
  return learningPage(projectId, "项目内嵌编排", async (read) => {
    const p = await projectSettings(read, projectId);
    check(p.preannotate_pipeline?.length, "项目已没有内嵌编排，请返回刷新");
    return graph(
      read,
      ordered(p.preannotate_pipeline),
      p.name,
      [fact("项目ID", projectId), ...(p.capability_warnings ?? []).map((w) => fact("能力提示", w))],
      p,
    );
  });
}

export function projectAI(projectId: string): Route {
  return learningPage(projectId, "项目预标注", async (read, _cursor, actor) => {
    const p = await projectSettings(read, projectId);
    const [enabled, saved] = await Promise.all([
      enabledServices(read, projectId),
      library(read, actor, projectId),
    ]);
    const primary = p.ml_backend_id ? enabled.get(p.ml_backend_id) : undefined;
    const preferred = primary ?? enabled.values().next().value;
    const type = media(p);
    const choices = saved.filter((row) => compatible(row, p));
    const defaultPlan = saved.find((row) => row.scope === "private" && row.is_default);
    const plan = defaultPlan ?? choices[0];
    const stages = ordered(plan?.stages ?? p.preannotate_pipeline ?? []);
    const root = stages.find((s) => s.parent_stage == null);
    const usePlan = stages.length > 0 && !(type === "video" && stages.length > 1);
    const mode = type === "lidar" ? "点云暂不支持批量预标注" : usePlan ? "已保存管线" : "单模型";
    const settings = [
      ...facts("项目设置", {
        项目: p.name,
        编号: p.display_id,
        项目ID: p.id,
        数据类型: p.data_type,
        场景模式: p.scene_mode,
        启用AI: p.ai_enabled,
        启用交互标注: p.ai_interactive_enabled,
        模型版本: p.model_version,
        框阈值: p.box_threshold,
        文本阈值: p.text_threshold,
        IoU去重阈值: p.iou_dedup_threshold,
        AI已完成任务: p.ai_completed_tasks,
      }),
      ...variants("项目默认变体", p.default_variants),
      ...(p.capability_warnings ?? []).map((w) => fact("能力提示", w)),
    ];
    if (type === "video")
      settings.push(
        ...facts("视频", {
          执行单元: "整段追踪或逐帧检测，仅支持单阶段",
          采样模式: p.video_sampling?.mode,
          目标帧率: p.video_sampling?.target_fps,
          帧间隔: p.video_sampling?.frame_step,
        }),
      );
    const rows = [
      section(
        "settings",
        "预标注设置",
        `AI ${p.ai_enabled ? "已启用" : "未启用"} · ${mode}`,
        settings,
      ),
      section(
        "primary",
        "项目主服务",
        primary ? safe(primary.name) : p.ml_backend_id ? "未在已启用服务中找到" : "未绑定",
        facts("服务选择", {
          主服务ID: p.ml_backend_id,
          主服务: primary?.name,
          登记状态: primary?.state,
          最近检查: primary?.last_checked_at,
          单模型初始候选: preferred?.name,
          候选服务ID: preferred?.id,
        }),
        primary ? capabilities(projectId, primary.id) : services(projectId),
      ),
      section(
        "plan",
        "初始方案",
        usePlan ? safe(plan?.name ?? "项目内嵌编排") : mode,
        facts("初始方案", {
          方式: mode,
          项目默认管线: defaultPlan?.name,
          管线候选: plan?.name,
          根阶段: root?.stage,
          根模型: root?.model_id,
          根服务ID: isId(root?.ml_backend_id) ? root.ml_backend_id : null,
          阶段数: stages.length,
          预测策略: "可跳过已有预测、覆盖或追加",
          选择依据: "按项目默认、首个兼容管线、内嵌编排依次选择；不含浏览器临时选择",
        }),
        plan
          ? { kind: "pipeline", id: uuid(plan.id), projectId }
          : p.preannotate_pipeline?.length
            ? projectGraph(projectId)
            : modelChoices(projectId),
      ),
      section(
        "pipelines",
        "可选管线",
        `${choices.length} 条`,
        facts("选择范围", {
          当前项目私有: choices.filter((c) => c.scope === "private").length,
          组织共享: choices.filter((c) => c.scope === "organization").length,
          全局公共: choices.filter((c) => c.scope === "public").length,
        }),
        pipelines(projectId),
      ),
    ];
    if (p.preannotate_pipeline?.length)
      rows.push(
        section(
          "embedded",
          "项目内嵌编排",
          `${p.preannotate_pipeline.length} 阶段`,
          [fact("阶段数", p.preannotate_pipeline.length)],
          projectGraph(projectId),
        ),
      );
    rows.push(
      section(
        "scope",
        "批量执行范围",
        "批次与未归批待标注任务",
        facts("范围", {
          批量: "待标注任务，未归批、已激活批次或未分派草稿；排除管理锁和编辑锁",
          工作台: "单个可编辑任务，由工作台重新校验权限、阶段与锁",
          任务总数: p.total_tasks,
        }),
        executionScope(projectId),
      ),
      section(
        "services",
        "模型服务与能力",
        `已启用 ${enabled.size} 个`,
        [fact("已启用", enabled.size)],
        services(projectId),
      ),
      section(
        "catalog",
        "目录模型与发布",
        "候选、当前发布与类别匹配",
        [fact("范围", "当前项目模型目录")],
        modelChoices(projectId),
      ),
      section(
        "pools",
        "服务池",
        "项目启用状态与成员数",
        [fact("范围", "当前项目可见服务池")],
        pools(projectId),
      ),
      section("jobs", "预标注作业", "项目作业记录", [fact("项目", p.name)], {
        kind: "predictionJobs",
        projectId,
      }),
      section("failures", "失败项", "项目预测失败记录", [fact("项目", p.name)], {
        kind: "failures",
        projectId,
      }),
      section("video", "视频作业", "项目视频任务记录", [fact("项目", p.name)], {
        kind: "videoJobs",
        projectId,
      }),
    );
    return sections(
      rows,
      `${safe(p.display_id)} · ${safe(p.name)} · 只读设置，初始方案不代表实际执行`,
    );
  });
}
