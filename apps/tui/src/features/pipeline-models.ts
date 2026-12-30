import type {
  BackendCapabilities,
  CatalogEntry,
  MLBackendOut,
  ModelCapability,
  ModelCatalogResponse,
  ProjectMLBackendList,
  ProjectMLBackendPoolList,
  ProjectOut,
} from "@yoao/api-types";
import { learningPage, parameters } from "./ai-access.ts";
import {
  check,
  collection,
  facts,
  limit,
  pageInfo,
  query,
  safe,
  uuid,
  type Route,
  type Row,
} from "./desk.ts";
import type { Fact } from "./model.ts";
import { fact, labelOf } from "./project-fields.ts";
import type { Request } from "./projects.ts";

export async function projectSettings(read: Request, projectId: string) {
  const project = (await read(`/projects/${uuid(projectId)}`)) as ProjectOut;
  check(project?.id === projectId, "返回的预标注设置与当前项目不符");
  if (project.ml_backend_id != null) uuid(project.ml_backend_id);
  return project;
}

export function media(p: ProjectOut) {
  if (p.type_key === "lidar" || ["lidar", "point_cloud", "pointcloud"].includes(p.data_type ?? ""))
    return "lidar";
  return p.data_type === "video" || p.type_key === "video-track" ? "video" : "image";
}

export async function enabledServices(read: Request, projectId: string) {
  const services = (await read(`/projects/${uuid(projectId)}/ml-backends`)) as MLBackendOut[];
  check(Array.isArray(services));
  const byId = new Map<string, MLBackendOut>();
  for (const service of services) {
    check(service?.project_id === projectId, "模型服务与当前项目不符");
    byId.set(uuid(service.id), service);
  }
  return byId;
}

export function snapshot(service: MLBackendOut | undefined): BackendCapabilities | undefined {
  const caps = service?.health_meta?.capabilities as BackendCapabilities | null | undefined;
  if (!caps) return undefined;
  check(caps.models == null || Array.isArray(caps.models));
  return caps;
}

export function variants(group: string, values: unknown) {
  return parameters(group, values).map((f) => {
    const token = /^[\p{L}\p{N}_.+-]{1,80}$/u.test(f.value) && !/\d+\.\d+\.\d+\.\d+/.test(f.value);
    return token ? f : { ...f, value: "[已隐藏]" };
  });
}

export function modelFacts(model: ModelCapability): Fact[] {
  return [
    ...facts("能力声明", {
      模型: model.display_name,
      模型ID: model.id,
      任务: model.task,
      模态: model.modality,
      架构: model.infra,
      设备: model.resource_profile?.device,
      可批量处理: model.resource_profile?.batchable,
      交互式: model.is_interactive,
      输入: model.supported_inputs?.map(safe).join("、"),
      默认输入: model.default_input_type,
      提示: model.supported_prompts?.map(safe).join("、"),
      几何输出: model.supported_geometric_outputs?.map(safe).join("、"),
      属性输出: model.output_attribute_types?.map(safe).join("、"),
      文本提示输出: model.supported_text_outputs?.map(safe).join("、"),
      追踪器: model.supported_trackers?.map(safe).join("、"),
      最大窗口帧数: model.max_window_frames,
    }),
    ...variants("模型默认变体", model.default_variants),
  ];
}

