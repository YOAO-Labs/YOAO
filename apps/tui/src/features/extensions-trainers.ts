import type { TrainerPluginRecord } from "@yoao/api-types";
import { check, collection, count, facts, uuid, type Route, type Row } from "./desk.ts";
import {
  caption,
  code,
  constraints,
  flag,
  inventory,
  modes,
  named,
  number,
  object,
  optionFacts,
  optionKey,
  scalar,
  sha,
  stamp,
  strings,
  tiers,
  trainerId,
  trainerStates,
} from "./extensions-common.ts";
import { artifactFacts, qualification, trials } from "./extensions-trials.ts";
import { governancePage } from "./governance-access.ts";
import type { Fact } from "./model.ts";
import { section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";
import { parameterFacts } from "./recipe-options.ts";

const base = "/admin/trainer-plugins";
const capabilities = {
  train: "训练",
  evaluate: "评估",
  preview: "增强预览",
  export_weights: "导出权重",
};
const fieldStates = {
  editable: "支持编辑",
  "platform-managed": "平台管理",
  inapplicable: "不适用",
  unqualified: "尚未验证",
};
type Reference = { plugin: string; id: string; digest: string };

function trainingTasks(values: unknown) {
  check(Array.isArray(values) && values.length);
  return strings(values, (v) =>
    v === "detect" ? "目标检测" : v === "segment" ? "实例分割" : code(v),
  );
}

function protocol(value: unknown) {
  return value === "yoao-trainer/v1" ? value : code(value);
}

function overview(item: TrainerPluginRecord) {
  const plugin = trainerId(item?.plugin_id),
    id = uuid(item.id);
  check(
    typeof item.display_name === "string" && item.display_name.trim() && count(item.revision) > 0,
  );
  check(
    Array.isArray(item.capabilities) &&
      item.capabilities.length &&
      typeof item.capabilities_digest === "string" &&
      /^[a-f0-9]{64}$/.test(item.capabilities_digest),
  );
  const name = caption(item.display_name),
    tier = named(tiers, item.source_tier);
  const status = named(trainerStates, item.status),
    mode = named(modes, item.execution_mode);
  const snapshot = object(item.capabilities_snapshot);
  check(
    snapshot.framework_id === item.framework_id &&
      snapshot.protocol_version === item.protocol_version,
    "能力快照与训练框架或协议不符",
  );
  check(Array.isArray(snapshot.architectures) && snapshot.architectures.length);
  const tasks = trainingTasks(snapshot.supported_tasks),
    framework = code(item.framework_id);
  const caps = strings(item.capabilities, (v) => named(capabilities, v));
  const fields = [
    ...facts("登记", {
      名称: name,
      "插件 ID": plugin,
      "登记 ID": id,
      插件版本: code(item.version),
      状态: status,
      修订: item.revision,
      说明: caption(item.description),
      来源: tier,
      发布者: caption(item.publisher),
      许可证: caption(item.license),
      运行方式: mode,
      协议: protocol(item.protocol_version),
      框架: framework,
      框架版本: code(snapshot.framework_version),
      能力: caps,
      任务: tasks,
      架构数: snapshot.architectures.length,
      数据契约: strings(snapshot.supported_dataset_contracts),
      "能力快照 SHA-256": item.capabilities_digest,
    }),
    ...facts("生命周期", {
      创建时间: stamp(item.created_at),
      更新时间: stamp(item.updated_at),
      通过核验: stamp(item.qualified_at),
      启用时间: stamp(item.enabled_at),
      停用时间: stamp(item.disabled_at),
      退役时间: stamp(item.retired_at),
      资格报告摘要: sha(item.qualification_report_sha256),
    }),
  ];
  const ref: Reference = { plugin, id, digest: item.capabilities_digest };
  return { ref, name, tier, mode, status, framework, tasks, fields };
}

export function trainerRegistry(): Route {
  return inventory(
    "已登记训练器",
    "root",
    [
      ["name", "训练器"],
      ["status", "状态"],
      ["framework", "框架"],
      ["tasks", "任务"],
      ["mode", "运行方式"],
      ["tier", "来源"],
    ],
    async (read) => {
      const records = (await read(`${base}?include_retired=true`)) as TrainerPluginRecord[];
      check(Array.isArray(records));
      return records.map((item) => {
        const { ref, name, tier, mode, status, framework, tasks, fields } = overview(item);
        const keywords = `${strings(item.capabilities)} ${strings(item.capabilities_snapshot.supported_tasks)}`;
        return {
          tier,
          mode,
          status,
          keywords,
          row: {
            id: ref.plugin,
            values: { name, status, framework, tasks, mode, tier },
            facts: fields,
            link: trainerDetail(ref),
          },
        };
      });
    },
  );
}

async function readTrainer(read: Request, ref: Reference) {
  const item = (await read(`${base}/${encodeURIComponent(ref.plugin)}`)) as TrainerPluginRecord;
  check(
    item?.plugin_id === ref.plugin && item.id === ref.id && item.capabilities_digest === ref.digest,
    "训练器身份或能力已变化，请返回刷新",
  );
  return item;
}

function resources(item: TrainerPluginRecord) {
  const resource = item.resource == null ? undefined : object(item.resource);
  const extension = object(item.manifest).extension;
  const ext = extension == null ? undefined : object(extension);
  check(
    (ext?.framework_id == null || ext.framework_id === item.framework_id) &&
      (!item.manifest.plugin_id || item.manifest.plugin_id === item.plugin_id),
    "训练器清单与登记信息不符",
  );
  return [
    ...facts("资源配额", {
      设备: code(resource?.device),
      需要GPU: flag(ext?.requires_gpu),
      CPU核数: number(resource?.cpus),
      "内存（MB）": number(resource?.memory_mb),
      "显存（MB）": number(resource?.gpu_memory_mb),
      "共享内存（MB）": number(resource?.shm_size_mb),
      进程数上限: number(resource?.pids_limit),
    }),
    ...artifactFacts(item.plugin_id, item.artifact, item.approved_artifact),
  ];
}

function architectureFacts(snapshot: Record<string, unknown>) {
  check(Array.isArray(snapshot.architectures));
  const fields: Fact[] = [];
  for (const value of snapshot.architectures) {
    const arch = object(value);
    fields.push(
      ...facts(`架构 · ${code(arch.id)}`, {
        系列: code(arch.family),
        任务: trainingTasks(arch.tasks),
        端到端: flag(arch.end2end),
        "基础权重 SHA-256": sha(arch.base_asset_sha256),
      }),
    );
  }
  return fields;
}

function compatibility(snapshot: Record<string, unknown>) {
  const fields: Fact[] = [];
  const versions = object(snapshot.runtime_versions ?? {});
  for (const key of [
    "python",
    "torch",
    "torchvision",
    "cuda",
    "ultralytics",
    "libreyolo",
    "onnx",
    "numpy",
  ]) {
    if (versions[key] != null) fields.push(...facts("运行时版本", { [key]: code(versions[key]) }));
  }
  if (snapshot.policy_digests != null) {
    const policies = object(snapshot.policy_digests);
    for (const key of ["initialization", "initialization_segment"]) {
      if (policies[key] != null)
        fields.push(...facts("初始化策略摘要", { [key]: sha(policies[key]) }));
    }
  }
  if (snapshot.evaluator_descriptors != null) {
    for (const [task, value] of Object.entries(object(snapshot.evaluator_descriptors))) {
      if (!optionKey(task)) continue;
      const evaluator = object(value);
      fields.push(
        ...facts(`评估 · ${task}`, {
          评估器: code(evaluator.id),
          指标: strings(evaluator.metrics, (v) => code(v.replace(/^metrics\//, ""))),
          "来源 SHA-256": sha(evaluator.source_sha256),
        }),
      );
    }
  }
  if (snapshot.serving_compatibility != null) {
    check(Array.isArray(snapshot.serving_compatibility));
    for (const [i, value] of snapshot.serving_compatibility.entries()) {
      const serving = object(value);
      const runtime =
        serving.training_runtime == null ? undefined : object(serving.training_runtime);
      const group = `推理兼容性 ${i + 1}`;
      fields.push(
        ...facts(group, {
          框架: code(serving.framework),
          格式: code(serving.format),
          任务: code(runtime?.task),
          模型系列: strings(runtime?.model_families),
          端到端: flag(runtime?.end2end),
          非极大值抑制: flag(runtime?.nms),
        }),
      );
      if (serving.compatible_serving_runtimes != null) {
        check(Array.isArray(serving.compatible_serving_runtimes));
        for (const rt of serving.compatible_serving_runtimes) {
          const compatible = object(rt);
          fields.push(
            ...facts(group, {
              推理框架: code(compatible.framework),
              推理格式: code(compatible.format),
              最低版本: code(compatible.min_version),
            }),
          );
        }
      }
    }
  }
  return fields;
}

function trainerDetail(ref: Reference): Route {
  return governancePage("训练器详情", "root", async (read) => {
    const item = await readTrainer(read, ref);
    const { fields, status, mode, name, tasks } = overview(item);
    const runtime = compatibility(item.capabilities_snapshot);
    return sections(
      [
        section("identity", "登记与生命周期", status, fields),
        section("resources", "执行与资源配额", mode, resources(item)),
        section(
          "architectures",
          "架构和支持任务",
          tasks,
          architectureFacts(item.capabilities_snapshot),
        ),
        ...(runtime.length
          ? [section("runtime", "运行时与兼容性", "评估、推理和初始化策略声明", runtime)]
          : []),
        section(
          "config",
          "参数配置",
          "按模型系列和任务查看参数约束",
          facts("能力快照", { "插件 ID": ref.plugin, "SHA-256": ref.digest }),
          configurations(ref),
        ),
        await qualification(item),
        section(
          "trials",
          "插件试训历史",
          "按插件标识查询，包含历史版本",
          facts("试训范围", { "插件 ID": ref.plugin }),
          trials(ref.plugin),
        ),
      ],
      `${name} · ${ref.plugin} · ${status}`,
    );
  });
}

function configurations(ref: Reference, selection?: string, search = ""): Route {
  const page = governancePage("训练器参数配置", "root", async (read) => {
    const item = await readTrainer(read, ref);
    const param = object(item.capabilities_snapshot).parameter_schema;
    const schema = object(param ?? {});
    const schemas = object(schema.schemas ?? {});
    const ids = Object.keys(schemas).filter(
      (key) => /^[\w.-]+:[\w.-]+$/.test(key) && code(key) === key,
    );
    if (selection) check(ids.includes(selection), "所选配置已变化，请返回刷新");
    const current = selection ? object(schemas[selection]) : schema;
    const metadata = facts("配置", {
      插件: ref.plugin,
      定义: code(current.schema_id),
      模型系列: code(current.model_family),
      任务: code(current.task),
      定义摘要: sha(current.schema_digest),
      "来源 SHA-256": sha(schema.source_sha256),
    });
    const items: Row[] = [];
    if (current.fields != null) {
      check(Array.isArray(current.fields));
      for (const value of current.fields) {
        const field = object(value),
          key = field.key;
        if (!optionKey(key)) continue;
        const name = caption(field.label ?? key);
        const display = (v: unknown) =>
          v === undefined ? "—" : (parameterFacts("参数", { [key]: v })[0]?.value ?? "[已隐藏]");
        const status = field.status == null ? "—" : named(fieldStates, field.status);
        const initial = display(field.default);
        const group = code(field.group);
        items.push({
          id: key,
          values: { name, key, status, initial, group },
          facts: [
            ...facts("参数", {
              名称: name,
              原生键: key,
              分组: group,
              状态: status,
              原因: caption(field.reason),
              别名: strings(field.aliases),
              默认值: initial,
              原生默认值: display(field.native_default),
              类型: code(field.native_type),
              允许范围: field.rules == null ? null : constraints(object(field.rules)),
            }),
            ...metadata,
          ],
        });
      }
    } else if (current.properties != null) {
      for (const [key, value] of Object.entries(object(current.properties))) {
        if (!optionKey(key)) continue;
        const spec = object(value);
        const params = optionFacts("参数", {
          properties: { [key]: spec },
          required: current.required,
        });
        items.push({
          id: key,
          values: { name: caption(spec.title ?? key), key, initial: scalar(spec.default) },
          facts: [...params, ...metadata],
        });
      }
    }
    check(new Set(items.map((row) => row.id)).size === items.length);
    const filtered = search
      ? items.filter((row) =>
          Object.values(row.values).join(" ").toLowerCase().includes(search.toLowerCase()),
        )
      : items;
    return collection(
      [
        ["name", "参数"],
        ["key", "原生键"],
        ["status", "支持状态"],
        ["initial", "默认值"],
        ["group", "分组"],
      ],
      filtered,
      {
        summary: `${ref.plugin} · ${selection ?? "默认配置"} · ${code(current.schema_id)}`,
        counts: `匹配 ${filtered.length} / 可显示 ${items.length} 项`,
        empty: items.length ? "没有匹配参数，可清空搜索" : "此配置未提供可显示的参数定义",
        choices: ids.length
          ? [
              { label: "默认配置", link: configurations(ref) },
              ...ids.map((id) => ({
                label: `模型系列与任务 · ${id}`,
                link: configurations(ref, id),
              })),
            ]
          : undefined,
      },
    );
  });
  page.search = {
    label: "搜索参数、原生键或分组",
    value: search,
    apply: (text) => configurations(ref, selection, text.trim() ? caption(text.trim()) : ""),
  };
  return page;
}
