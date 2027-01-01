import type {
  CatalogWeightAssetOut,
  CustomPluginCatalogEntryOut,
  PublicPluginCatalogStatusItem,
  RemoteCatalogPluginItemOut,
  RemotePluginCatalogResponse,
} from "@yoao/api-types";
import { mergeCatalog, official as bundled } from "../../../../packages/plugin-catalog/official.ts";
import { check, collection, count, details, facts, type Route, type Row } from "./desk.ts";
import { governancePage, permits } from "./governance-access.ts";
import {
  array,
  dependencies,
  digest,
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
} from "./plugins-fields.ts";
import { instances, workbenchInstallations, workbenchRow } from "./plugins-instances.ts";
import { manageableProjects } from "./plugins-projects.ts";
import { section, sections } from "./project-fields.ts";
import type { Request } from "./projects.ts";

export const categories = { ...extensions, ui_theme: "界面主题", workbench_preset: "工作台预设" };
const baselines = Object.values(bundled);
type Baseline = (typeof baselines)[number];
const scopes = { personal: "个人", project: "项目", platform: "平台" };
const sources = { official: "官方缓存", custom: "平台自定义", public: "平台状态" };
type Source = keyof typeof sources;
type Category = keyof typeof categories;
type Status = PublicPluginCatalogStatusItem;
type Plugin = CustomPluginCatalogEntryOut | RemoteCatalogPluginItemOut;
type Entry = {
  source: Source;
  id: string;
  category: Category;
  tier?: keyof typeof tiers;
  manifest?: Plugin;
  baseline?: Baseline;
  bindings: readonly string[];
  statuses: Status[];
};

async function cache(read: Request) {
  const data = (await read("/plugins/catalog")) as RemotePluginCatalogResponse;
  check(
    typeof data?.cached === "boolean" &&
      Array.isArray(data.items) &&
      (!data.items.length || data.cached),
    "官方插件缓存格式不正确，请刷新后重试",
  );
  return data as RemotePluginCatalogResponse & { items: RemoteCatalogPluginItemOut[] };
}

export function cacheInfo(): Route {
  return governancePage("官方插件缓存", "all", async (read) => {
    const data = await cache(read);
    const warnings = data.warnings;
    check(warnings === undefined || Array.isArray(warnings));
    return details(
      [
        ...facts("官方快照", {
          已缓存: data.cached,
          分支或标签: text(data.ref),
          提交: digest(data.commit_sha),
          同步时间: text(data.synced_at),
          缓存条目: data.cached ? data.items.length : "无缓存",
          警告数: warnings?.length,
        }),
        ...(warnings ?? []).flatMap((warning) => facts("同步警告", { 提示: text(warning) })),
      ],
      { summary: "仅读取服务器快照 · 不同步，不检查上游，不加载图标" },
    );
  });
}

function aliases(item: Plugin, baseline?: Baseline) {
  const ids = new Set([identifier(item.catalog_id)]);
  if (baseline && "backendBinding" in baseline)
    for (const id of baseline.backendBinding.matchPluginIds) ids.add(id);
  if (item.match_plugin_ids !== undefined)
    for (const id of array(item.match_plugin_ids)) ids.add(identifier(id));
  if ("source_type" in item) {
    if (item.runtime_format_id) ids.add(identifier(item.runtime_format_id));
    if (item.manifest_plugin_id) ids.add(identifier(item.manifest_plugin_id));
  }
  return [...ids];
}