export function classMatches(
  project: ProjectOut,
  model: ModelCapability,
  selected?: number[] | null,
  outputs?: string[],
) {
  if (!model.classes?.length || !project.classes_config) return [];
  const names = new Map<string, string>();
  const aliases = new Map<string, string>();
  for (const [name, cfg] of Object.entries(project.classes_config)) {
    const target = name.trim();
    if (!target) continue;
    names.set(target.toLowerCase(), target);
    for (const part of cfg.alias?.split(/[,，;\n]/) ?? []) {
      const key = part.trim().toLowerCase();
      if (key && !aliases.has(key)) aliases.set(key, target);
    }
  }
  if (!names.size) return [];
  const filter = selected?.length ? new Set(selected) : undefined;
  const matches: Fact[] = [];
  let exact = 0,
    alias = 0,
    unmatched = 0;
  for (const { index, name } of model.classes) {
    if (typeof index !== "number" || typeof name !== "string" || (filter && !filter.has(index)))
      continue;
    const output = (outputs?.[index] ?? name).trim();
    const key = output.toLowerCase();
    const target = names.get(key) ?? aliases.get(key);
    if (names.has(key)) exact++;
    else if (target) alias++;
    else unmatched++;
    matches.push(
      fact(
        `${index} · ${safe(output)}`,
        target ? `${names.has(key) ? "同名" : "别名"} → ${safe(target)}` : "未匹配",
        "类别匹配",
      ),
    );
  }
  if (matches.length)
    matches.unshift(fact("类别匹配", `同名 ${exact} · 别名 ${alias} · 未匹配 ${unmatched}`));
  return matches;
}

function sourceMode(p: ProjectOut, m: ModelCapability) {
  if (media(p) === "lidar") return "点云暂不支持";
  if (m.resource_profile?.batchable === false) return "不支持批量";
  if (m.is_interactive) return "交互模型";
  const full = !m.supported_inputs?.length || m.supported_inputs.includes("full_image");
  const geometric = ["detect", "segment", "pose", "obb"].includes(m.task ?? "");
  if (media(p) === "video") {
    if (m.task === "tracker") return "整段追踪";
    const textBox =
      m.supported_prompts?.includes("text") &&
      (!m.supported_text_outputs?.length ||
        m.supported_text_outputs.some((v) => v === "box" || v === "both"));
    return full && (m.task === "detect" || (geometric && textBox)) ? "逐帧检测" : "非视频源";
  }
  return full && (geometric || m.task === "ocr" || m.task === "doc_layout")
    ? "整图候选"
    : "非整图源";
}

export function capabilities(projectId: string, id: string): Route {
  return learningPage(projectId, "推理能力快照", async (read) => {
    const service = (await read(`/projects/${projectId}/ml-backends/${uuid(id)}`)) as MLBackendOut;
    check(service?.id === id && service.project_id === projectId, "服务或项目不符，请重新选择");
    const project = await projectSettings(read, projectId);
    const caps = snapshot(service);
    const rows = (caps?.models ?? []).map((model, i): Row => {
      const mode = sourceMode(project, model);
      return {
        id: `model:${i}`,
        values: {
          model: safe(model.display_name ?? model.id),
          task: safe(model.task),
          mode,
          device: safe(model.resource_profile?.device),
        },
        facts: [fact("单模型入口", mode), ...modelFacts(model), ...classMatches(project, model)],
      };
    });
    rows.unshift({
      id,
      values: { model: safe(service.name), task: "服务", mode: safe(service.state), device: "—" },
      facts: [
        ...facts("模型服务", {
          名称: service.name,
          服务ID: id,
          主服务: project.ml_backend_id === id,
          状态: service.state,
          最近检查: service.last_checked_at,
          协议: caps?.protocol_version,
          版本: caps?.version,
          模型版本: caps?.model_version,
          输入: caps?.supported_inputs?.map(safe).join("、"),
          提示: caps?.supported_prompts?.map(safe).join("、"),
        }),
        ...(caps?.warnings ?? []).map((w) =>
          fact(`${safe(w.model_id)} · ${safe(w.field)}`, w.message, "声明警告"),
        ),
      ],
      link: { kind: "instance", id },
    });
    return collection(
      [
        ["model", "服务 / 模型"],
        ["task", "任务"],
        ["mode", "源模型用途"],
        ["device", "设备"],
      ],
      rows,
      {
        summary: caps?.models?.length
          ? "按已登记能力判断用途，未实时探测或验证可执行性"
          : "没有已登记的模型能力快照",
      },
    );
  });
}

