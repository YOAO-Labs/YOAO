import type {
  CatalogEntry,
  ModelCatalogResponse,
  ProtocolCapabilitiesResponse,
} from "@yoao/api-types";
import { aiPage, learningPage, parameters } from "./ai-access.ts";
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
import { modelFacts, names, text } from "./market-fields.ts";
import { labelOf, section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

const publications = {
  builtin: "内置",
  candidate: "候选",
  current: "当前发布",
  previous: "曾发布",
  archived: "已停用",
};
const sources = { builtin: "内置模型", project_trained: "项目训练" };
const operations = {
  view: "查看",
  preannotate: "预标注",
  pipeline: "管线",
  workbench: "工作台",
  trial: "试用",
  publish: "发布",
};
const classSources = {
  checkpoint: "来自权重",
  training_config: "训练配置",
  builtin_manifest: "预置声明",
  request_prompt: "根据请求提示确定",
};
const verification = {
  verified: "已核验",
  declared: "仅声明",
  uninspected: "待核验",
  unavailable: "无法核验",
  mismatch: "类别不一致",
  request_defined: "由请求确定",
};

type Filters = { project_id?: string; task?: string; source?: string; status?: string; q?: string };
function scopedPage(filters: Filters, title: string, load: Route["load"]) {
  return filters.project_id ? learningPage(filters.project_id, title, load) : aiPage(title, load);
}

async function readCatalog(read: Request, filters: Filters, cursor: string | null) {
  const path = `/model-catalog${query({ ...filters, limit, cursor, include_total: cursor === null })}`;
  const data = (await read(path)) as ModelCatalogResponse;
  const paging = pageInfo(data, cursor);
  if (filters.project_id)
    check(
      data.projects?.every((p) => p.id === filters.project_id),
      "模型目录与所选项目不符",
    );
  for (const e of data.items) {
    check(
      typeof e.id === "string" &&
        e.id.length &&
        typeof e.operations?.preannotate?.allowed === "boolean",
    );
    check(
      (!filters.task || e.task === filters.task) &&
        (!filters.source || e.source === filters.source) &&
        (!filters.status || e.publication === filters.status),
      "模型与筛选条件不符，请刷新目录",
    );
    if (e.source === "project_trained") {
      const owner = uuid(e.project?.id);
      uuid(e.version_id);
      check(!filters.project_id || owner === filters.project_id, "模型不属于当前项目，请刷新目录");
    } else check(e.source === "builtin" && !e.project && !e.version_id);
  }
  return { data, paging };
}

function variants(e: CatalogEntry) {
  return parameters("规格", e.model_variants ?? {}).map((f) => ({ ...f, value: text(f.value) }));
}

function entryFacts(e: CatalogEntry, spec = variants(e)) {
  const meta = e.class_metadata;
  return [
    ...facts("目录", {
      名称: text(e.name),
      来源: sources[e.source],
      项目: text(e.project?.name),
      "项目 ID": e.project?.id,
      发布状态: publications[e.publication],
      "版本 ID": e.version_id,
      "目录 ID": text(e.id),
      任务: text(e.task),
      媒体类型: text(e.media_type),
      框架: text(e.framework),
    }),
    ...spec,
    ...facts("输出类别", {
      来源: labelOf(classSources, meta.class_source),
      核验: labelOf(verification, meta.verification_status),
      类别: names(e.output_classes),
      核验时间: meta.inspected_at,
      加载器版本: text(meta.loader_version),
      类别摘要: text(meta.classes_digest),
      "权重 SHA-256": text(meta.artifact_sha256),
    }),
    ...Object.entries(operations).flatMap(([key, label]) => {
      const op = e.operations[key];
      return op
        ? facts(label, { 允许: op.allowed, 原因码: text(op.reason_code), 原因: text(op.reason) })
        : [];
    }),
    ...modelFacts(e.capabilities),
  ];
}

function entryDetails(filters: Filters, cursor: string | null, id: string, owner?: string) {
  return scopedPage(filters, "型号与部署", async (read) => {
    const { data } = await readCatalog(read, filters, cursor);
    const e = data.items.find((x) => x.id === id);
    check(e && e.project?.id === owner, "当前页已找不到这个型号，请返回刷新目录");
    const rows = [section("entry", text(e.name), publications[e.publication], entryFacts(e))];
    const projectId = owner ?? filters.project_id;
    if (owner && e.version_id && e.operations.view?.allowed)
      rows.push(
        section(
          "version",
          "训练模型版本",
          text(e.project?.name),
          facts("版本", { "版本 ID": e.version_id }),
          { kind: "trained", projectId: owner, id: e.version_id },
        ),
      );
    if (projectId && e.operations.preannotate.allowed)
      rows.push(
        section(
          "project",
          "项目预标注",
          "查看管线与作业",
          facts("项目", { "项目 ID": projectId }),
          { kind: "preannotation", projectId },
        ),
      );
    const release = data.current_releases?.[e.task] ?? data.current_release;
    if (filters.project_id && release?.entry_id === e.id)
      rows.push(
        section(
          "release",
          "项目当前发布",
          `第 ${count(release.generation)} 代`,
          facts("当前发布", {
            代次: release.generation,
            "部署 ID": uuid(release.deployment_id),
            "实例 ID": uuid(release.registry_id),
          }),
          { kind: "instance", id: release.registry_id },
        ),
      );
    const pools = new Set<string>();
    for (const [i, p] of (e.placements ?? []).entries()) {
      const registryId = uuid(p.registry_id);
      check(typeof p.ready === "boolean");
      rows.push(
        section(
          `deployment:${i}`,
          text(p.name),
          p.ready ? "部署就绪" : text(p.reason ?? "部署未就绪"),
          facts("部署", {
            "实例 ID": registryId,
            "服务池 ID": p.pool_id,
            "部署 ID": p.deployment_id,
            部署就绪: p.ready,
            原因码: text(p.reason_code),
            原因: text(p.reason),
          }),
          { kind: "instance", id: registryId },
        ),
      );
      if (p.pool_id != null) pools.add(uuid(p.pool_id));
    }
    for (const poolId of pools)
      rows.push(
        section(`pool:${poolId}`, "部署服务池", poolId, facts("服务池", { "服务池 ID": poolId }), {
          kind: "pool",
          id: poolId,
        }),
      );
    return sections(
      rows,
      e.placements?.length ? "部署就绪与项目可用性分别判断，按 i 查看使用限制" : "尚无部署实例",
    );
  });
}

async function readProtocol(read: Request) {
  const data = (await read("/ml-capabilities/protocol")) as ProtocolCapabilitiesResponse;
  check(
    Array.isArray(data?.tasks) && Array.isArray(data.modalities) && Array.isArray(data.geometries),
  );
  return data;
}

export function catalog(filters: Filters = {}): Route {
  return {
    ...scopedPage(filters, "模型目录", async (read, cursor) => {
      const [{ data, paging }, protocol] = await Promise.all([
        readCatalog(read, filters, cursor),
        readProtocol(read),
      ]);
      const choices: Choice[] = [];
      function add(label: string, patch: Filters, hint?: string) {
        choices.push({ label, hint, link: catalog({ ...filters, ...patch }) });
      }
      add("全部来源", { source: undefined });
      for (const [source, label] of Object.entries(sources)) add(label, { source });
      add("全部发布状态", { status: undefined });
      for (const [status, label] of Object.entries(publications))
        add(`发布状态 · ${label}`, { status });
      add("全部任务", { task: undefined });
      const tasks = new Map<string, string>();
      for (const task of protocol.tasks) {
        tasks.set(task.id, text(task.label));
        add(`任务 · ${text(task.label)}`, { task: task.id }, text(task.id));
      }
      add("全部可管理项目", { project_id: undefined });
      let projectName = filters.project_id;
      for (const p of data.projects ?? []) {
        const project_id = uuid(p.id);
        if (filters.project_id) {
          projectName = text(p.name);
        } else add(`项目 · ${text(p.name)}`, { project_id }, project_id);
      }
      const rows = data.items.map((e): Row => {
        const spec = variants(e);
        const use = e.operations.preannotate;
        return {
          id: text(e.id),
          values: {
            name: text(e.name),
            spec: spec.map((v) => v.value).join(" / ") || "默认",
            status: use.allowed ? "可用" : text(use.reason ?? "不可用"),
            task: tasks.get(e.task) ?? text(e.task),
            source: text(e.project?.name ?? sources[e.source]),
            publication: publications[e.publication],
            classes: labelOf(verification, e.class_metadata.verification_status),
          },
          facts: entryFacts(e, spec),
          link: entryDetails(filters, cursor, e.id, e.project?.id),
        };
      });
      const summary = [
        projectName ?? "全部可管理项目",
        filters.task && (tasks.get(filters.task) ?? text(filters.task)),
        filters.source && labelOf(sources, filters.source),
        filters.status && labelOf(publications, filters.status),
        filters.q && `搜索「${text(filters.q)}」`,
        "每行一个规格或版本",
      ]
        .filter(Boolean)
        .join(" · ");
      return collection(
        [
          ["name", "模型"],
          ["spec", "规格"],
          ["status", "预标注"],
          ["task", "任务"],
          ["source", "来源"],
          ["publication", "发布状态"],
          ["classes", "类别"],
        ],
        rows,
        { ...paging, summary, choices, empty: "没有匹配的型号，按 f 切换范围或 / 修改搜索" },
      );
    }),
    search: {
      label: "搜索模型名称或规格",
      value: filters.q ?? "",
      apply: (q) => {
        check(Array.from(q.trim()).length <= 200, "搜索内容不能超过 200 个字符");
        return catalog({ ...filters, q: q.trim() });
      },
    },
  };
}

export function protocol(q = "", task?: string): Route {
  return {
    ...aiPage("协议能力", async (read) => {
      const [data, models] = await Promise.all([
        readProtocol(read),
        read("/model-catalog?limit=1") as Promise<ModelCatalogResponse>,
      ]);
      const terms = (keys: string[], list: { id: string; label: string }[]) =>
        keys.map((k) => text(list.find((x) => x.id === k)?.label ?? k)).join("、") || "由模型声明";
      const rows: Row[] = [];
      for (const item of data.tasks) {
        if (task && task !== item.id) continue;
        if (
          ![item.label, item.id, item.summary, ...item.typical_models]
            .join(" ")
            .toLowerCase()
            .includes(q.toLowerCase())
        )
          continue;
        const inputs = terms(item.default_modalities, data.modalities);
        const outputs = terms(item.default_geometry, data.geometries);
        const n = models.task_counts ? count(models.task_counts[item.id] ?? 0) : null;
        rows.push({
          id: text(item.id),
          values: { name: text(item.label), inputs, outputs, count: safe(n) },
          facts: [
            ...facts("协议能力", {
              任务: text(item.id),
              用途: text(item.summary),
              适用输入: inputs,
              标注输出: outputs,
              参考模型: names(item.typical_models),
              接口约定: text(item.protocol_notes),
              目录规格数: n,
            }),
            ...(item.suggested_backends ?? []).flatMap((s) =>
              facts("参考实现", { 名称: text(s.name), 说明: text(s.summary), 框架: text(s.infra) }),
            ),
          ],
          link: catalog({ task: item.id }),
        });
      }
      return collection(
        [
          ["name", "任务"],
          ["inputs", "适用输入"],
          ["outputs", "标注输出"],
          ["count", "规格数"],
        ],
        rows,
        {
          summary: `${text(data.version)} · 协议支持不代表已部署，回车查看对应型号`,
          empty: "没有匹配的任务，按 f 切换任务或 / 修改搜索",
          choices: [
            { label: "全部任务", link: protocol(q) },
            ...data.tasks.map((t) => ({
              label: text(t.label),
              hint: text(t.id),
              link: protocol(q, t.id),
            })),
          ],
        },
      );
    }),
    search: {
      label: "搜索任务、协议标识或参考模型",
      value: q,
      apply: (value) => protocol(value.trim(), task),
    },
  };
}
