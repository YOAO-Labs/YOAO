import type {
  PreviewCapabilities,
  TrainingCapabilities,
  TrainingHubCatalog,
  TrainingParameterField,
  TrainingParameterSchema,
} from "@yoao/api-types";
import { learningPage, parameters } from "./ai-access.ts";
import {
  check,
  collection,
  count,
  details,
  facts,
  query,
  safe,
  type Route,
  type Row,
} from "./desk.ts";
import { labelOf } from "./project-fields.ts";

export const tasks = { detect: "目标检测", segment: "实例分割" };
const dispositions = {
  editable: "支持编辑",
  "platform-managed": "平台管理",
  inapplicable: "不适用",
  unqualified: "尚未验证",
};

const options =
  /^(optimizer|device|mode|task|cache|auto_augment|scheduler|lr_scheduler|split|format|copy_paste_mode)$/;
function option(key: string, value: unknown): string {
  if (value === null) return "未设置";
  if (typeof value === "number" || typeof value === "boolean") return safe(value);
  if (typeof value === "string" && options.test(key) && /^[\w-]{1,48}(:\d+)?$/.test(value))
    return safe(value);
  return "[已隐藏]";
}

export function parameterFacts(group: string, values: Record<string, unknown>) {
  const display: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(values)) {
    if (Array.isArray(value)) {
      check(value.length <= 100, "参数列表超过显示限制");
      display[key] = value.map((entry) => option(key, entry)).join("、") || "空列表";
    } else display[key] = option(key, value);
  }
  return parameters(group, display);
}

const ruleNames = {
  minimum: "最小值",
  maximum: "最大值",
  exclusiveMinimum: "大于",
  exclusiveMaximum: "小于",
  multipleOf: "倍数",
  minItems: "最少元素",
  maxItems: "最多元素",
  ordered: "升序",
  uniqueItems: "不重复",
};

function constraints(key: string, rule: TrainingParameterField["rules"], depth = 0): string {
  check(depth < 8, "参数规则层级超过显示限制");
  const parts: string[] = [];
  if (typeof rule.type === "string")
    parts.push(
      labelOf(
        {
          null: "未设置",
          number: "数值",
          integer: "整数",
          string: "文本",
          boolean: "布尔值",
          array: "列表",
        },
        rule.type,
      ),
    );
  for (const [name, label] of Object.entries(ruleNames)) {
    const value = rule[name];
    if (typeof value === "number" || typeof value === "boolean")
      parts.push(`${label} ${safe(value)}`);
  }
  if (Array.isArray(rule.enum))
    parts.push(`可选 ${rule.enum.map((v) => option(key, v)).join("、")}`);
  if (Array.isArray(rule.anyOf))
    parts.push(rule.anyOf.map((r) => constraints(key, r, depth + 1)).join(" 或 "));
  if (rule.items)
    parts.push(
      `元素：${constraints(key, rule.items as TrainingParameterField["rules"], depth + 1)}`,
    );
  return parts.join("；");
}

type Selection = {
  framework: string;
  version: string;
  model: string;
  task?: string;
  family?: string | null;
  schemaId?: string;
  digest?: string;
};
type Filter = { group?: string; status?: string; text?: string };