export function services(projectId: string): Route {
  return learningPage(projectId, "项目模型服务", async (read) => {
    const project = await projectSettings(read, projectId);
    const data = (await read(
      `/projects/${projectId}/ml-backends/available`,
    )) as ProjectMLBackendList;
    check(Array.isArray(data?.items));
    return collection(
      [
        ["name", "模型服务"],
        ["use", "项目绑定"],
        ["state", "状态"],
        ["models", "声明模型"],
      ],
      data.items.map(({ backend, enabled, default_variants }): Row => {
        const id = uuid(backend?.id);
        check(backend.project_id == null || backend.project_id === projectId, "服务与当前项目不符");
        const primary = project.ml_backend_id === id;
        const models = snapshot(backend)?.models?.length;
        return {
          id,
          values: {
            name: safe(backend.name),
            use: `${primary ? "主服务 · " : ""}${enabled == null ? "未知" : enabled ? "已启用" : "未启用"}`,
            state: safe(backend.state),
            models: safe(models),
          },
          facts: [
            ...facts("绑定", {
              名称: backend.name,
              服务ID: id,
              主服务: primary,
              项目启用: enabled,
              状态: backend.state,
              模型数: models,
              最近检查: backend.last_checked_at,
            }),
            ...variants("项目变体", default_variants),
          ],
          link: enabled ? capabilities(projectId, id) : undefined,
        };
      }),
      { summary: "打开已启用服务查看推理能力和类别匹配", empty: "项目没有可见模型服务" },
    );
  });
}

export function pools(projectId: string): Route {
  return learningPage(projectId, "项目服务池", async (read, _cursor, actor) => {
    const project = await projectSettings(read, projectId);
    const data = (await read(
      `/projects/${projectId}/ml-backends/pools/available`,
    )) as ProjectMLBackendPoolList;
    check(Array.isArray(data?.items));
    return collection(
      [
        ["name", "服务池"],
        ["enabled", "项目启用"],
        ["pool", "池启用"],
        ["members", "成员数"],
      ],
      data.items.map(({ pool, enabled, default_variants }): Row => {
        const id = uuid(pool?.id);
        const legacy = pool.legacy_instance_id == null ? null : uuid(pool.legacy_instance_id);
        const primary = legacy != null && legacy === project.ml_backend_id;
        return {
          id,
          values: {
            name: `${primary ? "主服务 · " : ""}${safe(pool.name)}`,
            enabled: safe(enabled),
            pool: safe(pool.enabled),
            members: safe(pool.member_count),
          },
          facts: [
            ...facts("服务池", {
              名称: pool.name,
              池ID: id,
              项目启用: enabled,
              池启用: pool.enabled,
              成员数: pool.member_count,
              路由代次: pool.routing_generation,
              兼容实例ID: legacy,
              对应项目主服务: primary,
            }),
            ...variants("项目变体", default_variants),
          ],
          link: actor.role === "super_admin" ? { kind: "pool", id } : undefined,
        };
      }),
      { summary: "启用状态和成员数不代表推理就绪", empty: "项目没有可见服务池" },
    );
  });
}

export async function catalogPage(
  read: Request,
  projectId: string | undefined,
  cursor: string | null,
  source?: CatalogEntry["source"],
  size = limit,
  q?: string,
  status?: string,
) {
  const prefix = projectId === undefined ? "" : `/projects/${uuid(projectId)}`;
  const page = (await read(
    `${prefix}/model-catalog` +
      query({ source, status, q, limit: size, cursor, include_total: cursor === null }),
  )) as ModelCatalogResponse;
  const paging = pageInfo(page, cursor);
  for (const entry of page.items) {
    check(!source || entry.source === source, "目录模型来源不符");
    check(
      entry.source === "builtin"
        ? !entry.project && !entry.version_id
        : projectId && entry.project?.id === projectId,
      "目录模型与当前项目不符",
    );
    if (entry.source === "project_trained")
      check(entry.model_id === `trained:${uuid(entry.version_id)}`, "模型版本不符");
  }
  return { page, paging };
}

