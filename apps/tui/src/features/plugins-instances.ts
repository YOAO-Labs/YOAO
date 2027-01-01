import type {
  FormatAdapterPluginRecord,
  ManageablePluginInstanceOut,
  NotificationChannelAdminListOut,
  NotificationChannelAdminOut,
  PluginInstallationResponse,
  TrainerPluginRecord,
  WorkbenchPluginInstallationOut,
  WorkbenchPluginListResponse,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { check, collection, count, facts, isId, uuid, type Route, type Row } from "./desk.ts";
import { governancePage } from "./governance-access.ts";
import type { Fact } from "./model.ts";
import {
  array,
  dependencies,
  digest,
  eligibility,
  extensions,
  flag,
  identifier,
  label,
  matching,
  modes,
  names,
  options,
  states,
  text,
  tiers,
  type Extension,
  type Status,
} from "./plugins-fields.ts";
import { inferenceRows, installationPath } from "./plugins-inference.ts";
import { manageableProjects } from "./plugins-projects.ts";
import { section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

const paths = {
  inference: installationPath,
  trainer: "/admin/trainer-plugins",
  format_adapter: "/admin/format-adapters",
  notification_channel: "/admin/notification-channels",
};
const workbenchPath = "/workbench-plugins/installations";

type Entry = {
  ext: Extension;
  id: string;
  plugin: string;
  name: string;
  description: string;
  version: string;
  protocol?: string;
  revision: number;
  tier?: keyof typeof tiers;
  mode?: keyof typeof modes;
  status: Status;
  gate: string;
  capabilities: string;
  extra: Fact[];
  registry?: string;
};

function inference(item: PluginInstallationResponse): Entry {
  const { installation: inst, summary } = item;
  const id = uuid(inst?.installation_id);
  const registry = uuid(item.registry_id);
  const manifest = inst.manifest;
  const plugin = identifier(manifest?.plugin_id);
  if (summary)
    check(
      summary.plugin_id === plugin &&
        summary.version === manifest.version &&
        summary.status === inst.status,
      "安装摘要与插件不符",
    );
  const device = text(manifest.resource?.device);
  const models = array(manifest.models).length;
  const checks = [device, `${models} 个模型`];
  if (summary) checks.push(summary.locally_arbitrated_gpu ? "本机仲裁" : "非本机仲裁");
  if (manifest.managed_model_compatibility)
    checks.push(`受控回流 ${array(manifest.managed_model_compatibility).length} 项`);
  if (manifest.asset_manifest_sha256) checks.push("需核对资产审批");
  return {
    id,
    registry,
    ext: "inference",
    plugin,
    name: text(manifest.display_name ?? plugin),
    description: text(manifest.description),
    version: text(manifest.version),
    protocol: text(manifest.protocol_version),
    revision: count(inst.revision),
    tier: inst.source_tier ?? summary?.source_tier,
    mode: inst.execution_mode ?? summary?.execution_mode,
    status: inst.status,
    gate: checks.join(" · "),
    capabilities: names(manifest.capabilities),
    extra: facts("推理安装", {
      "注册实例 ID": item.registry_id,
      发布方: text(manifest.publisher),
      许可: text(manifest.license),
      "资产清单 SHA256": digest(manifest.asset_manifest_sha256),
      设备类型: device,
      本机仲裁: flag(summary?.locally_arbitrated_gpu),
      声明模型数: models,
    }),
  };
}

function trainer(item: TrainerPluginRecord): Entry {
  const plugin = identifier(item?.plugin_id);
  const snapshot = item.capabilities_snapshot;
  const tasks = snapshot?.supported_tasks;
  const architectures = snapshot?.architectures;
  const framework = text(item.framework_id);
  const archCount = Array.isArray(architectures) ? architectures.length : "—";
  const supported = Array.isArray(tasks) ? names(tasks) : "—";
  return {
    id: plugin,
    ext: "trainer",
    plugin,
    name: text(item.display_name),
    description: text(item.description),
    version: text(item.version),
    protocol: text(item.protocol_version),
    revision: count(item.revision),
    tier: item.source_tier,
    mode: item.execution_mode,
    status: item.status,
    gate: `${framework} · ${supported} · ${archCount} 种架构`,
    capabilities: names(item.capabilities),
    extra: facts("训练器资格", {
      框架: framework,
      支持任务: supported,
      架构数: archCount,
      发布方: text(item.publisher),
      许可: text(item.license),
      能力摘要: digest(item.capabilities_digest),
      资格报告摘要: digest(item.qualification_report_sha256),
      注册时间: text(item.created_at),
      核验时间: text(item.qualified_at),
      启用时间: text(item.enabled_at),
      停用时间: text(item.disabled_at),
      退役时间: text(item.retired_at),
      更新时间: text(item.updated_at),
    }),
  };
}

function format(item: FormatAdapterPluginRecord): Entry {
  const id = identifier(item?.format_id);
  check(item.source_tier !== "builtin", "内置格式不属于部署实例");
  return {
    id,
    ext: "format_adapter",
    plugin: id,
    name: text(item.display_name),
    description: text(item.description),
    version: text(item.adapter_version),
    protocol: text(item.protocol_version),
    revision: count(item.revision),
    tier: item.source_tier,
    mode: "stdio",
    status: item.status,
    gate: `${names(item.media_types)} · ${text(item.disable_blocker_reason ?? names(item.capabilities))}`,
    capabilities: names(item.capabilities),
    extra: [
      ...dependencies(item),
      ...facts("格式适配器", {
        "清单插件 ID": item.plugin_id == null ? null : identifier(item.plugin_id),
        "安装 ID": text(item.installation_id),
        清单版本: text(item.manifest_version),
        分组: text(item.group_label ?? item.group),
        适用媒体: names(item.media_types),
        制品摘要: digest(item.artifact_sha256),
        创建时间: text(item.created_at),
        更新时间: text(item.updated_at),
        停用时间: text(item.disabled_at),
        退役时间: text(item.retired_at),
      }),
    ],
  };
}

function channel(item: NotificationChannelAdminOut): Entry {
  const plugin = identifier(item?.channel_id);
  const errors = count(item.consecutive_auth_errors);
  const rate = count(item.rate_limit_per_minute);
  const personal = item.mode === "builtin_personal";
  const gate =
    item.status === "retired"
      ? "已退役"
      : item.needs_reauth
        ? "需重新授权"
        : errors
          ? `连续鉴权失败 ${errors} 次`
          : personal
            ? `每用户 ${Math.min(rate, 20)} 次/分 · 仅公网 HTTPS`
            : item.has_config === false
              ? "待配置组织凭据"
              : `限流 ${rate} 次/分`;
  return {
    id: plugin,
    ext: "notification_channel",
    plugin,
    name: text(item.display_name),
    description: text(item.description),
    version: "—",
    protocol: text(item.protocol_version),
    revision: count(item.revision),
    tier: item.source_tier,
    mode: item.mode,
    status: item.status,
    gate,
    capabilities: names(item.capabilities),
    extra: facts("通知渠道", {
      内置驱动: text(item.builtin_driver),
      已配置组织凭据: personal ? "不适用" : flag(item.has_config),
      需重新授权: flag(item.needs_reauth),
      连续鉴权失败次数: errors,
      "渠道限流（次/分）": rate,
      创建时间: text(item.created_at),
      更新时间: text(item.updated_at),
      停用时间: text(item.disabled_at),
      退役时间: text(item.retired_at),
    }),
  };
}

type WorkbenchEntry = Entry & {
  ext: "workbench";
  tier: "official" | "third_party";
  status: "active" | "disabled";
};

function workbench(item: WorkbenchPluginInstallationOut): WorkbenchEntry {
  const id = uuid(item?.installation_id);
  const plugin = identifier(item.plugin_id);
  const { source_tier: tier, status } = item;
  check(tier === "official" || tier === "third_party");
  check(status === "active" || status === "disabled");
  const bindings = array(item.project_bindings ?? []);
  let enabled = 0;
  for (const binding of bindings) {
    check(binding?.installation_id === id && typeof binding.enabled === "boolean");
    if (binding.enabled) enabled++;
  }
  return {
    id,
    ext: "workbench",
    plugin,
    name: text(item.display_name || plugin),
    description: text(item.manifest_json?.description),
    version: text(item.version),
    protocol: text(item.manifest_json?.protocol_version),
    revision: count(item.revision),
    tier,
    mode: "sandbox",
    status,
    gate: `可见项目绑定 ${bindings.length} 项 · 绑定已启用 ${enabled} 项`,
    capabilities: "workbench_panel",
    extra: [
      ...facts("工作台插件", {
        发布方: text(item.publisher),
        发布方已验证: flag(item.publisher_verified),
        安装目标: text(item.install_target),
        清单摘要: digest(item.manifest_sha256),
        安装包摘要: digest(item.bundle_sha256),
        可回滚: flag(item.rollback_available),
      }),
      ...bindings.flatMap((binding) =>
        facts("可见项目绑定", {
          "项目 ID": uuid(binding.project_id),
          绑定已启用: binding.enabled,
          更新时间: text(binding.updated_at),
        }),
      ),
    ],
  };
}

export async function workbenchInstallations(read: Request, issues?: string[]) {
  try {
    const data = (await read(workbenchPath)) as WorkbenchPluginListResponse;
    const ids = new Set<string>();
    return array(data?.installations).map((entry) => {
      const item = workbench(entry);
      check(!ids.has(item.id), "工作台安装标识重复，请刷新后重试");
      ids.add(item.id);
      return item;
    });
  } catch (error) {
    if (!issues || !(error instanceof HttpFailure) || error.status === 401) throw error;
    issues.push(error.status === 403 ? "工作台插件实例无查看权限" : "工作台插件实例读取失败");
    return [];
  }
}

export function workbenchRow(item: WorkbenchEntry): Row {
  return {
    id: `workbench:${item.id}`,
    values: {
      name: item.name,
      category: extensions.workbench,
      version: item.version,
      tier: tiers[item.tier],
      state: states[item.status],
    },
    facts: [...facts("插件", { 依据: "工作台安装记录" }), ...identity(item), ...item.extra],
    link: detail(item.ext, item.id, item.plugin),
  };
}

function managed(item: ManageablePluginInstanceOut): Entry {
  const plugin = identifier(item?.plugin_id);
  const frontend = item.extension_point === "workbench";
  const installation = item.extension_point === "inference" || (frontend && isId(item.instance_id));
  const id = installation ? uuid(item.instance_id) : identifier(item.instance_id);
  check(installation || id === plugin, "实例与插件标识不符");
  const active = item.status === "active" || item.status === "enabled";
  return {
    id,
    ext: item.extension_point,
    plugin,
    name: text(item.display_name),
    description: text(item.description),
    version: text(item.version),
    revision: count(item.revision),
    tier: item.source_tier,
    mode: frontend ? "sandbox" : item.execution_mode,
    status: item.status,
    gate: frontend
      ? label(states, item.status)
      : active
        ? text(item.disable_blocker_reason ?? "已启用")
        : item.can_start
          ? "可启动"
          : text(item.start_blocker_reason ?? "暂不可启动"),
    capabilities: names(item.capabilities),
    extra: frontend ? dependencies(item) : [...eligibility(item), ...dependencies(item)],
  };
}

async function installed(read: Request, ext: keyof typeof paths): Promise<Entry[]> {
  const result = await read(paths[ext] + (ext === "inference" ? "" : "?include_retired=true"));
  switch (ext) {
    case "inference":
      return array(result as PluginInstallationResponse[]).map(inference);
    case "trainer":
      return array(result as TrainerPluginRecord[]).map(trainer);
    case "format_adapter":
      return array(result as FormatAdapterPluginRecord[])
        .filter((f) => f?.source_tier !== "builtin")
        .map(format);
    case "notification_channel":
      return array((result as NotificationChannelAdminListOut)?.items).map(channel);
  }
}

function identity(item: Entry) {
  check(item.ext && item.status);
  return facts("插件实例", {
    名称: item.name,
    "插件 ID": item.plugin,
    "实例 ID": item.id,
    版本: item.version,
    修订: item.revision,
    说明: item.description,
    扩展点: label(extensions, item.ext),
    来源: label(tiers, item.tier),
    运行方式: label(modes, item.mode),
    协议: item.protocol,
    状态: label(states, item.status),
    能力: item.capabilities,
    门禁说明: item.gate,
  });
}

function detail(ext: Extension, id: string, plugin: string, registry?: string): Route {
  return governancePage("插件实例详情", ext === "workbench" ? "manager" : "root", async (read) => {
    const path = ext === "workbench" ? workbenchPath : paths[ext];
    const result = await read(`${path}/${encodeURIComponent(id)}`);
    const item =
      ext === "inference"
        ? inference(result as PluginInstallationResponse)
        : ext === "trainer"
          ? trainer(result as TrainerPluginRecord)
          : ext === "format_adapter"
            ? format(result as FormatAdapterPluginRecord)
            : ext === "workbench"
              ? workbench(result as WorkbenchPluginInstallationOut)
              : channel(result as NotificationChannelAdminOut);
    check(
      item.id === id && item.plugin === plugin && item.registry === registry,
      "实例详情与所选插件不符，请返回刷新列表",
    );
    const info = identity(item);
    const rows = [
      section("base", item.name, label(states, item.status), info),
      section("gate", "能力与门禁", item.gate, item.extra),
    ];
    if (
      ext !== "workbench" &&
      item.status !== "retired" &&
      (ext !== "notification_channel" || item.mode === "builtin_org")
    )
      rows.push(
        section(
          "eligibility",
          "启动资格与受限原因",
          "查看当前账号的可管理实例记录",
          info,
          instances(false, { ext, plugin, id }),
        ),
      );
    if (ext === "inference") rows.push(...inferenceRows(result as PluginInstallationResponse));
    return sections(rows, `${item.name} · 修订 ${item.revision} · 仅查看平台记录，不探测或启动`);
  });
}

const groups = { active: "已启用", pending: "待门禁核验", disabled: "已停用" };
function group(value: Status) {
  return value === "active" || value === "enabled"
    ? "active"
    : value === "retired" || value === "disabled"
      ? value
      : "pending";
}
type Filter = {
  ext?: string;
  plugin?: string;
  id?: string;
  tier?: string;
  mode?: string;
  state?: string;
  retired?: boolean;
  q?: string;
};

async function runtimeInstances(read: Request, admin: boolean, ext?: string): Promise<Entry[]> {
  if (ext === "workbench") return [];
  if (ext) check(Object.hasOwn(paths, ext));
  if (admin) {
    const keys = (ext ? [ext] : Object.keys(paths)) as (keyof typeof paths)[];
    return (await Promise.all(keys.map((key) => installed(read, key)))).flat();
  }
  return array((await read("/plugins/instances")) as ManageablePluginInstanceOut[])
    .filter(
      (item) =>
        !(
          item?.extension_point === "format_adapter" &&
          (item.source_tier === "builtin" || item.execution_mode === "builtin")
        ),
    )
    .map(managed);
}

export function instances(admin: boolean, filter: Filter = {}): Route {
  const { ext, plugin, id, tier, mode, state, retired, q = "" } = filter;
  return {
    ...governancePage(
      admin ? "平台实例治理" : "可管理插件实例",
      admin || id ? "root" : "manager",
      async (read) => {
        const issues: string[] = [];
        const [entries, installations] = await Promise.all([
          runtimeInstances(read, admin, ext),
          !ext || ext === "workbench" ? workbenchInstallations(read, ext ? undefined : issues) : [],
        ]);
        const records = new Map<string, Entry>();
        for (const item of entries) {
          const key = `${item.ext}:${item.id}`;
          check(!records.has(key), "实例标识重复，请刷新后重试");
          records.set(key, item);
        }
        for (const item of installations) {
          const key = `workbench:${item.id}`;
          const previous = records.get(key);
          check(!previous || previous.plugin === item.plugin, "工作台安装与实例标识不符");
          records.set(key, item);
        }
        const rows: Row[] = [];
        let available = 0;
        let pending = 0;
        for (const [key, item] of records) {
          if (
            (ext && item.ext !== ext) ||
            (id && item.id !== id) ||
            (plugin && item.plugin !== plugin) ||
            (tier && item.tier !== tier) ||
            (mode && mode !== item.mode) ||
            (!retired && item.status === "retired") ||
            (state && group(item.status) !== state)
          )
            continue;
          const info = identity(item);
          if (
            !matching(
              q,
              [...info, ...item.extra].map((f) => f.value),
            )
          )
            continue;
          if (group(item.status) === "active") available++;
          if (group(item.status) === "pending") pending++;
          rows.push({
            id: key,
            values: {
              name: item.name,
              ext: label(extensions, item.ext),
              state: label(states, item.status),
              mode: label(modes, item.mode),
              tier: label(tiers, item.tier),
              gate: item.gate,
            },
            facts: [...info, ...item.extra],
            link:
              admin || (item.ext === "workbench" && isId(item.id))
                ? detail(item.ext, item.id, item.plugin, item.registry)
                : item.ext === "inference"
                  ? manageableProjects({ plugin_id: item.plugin })
                  : undefined,
          });
        }
        if (id) check(rows.length === 1, "可管理实例与所选插件不符或已不可见，请返回刷新");
        const next = (patch: Filter) => instances(admin, { ...filter, ...patch });
        return collection(
          [
            ["name", "插件实例"],
            ["ext", "扩展点"],
            ["state", "状态"],
            ["mode", "运行方式"],
            ["tier", "来源"],
            ["gate", "门禁说明"],
          ],
          rows,
          {
            total: issues.length ? null : rows.length,
            summary: [
              ...issues,
              plugin,
              ext && label(extensions, ext),
              tier && label(tiers, tier),
              mode && label(modes, mode),
              state && label(groups, state),
              admin
                ? retired
                  ? "含已退役"
                  : "不含已退役"
                : "仅查看当前账号可管理的实例和项目绑定",
              q,
            ]
              .filter(Boolean)
              .join(" · "),
            counts: `${issues.length ? "仅已确认 · " : ""}匹配 ${rows.length} · 已启用 ${available} · 待门禁核验 ${pending}`,
            empty: "未返回匹配的实例，请调整筛选或返回查看其他范围",
            choices: id
              ? undefined
              : [
                  { label: "清除筛选", link: instances(admin) },
                  ...options("全部扩展点", extensions, (ext) => next({ ext, plugin: undefined })),
                  ...options("全部来源", tiers, (tier) => next({ tier })),
                  ...options("全部生命周期状态", groups, (state) => next({ state })),
                  ...(admin
                    ? [
                        {
                          label: retired ? "隐藏已退役" : "包含已退役",
                          link: next({ retired: !retired }),
                        },
                      ]
                    : []),
                  ...options("全部运行方式", modes, (mode) => next({ mode })),
                ],
          },
        );
      },
    ),
    search: id
      ? undefined
      : {
          label: "搜索名称、插件 ID、能力、协议或门禁说明",
          value: q,
          apply: (value) => instances(admin, { ...filter, q: value.trim() }),
        },
  };
}