export async function directory(read: Request, source?: Source) {
  const [official, custom, statuses] = await Promise.all([
    !source || source === "official" ? cache(read) : undefined,
    !source || source === "custom"
      ? (read("/plugins/custom-catalog") as Promise<CustomPluginCatalogEntryOut[]>)
      : undefined,
    read("/plugins/catalog-status") as Promise<Status[]>,
  ]);
  let entries: Entry[] = [];
  const seen = new Set<string>();
  if (official) {
    for (const item of official.items) {
      const id = identifier(item?.catalog_id).toLowerCase();
      check(
        !seen.has(id) &&
          !("source_type" in item) &&
          (item.category === "ui_theme"
            ? item.extension_point === "theme"
            : item.category === item.extension_point && Object.hasOwn(extensions, item.category)),
      );
      seen.add(id);
    }
    entries = mergeCatalog(
      baselines,
      official.items,
      (baseline): Entry => ({
        source: "official",
        id: baseline.catalogId,
        category: baseline.category,
        tier: "official",
        baseline,
        bindings: "backendBinding" in baseline ? baseline.backendBinding.matchPluginIds : [],
        statuses: [],
      }),
      (manifest, baseline): Entry => ({
        source: "official",
        id: manifest.catalog_id,
        category: manifest.category,
        tier: "official",
        manifest,
        baseline,
        bindings: aliases(manifest, baseline),
        statuses: [],
      }),
    );
    seen.clear();
    entries = entries.filter((entry) => {
      const id = entry.id.toLowerCase();
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }
  if (source === undefined || source === "custom") {
    for (const manifest of array(custom)) {
      const id = identifier(manifest?.catalog_id);
      const category = manifest.extension_point;
      check(
        "source_type" in manifest &&
          !("category" in manifest) &&
          Object.hasOwn(extensions, category),
      );
      identifier(manifest.id);
      if (seen.has(id.toLowerCase())) continue;
      seen.add(id.toLowerCase());
      entries.push({
        source: "custom",
        id,
        category,
        tier: "third_party",
        manifest,
        bindings: aliases(manifest),
        statuses: [],
      });
    }
  }

  const matches = new Map<string, Entry[]>();
  for (const entry of entries) {
    for (const id of entry.bindings) {
      const key = `${entry.category}:${id}`;
      const group = matches.get(key);
      if (group) group.push(entry);
      else matches.set(key, [entry]);
    }
  }
  for (const status of array(statuses)) {
    const id = identifier(status?.plugin_id);
    const category = status.extension_point;
    check(Object.hasOwn(extensions, category) && Object.hasOwn(states, status.status));
    if (source !== "public" && category === "format_adapter" && status.source_tier === "builtin")
      continue;
    const key = `${category}:${id}`;
    const group = matches.get(key);
    if (group) {
      for (const entry of group) entry.statuses.push(status);
    } else if (source === "public") {
      const entry: Entry = {
        source,
        id,
        category,
        tier: status.source_tier,
        bindings: [id],
        statuses: [status],
      };
      entries.push(entry);
      matches.set(key, [entry]);
    }
  }
  return { entries, official };
}

function summary(item: Entry) {
  const { manifest, baseline } = item;
  const first = item.statuses[0];
  const name = manifest?.display_name?.trim()
    ? text(manifest.display_name)
    : (baseline?.displayName ?? text(first?.display_name));
  const state =
    item.category === "ui_theme" || item.category === "workbench_preset"
      ? "不适用"
      : first
        ? Array.from(new Set(item.statuses.map((s) => label(states, s.status)))).join("、")
        : "未返回平台状态";
  const version = manifest
    ? text(manifest.version)
    : (baseline?.version ?? names(Array.from(new Set(item.statuses.map((s) => s.version)))));
  const basis = baseline && !manifest ? "随包清单" : sources[item.source];
  const info = facts("插件", {
    名称: name,
    "标识 ID": item.id,
    类型: label(categories, item.category),
    来源: label(tiers, item.tier),
    依据: basis,
    版本: version,
    发布方: text(manifest?.publisher || baseline?.publisher),
    许可: text(manifest?.license || baseline?.license),
    说明: manifest?.summary?.trim()
      ? text(manifest.summary)
      : (baseline?.summary ?? text(first?.description)),
    能力: manifest?.capabilities?.length
      ? names(manifest.capabilities)
      : (baseline?.capabilities.join("、") ?? names(first?.capabilities)),
    生效范围: label(
      scopes,
      manifest && "scope_tier" in manifest ? manifest.scope_tier : baseline?.scopeTier,
    ),
    平台状态: state,
  });
  return { name, state, version, info, basis };
}

function weightFields(item: CatalogWeightAssetOut) {
  return facts("权重声明", {
    "权重 ID": text(item.id),
    "大小（字节）": item.size_bytes == null ? null : count(item.size_bytes),
    SHA256: digest(item.sha256),
    许可: text(item.license),
    允许再分发: flag(item.redistributable),
  });
}

function manifestRows(item: Plugin): Row[] {
  const provenance = facts("目录信息", {
    关联标识: names(aliases(item)),
    内容摘要: digest(item.content_hash),
    提供说明文档: Boolean(
      item.readme_markdown || item.readme_markdown_en || item.readme_markdown_zh_cn,
    ),
    提供安装文档: Boolean(
      item.install_markdown || item.install_markdown_en || item.install_markdown_zh_cn,
    ),
  });
  if ("source_type" in item) {
    const ext = item.projected_manifest?.extension;
    const media =
      ext && typeof ext === "object" && "media_types" in ext ? ext.media_types : undefined;
    provenance.push(
      ...facts("平台自定义", {
        录入方式: label({ url: "网址", manual: "手动" }, item.source_type),
        修订: count(item.revision),
        创建时间: text(item.created_at),
        更新时间: text(item.updated_at),
        固定版本: text(item.pinned_ref),
        协议: text(item.protocol_version),
        "清单插件 ID": text(item.manifest_plugin_id),
        "运行格式 ID": text(item.runtime_format_id),
        适用媒体: Array.isArray(media) ? names(media) : null,
        清单有效: flag(item.has_valid_manifest),
        具备安装条件: flag(item.install_eligible),
      }),
    );
  } else {
    provenance.push(
      ...facts("官方缓存", {
        生效范围: label(scopes, item.scope_tier),
        提交: digest(item.commit_sha),
        源码树摘要: digest(item.source_tree_sha256),
        锁文件摘要: digest(item.lockfile_sha256),
        Python: text(item.python_version),
        模型: names(item.models),
      }),
    );
  }
  const rows = [section("manifest", "来源与安装条件", "目录记录不代表已经部署", provenance)];
  if (item.files !== undefined) {
    const files = array(item.files);
    rows.push(
      section(
        "files",
        "文件检查记录",
        `有效 ${files.filter((f) => f.status === "valid").length} / ${files.length}`,
        files.flatMap((f) =>
          facts("缓存文件", {
            用途: text(f.role_label),
            必需: flag(f.required),
            检查结果: label({ valid: "有效", missing: "缺失", invalid: "无效" }, f.status),
            "大小（字节）": f.size_bytes == null ? null : count(f.size_bytes),
          }),
        ),
      ),
    );
  }
  if ("category" in item) {
    for (const [i, target] of array(item.target_artifacts ?? []).entries())
      rows.push(
        section(`target:${i}`, "运行目标", `${text(target.arch)} · ${text(target.device)}`, [
          ...facts("运行目标", {
            系统: text(target.os),
            架构: text(target.arch),
            设备: text(target.device),
            运行方式: label(modes, target.execution_mode),
            Python: text(target.python_version),
            能力: names(target.capabilities),
            额外依赖: names(target.extras),
            系统依赖: names(target.system_dependencies),
            锁文件摘要: digest(target.lockfile_sha256),
          }),
          ...array(target.weights ?? []).flatMap(weightFields),
        ]),
      );
    if (item.weights?.length)
      rows.push(
        section(
          "weights",
          "权重声明",
          `${item.weights.length} 项`,
          array(item.weights).flatMap(weightFields),
        ),
      );
  }
  return rows;
}

function pluginDetail(source: Source, category: Category, id: string, customId?: string): Route {
  return governancePage("插件详情", "all", async (read, _cursor, actor) => {
    const { entries } = await directory(read, source);
    const item = entries.find((entry) => entry.category === category && entry.id === id);
    check(
      item &&
        (!customId || (item.manifest && "id" in item.manifest && item.manifest.id === customId)),
      "插件标识已变化或不再可见，请返回刷新目录",
    );
    const { name, state, info, basis } = summary(item);
    const rows = [section("plugin", name, state, info)];
    if (item.manifest) rows.push(...manifestRows(item.manifest));
    const linked = new Set<string>();
    for (const [i, status] of item.statuses.entries()) {
      const plugin = status.plugin_id;
      const record = [
        ...facts("平台状态", {
          名称: text(status.display_name),
          "插件 ID": plugin,
          版本: text(status.version),
          来源: label(tiers, status.source_tier),
          状态: label(states, status.status),
          说明: text(status.description),
          能力: names(status.capabilities),
          适用媒体: names(status.media_types),
        }),
        ...dependencies(status),
        ...array(status.variants ?? []).flatMap((variant) =>
          facts("格式变体", {
            名称: text(variant.label),
            "格式 ID": identifier(variant.format_id),
            适用媒体: names(variant.media_types),
            能力: names(variant.capabilities),
          }),
        ),
      ];
      rows.push(
        section(
          `status:${i}`,
          `平台状态 · ${text(status.version)}`,
          label(states, status.status),
          record,
        ),
      );
      if (
        permits(actor, "manager") &&
        !linked.has(plugin) &&
        !(status.extension_point === "format_adapter" && status.source_tier === "builtin")
      ) {
        linked.add(plugin);
        rows.push(
          section(
            `installed:${i}`,
            "查看关联实例",
            plugin,
            record,
            instances(permits(actor, "root"), { ext: status.extension_point, plugin }),
          ),
        );
        if (category === "inference")
          rows.push(
            section(
              `projects:${i}`,
              "可管理项目",
              plugin,
              record,
              manageableProjects({ plugin_id: plugin }),
            ),
          );
      }
    }
    if (category === "workbench" && permits(actor, "manager") && !linked.size) {
      const plugin =
        item.manifest && "manifest_plugin_id" in item.manifest
          ? (item.manifest.manifest_plugin_id ?? item.id)
          : item.id;
      rows.push(
        section(
          "installations",
          "查看关联实例",
          plugin,
          info,
          instances(permits(actor, "root"), { ext: category, plugin }),
        ),
      );
    }
    return sections(rows, `${name} · ${basis} · 只读，不运行扩展或加载文档和图像`);
  });
}

export function isActive(status: string | undefined) {
  return status === "active" || status === "enabled";
}

export function catalogRow(item: Entry): Row {
  const { name, state, version, info } = summary(item);
  return {
    id: `${item.source}:${item.category}:${item.id}`,
    values: {
      name,
      category: label(categories, item.category),
      version,
      tier: label(tiers, item.tier),
      state,
    },
    facts: info,
    link: pluginDetail(
      item.source,
      item.category,
      item.id,
      item.source === "custom" && item.manifest && "id" in item.manifest
        ? item.manifest.id
        : undefined,
    ),
  };
}

type Filter = { category?: string; tier?: string; enabled?: boolean; q?: string };
export function catalog(source?: Source, filter: Filter = {}): Route {
  const { category, tier, enabled, q = "" } = filter;
  return {
    ...governancePage(
      source ? sources[source] : "插件目录",
      "all",
      async (read, _cursor, actor) => {
        const issues: string[] = [];
        const [{ entries, official }, workbench] = await Promise.all([
          directory(read, source),
          !source && (!category || category === "workbench") && permits(actor, "manager")
            ? workbenchInstallations(read, issues)
            : [],
        ]);
        const rows: Row[] = [];
        let active = 0;
        const order = permits(actor, "manager")
          ? [
              "inference",
              "trainer",
              "format_adapter",
              "notification_channel",
              "workbench",
              "ui_theme",
              "workbench_preset",
            ]
          : [
              "ui_theme",
              "workbench_preset",
              "workbench",
              "notification_channel",
              "format_adapter",
              "inference",
              "trainer",
            ];
        entries.sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
        for (const item of entries) {
          if ((category && category !== item.category) || (tier && tier !== item.tier)) continue;
          const running = item.statuses.some((s) => isActive(s.status));
          if (enabled && !running) continue;
          const row = catalogRow(item);
          if (
            q &&
            !matching(q, [
              ...row.facts.map((f) => f.value),
              ...item.statuses.flatMap((s) => [
                s.plugin_id,
                text(s.display_name),
                names(s.capabilities),
              ]),
            ])
          )
            continue;
          if (running) active++;
          rows.push(row);
        }
        for (const item of workbench) {
          if ((tier && tier !== item.tier) || (enabled && !isActive(item.status))) continue;
          const row = workbenchRow(item);
          if (
            q &&
            !matching(
              q,
              row.facts.map((f) => f.value),
            )
          )
            continue;
          if (isActive(item.status)) active++;
          rows.push(row);
        }
        const next = (patch: Filter) => catalog(source, { ...filter, ...patch });
        return collection(
          [
            ["name", "插件"],
            ["category", "类型"],
            ["state", "平台状态"],
            ["version", "版本"],
            ["tier", "来源"],
          ],
          rows,
          {
            total: issues.length ? null : rows.length,
            summary: [
              ...issues,
              official &&
                (official.cached ? `缓存 ${text(official.synced_at)}` : "官方目录尚无缓存"),
              category && label(categories, category),
              tier && label(tiers, tier),
              enabled ? "仅平台已启用" : !source && "含随包清单，个人与平台合计见「已启用」",
              q,
            ]
              .filter(Boolean)
              .join(" · "),
            counts: `${issues.length ? "仅已确认 · " : ""}匹配 ${rows.length} · 平台已启用 ${active}`,
            empty: entries.length ? "没有匹配的插件，请清除筛选或搜索词" : "此范围未返回插件记录",
            choices: [
              { label: "清除筛选", link: catalog(source) },
              { label: enabled ? "全部状态" : "仅平台已启用", link: next({ enabled: !enabled }) },
              ...options("全部类型", categories, (category) => next({ category })),
              ...options("全部来源", tiers, (tier) => next({ tier })),
            ],
          },
        );
      },
    ),
    search: {
      label: "搜索名称、插件 ID、发布方或能力",
      value: q,
      apply: (value) => catalog(source, { ...filter, q: value.trim() }),
    },
  };
}