function inventory(projectId: string, selection: Selection, filter: Filter = {}): Route {
  const { framework, version, model, task, family, schemaId, digest } = selection;
  const { group, status, text = "" } = filter;
  const withFilter = (change: Filter) => inventory(projectId, selection, { ...filter, ...change });
  const route = learningPage(projectId, "训练参数目录", async (read) => {
    const params = query({ framework, base_model: model });
    const schema = (await read(
      `/projects/${projectId}/training-runs/parameter-schema${params}`,
    )) as TrainingParameterSchema;
    check(
      schema?.framework === framework &&
        schema.framework_version === version &&
        (task == null || schema.task === task) &&
        (family == null || schema.model_family === family) &&
        (schemaId == null || (schema.schema_id === schemaId && schema.schema_digest === digest)),
      "参数定义与所选训练器不一致，请返回并刷新训练目录",
    );
    check(Array.isArray(schema.fields));
    const needle = text.toLowerCase();
    const displayGroup = (id: string) => safe(labelOf(schema.groups, id));
    const fields = schema.fields.filter(
      (f) =>
        (!group || f.group === group) &&
        (!status || f.status === status) &&
        (!needle ||
          [f.key, f.label, f.reason, ...f.aliases]
            .map(safe)
            .join(" ")
            .toLowerCase()
            .includes(needle)),
    );
    const identity = facts("定义", {
      训练器: framework,
      版本: version,
      基础模型: model,
      模型系列: schema.model_family,
      任务: labelOf(tasks, schema.task),
      参数定义: schema.schema_id,
      定义摘要: schema.schema_digest,
      适配器修订: schema.adapter_revision,
      原生来源摘要: schema.source_sha256,
    });
    return collection(
      [
        ["name", "参数"],
        ["status", "支持状态"],
        ["value", "默认值"],
        ["key", "原生键"],
        ["group", "分组"],
      ],
      fields.map((f) => {
        const value = (input: unknown) =>
          parameterFacts("", { [f.key]: input })[0]?.value ?? "[已隐藏]";
        const values = {
          name: safe(f.label),
          status: labelOf(dispositions, f.status),
          value: value(f.default),
          key: safe(f.key),
          group: displayGroup(f.group),
        };
        return {
          id: values.key,
          values,
          facts: [
            ...facts("参数", {
              名称: f.label,
              原生键: f.key,
              别名: f.aliases.map(safe).join("、"),
              分组: values.group,
              状态: values.status,
              说明: f.reason,
              默认值: values.value,
              原生默认值: value(f.native_default),
              类型: f.native_type,
              允许范围: constraints(f.key, f.rules),
            }),
            ...identity,
          ],
        };
      }),
      {
        summary: `${safe(framework)} ${safe(version)} · ${safe(model)} · ${group ? displayGroup(group) : "全部分组"} · ${status ? labelOf(dispositions, status) : "全部状态"}`,
        counts: `匹配 ${fields.length} / ${schema.fields.length} 项`,
        empty: schema.fields.length ? "没有符合当前条件的参数" : "此模型没有返回参数定义",
        choices: [
          { label: "全部分组", link: withFilter({ group: undefined }) },
          ...Object.keys(schema.groups).map((id) => ({
            label: `分组 · ${displayGroup(id)}`,
            link: withFilter({ group: id }),
          })),
          { label: "全部状态", link: withFilter({ status: undefined }) },
          ...Object.entries(dispositions).map(([id, label]) => ({
            label: `状态 · ${label}`,
            link: withFilter({ status: id }),
          })),
        ],
      },
    );
  });
  return {
    ...route,
    search: {
      label: "参数名称、键、别名或说明",
      value: text,
      apply: (s) => withFilter({ text: s.trim() }),
    },
  };
}

function preview(projectId: string): Route {
  return learningPage(projectId, "原生增强预览能力", async (read) => {
    const c = (await read(
      `/projects/${projectId}/training-previews/capabilities`,
    )) as PreviewCapabilities;
    const limits = c.policy.limits as Record<string, number> | undefined;
    return details(
      [
        ...facts("CPU 预览", {
          通过资格验证: c.qualified,
          在线: c.online,
          占用中: c.busy,
          原因: c.reason,
          资源ID: c.resource_id,
        }),
        ...facts("策略", {
          修订: c.policy.revision,
          摘要: c.policy_digest,
          选样方式: c.policy.pool_selection,
          缓冲方式: c.policy.buffer_policy,
        }),
        ...facts("上限", {
          候选扫描数: limits?.candidate_scan,
          来源图片数: limits?.sources,
          输出图片数: limits?.outputs,
          "输出边长（像素）": limits?.output_edge,
          "CPU 时间（秒）": limits?.cpu_seconds,
          "执行时间（秒）": limits?.execution_seconds,
          "保留时间（秒）": limits?.ttl_seconds,
        }),
      ],
      { summary: "仅显示执行器上报的能力，不代表某个训练配置可预览" },
    );
  });
}

function capabilities(group: string, c: TrainingCapabilities) {
  return facts(group, {
    任务: c.tasks.map((t) => labelOf(tasks, t)).join("、"),
    续训: c.resume,
    产物下载: c.artifact_download,
    模型注册: c.model_registration,
    实例掩码桥接: c.instance_rle?.bridge,
  });
}

function compatibility(value?: boolean | null) {
  return value == null ? "未核实" : value ? "兼容" : "不兼容";
}