export function modelChoices(projectId: string, current = false, q = ""): Route {
  const route = learningPage(projectId, "预标注模型目录", async (read, cursor) => {
    const project = await projectSettings(read, projectId);
    const { page, paging } = await catalogPage(
      read,
      projectId,
      cursor,
      current ? "project_trained" : undefined,
      limit,
      q,
      current ? "current" : undefined,
    );
    const rows = page.items.map((entry): Row => {
      const m = entry.capabilities;
      const op = entry.operations.preannotate;
      const release =
        page.current_releases?.[entry.task] ??
        (entry.task === "detect" ? page.current_release : null);
      const ready = entry.placements?.find((p) => p.ready);
      const status = labelOf(
        {
          builtin: "内置",
          current: "当前发布",
          candidate: "候选",
          previous: "历史发布",
          archived: "已归档",
        },
        entry.publication,
      );
      const choice =
        media(project) === "image" &&
        ["detect", "segment", "pose", "obb"].includes(entry.task) &&
        !m.is_interactive &&
        !m.supported_prompts?.includes("text") &&
        m.resource_profile?.batchable !== false &&
        m.supported_geometric_outputs?.some((v) =>
          ["bbox", "polygon", "mask", "keypoint", "rotated_bbox"].includes(v),
        ) &&
        entry.publication !== "candidate" &&
        entry.publication !== "archived";
      const use = !choice
        ? "非目录候选"
        : op?.allowed == null
          ? "许可未知"
          : !op.allowed
            ? "未获准"
            : ready
              ? "目录候选"
              : "无就绪部署";
      const fields = [
        ...facts("目录", {
          名称: entry.name,
          发布状态: status,
          单模型入口: use,
          允许预标注: op?.allowed,
          原因: op?.reason,
          允许管线使用: entry.operations.pipeline?.allowed,
          管线原因: entry.operations.pipeline?.reason,
        }),
        ...variants("目录变体", entry.model_variants),
        ...modelFacts(m),
        ...classMatches(project, m, null, entry.output_classes),
      ];
      if (release?.entry_id === entry.id)
        fields.push(
          ...facts("当前发布绑定", {
            引用: release.model_id,
            代次: release.generation,
            实例ID: uuid(release.registry_id),
            部署ID: uuid(release.deployment_id),
          }),
        );
      for (const p of entry.placements ?? [])
        fields.push(
          ...facts(`部署 · ${safe(p.name)}`, {
            实例ID: uuid(p.registry_id),
            池ID: p.pool_id,
            目录就绪: p.ready,
            原因: p.reason,
          }),
        );
      return {
        id: safe(entry.id),
        values: { name: safe(entry.name), use, task: safe(entry.task), status },
        facts: fields,
        link: entry.version_id
          ? { kind: "trained", projectId, id: uuid(entry.version_id) }
          : ready
            ? { kind: "instance", id: uuid(ready.registry_id) }
            : undefined,
      };
    });
    return collection(
      [
        ["name", "模型"],
        ["use", "单模型入口"],
        ["task", "任务"],
        ["status", "发布"],
      ],
      rows,
      {
        ...paging,
        summary: `${current ? "当前项目发布" : "全部目录"} · ${media(project) === "image" ? "仅闭集图像几何模型可从目录选择" : "当前类型不支持从目录选择"} · 目录就绪不代表已执行`,
        empty: "未找到符合条件的模型",
        choices: [
          {
            label: current ? "全部目录" : "仅当前项目发布",
            link: modelChoices(projectId, !current, q),
          },
        ],
      },
    );
  });
  return {
    ...route,
    search: {
      label: "搜索模型名称或变体",
      value: q,
      apply: (text) => modelChoices(projectId, current, text.trim()),
    },
  };
}