type Catalog = TrainingHubCatalog & {
  initialization_policy_digest?: string | null;
  native_budget_policy_digest?: string | null;
};

export function trainingOptions(projectId: string): Route {
  return learningPage(projectId, "训练配置目录", async (read) => {
    const catalog = (await read(`/projects/${projectId}/training-runs/catalog`)) as Catalog;
    check(
      Array.isArray(catalog?.items) &&
        typeof catalog.enabled === "boolean" &&
        typeof catalog.online === "boolean",
    );
    const rows: Row[] = [];
    for (const trainer of catalog.items) {
      const { framework, version } = trainer;
      check(
        typeof framework === "string" &&
          /^[a-z][a-z0-9_-]{0,63}$/.test(framework) &&
          Array.isArray(trainer.base_models),
      );
      const info = [
        ...facts("训练器", {
          框架: framework,
          版本: version,
          插件: trainer.plugin_id,
          协议: trainer.protocol_version,
          执行方式:
            trainer.execution_mode &&
            labelOf({ container: "容器", local_process: "本地进程" }, trainer.execution_mode),
          需要GPU: trainer.requires_gpu,
          执行器兼容性: compatibility(trainer.compatible),
          数据契约: trainer.supported_dataset_contracts?.map(safe).join("、"),
        }),
        ...capabilities("训练器能力", trainer.capabilities),
      ];
      if (!trainer.base_models.length)
        rows.push({
          id: framework,
          values: { name: framework, status: "无基础模型" },
          facts: info,
        });
      for (const base of trainer.base_models) {
        const { id: model, task, model_family: family } = base;
        check(
          typeof model === "string" &&
            model.length > 0 &&
            model.length <= 128 &&
            safe(model) === model,
          "基础模型标识无效",
        );
        const schema = trainer.parameter_schemas?.find(
          (s) => s.task === task && s.model_family === family,
        );
        const status = compatibility(base.compatible);
        rows.push({
          id: `${framework}:${model}`,
          values: {
            name: model,
            status,
            framework,
            task: task ? labelOf(tasks, task) : "—",
            reason: safe(base.unavailable_reason),
          },
          facts: [
            ...facts("基础模型", {
              标识: model,
              系列: family,
              规格: base.model_size,
              任务: task && labelOf(tasks, task),
              执行器兼容性: status,
              不可用原因: base.unavailable_reason,
              权重摘要: base.sha256,
              "大小（字节）": base.size_bytes,
            }),
            ...(base.capabilities ? capabilities("模型能力", base.capabilities) : []),
            ...info,
            ...(schema
              ? facts("参数目录", {
                  参数定义: schema.schema_id,
                  定义摘要: schema.schema_digest,
                  参数数: count(schema.field_count),
                  可编辑数: count(schema.editable_count),
                  执行器兼容性: compatibility(schema.compatible),
                })
              : []),
          ],
          link: inventory(projectId, {
            framework,
            version,
            model,
            task,
            family,
            schemaId: schema?.schema_id,
            digest: schema?.schema_digest,
          }),
        });
      }
    }
    rows.push(
      {
        id: "catalog",
        values: {
          name: "训练执行器",
          status: catalog.online ? "在线" : "离线",
          reason: catalog.items.length ? "" : "没有已启用的训练器",
        },
        facts: facts("训练执行器", {
          训练已启用: catalog.enabled,
          在线: catalog.online,
          占用中: catalog.busy,
          资源ID: catalog.resource_id,
          最近心跳: catalog.last_seen_at,
          初始化策略摘要: catalog.initialization_policy_digest,
          原生预算策略摘要: catalog.native_budget_policy_digest,
        }),
      },
      {
        id: "preview",
        values: { name: "增强预览", status: "查看能力" },
        facts: facts("增强预览", { 查看内容: "CPU 预览资格、资源状态和策略上限" }),
        link: preview(projectId),
      },
    );
    return collection(
      [
        ["name", "模型 / 栏目"],
        ["status", "状态"],
        ["framework", "训练器"],
        ["task", "任务"],
        ["reason", "原因"],
      ],
      rows,
      {
        summary: `${catalog.enabled ? "训练已启用" : "训练未启用"} · ${catalog.items.length} 个训练器 · 选择模型查看参数`,
      },
    );
  });
}
