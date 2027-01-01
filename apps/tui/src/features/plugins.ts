import type {
  CustomThemePluginPreference,
  FormatAdapterPluginRecord,
  NotificationChannelAdminListOut,
  PluginInstallationResponse,
  TrainerPluginRecord,
  UserNotificationChannelListOut,
  UserNotificationChannelOut,
  UserPreferencesRead,
} from "@yoao/api-types";
import { HttpFailure } from "../runtime/session.ts";
import { check, collection, count, facts, type Route, type Row } from "./desk.ts";
import { governancePage, permits, sections, type Section } from "./governance-access.ts";
import {
  cacheInfo,
  catalog,
  catalogRow,
  categories,
  directory,
  isActive,
} from "./plugins-catalog.ts";
import {
  array,
  digest,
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
} from "./plugins-fields.ts";
import { installationPath } from "./plugins-inference.ts";
import { instances, workbenchInstallations, workbenchRow } from "./plugins-instances.ts";
import { manageableProjects } from "./plugins-projects.ts";
import type { Request } from "./projects.ts";

export function plugins(): Route {
  return governancePage("插件市场", "all", async (_read, _cursor, actor) => {
    const entries: Section[] = [
      [
        "市场",
        "插件目录",
        "随包清单、官方缓存与自定义目录，可筛选类型、来源与平台启用情况",
        catalog(),
      ],
      ["市场", "已启用", "当前主题、已安装预设、已绑定渠道与平台启用的插件，按插件去重", enabled()],
      ["市场", "官方插件缓存", "最近同步时间、提交与同步警告", cacheInfo()],
      ["市场", "平台自定义目录", "第三方插件、清单有效性与安装条件", catalog("custom")],
      ["市场", "平台插件状态", "已返回的版本、能力、格式变体和停用依赖", catalog("public")],
      ["当前账号", "个人插件", "主题、前端预设与已绑定的通知渠道", personalPlugins()],
    ];
    if (permits(actor, "manager"))
      entries.push(["管理", "插件实例", "已部署实例、启动限制与项目兼容性", pluginInstances()]);
    return sections("目录收录不代表已经部署 · 不同步、不执行扩展", entries);
  });
}

export function pluginInstances(): Route {
  return governancePage("插件实例", "manager", async (_read, _cursor, actor) => {
    const entries: Section[] = [];
    if (permits(actor, "root"))
      entries.push([
        "超级管理员",
        "平台实例治理",
        "推理、训练器、外部格式、通知渠道与工作台插件，可包含已退役实例",
        instances(true),
      ]);
    entries.push(
      [
        "项目管理",
        "可管理插件实例",
        "已部署实例、启动条件和工作台插件的项目绑定",
        instances(false),
      ],
      ["项目管理", "可管理项目", "项目范围、项目资料与已授权的插件面板声明", manageableProjects()],
    );
    return sections("仅查看平台记录 · 不探测、启停或部署插件", entries);
  });
}

async function pluginPreferences(read: Request) {
  const prefs = (await read("/auth/me/preferences")) as UserPreferencesRead;
  check(
    prefs &&
      typeof prefs === "object" &&
      !Array.isArray(prefs) &&
      (prefs.ui === undefined ||
        (prefs.ui && typeof prefs.ui === "object" && !Array.isArray(prefs.ui))),
  );
  const ui = prefs.ui;
  const active = ui?.active_theme_plugin == null ? null : identifier(ui.active_theme_plugin);
  const installed = new Set(array(ui?.installed_frontend_plugins ?? []).map(identifier));
  const themes = new Map<string, CustomThemePluginPreference>();
  for (const theme of array(ui?.custom_url_plugins ?? [])) {
    const key = identifier(theme?.plugin_id).toLowerCase();
    if (!themes.has(key)) themes.set(key, theme);
  }
  return { active, installed, themes };
}

async function boundChannels(read: Request) {
  const channels = (await read("/notification-channels")) as UserNotificationChannelListOut;
  const bound = new Map<string, UserNotificationChannelOut>();
  for (const channel of array(channels?.items)) {
    check(typeof channel?.bound === "boolean");
    if (channel.bound) bound.set(identifier(channel.channel_id), channel);
  }
  return bound;
}

function themeRow(theme: CustomThemePluginPreference, current: boolean): Row {
  const name = text(theme.display_name);
  return {
    id: `theme:${theme.plugin_id}`,
    values: { name, kind: "自定义主题", state: current ? "使用中" : "未选用" },
    facts: facts("个人主题", {
      名称: name,
      "插件 ID": theme.plugin_id,
      当前使用: current,
      说明: text(theme.description),
      版本: text(theme.version),
      发布方: text(theme.publisher),
      许可: text(theme.license),
      基础外观: label({ light: "亮色", dark: "暗色" }, theme.base_appearance),
      内容摘要: digest(theme.content_hash),
    }),
  };
}

function channelRow(channel: UserNotificationChannelOut): Row {
  const name = text(channel.display_name);
  const state = label(states, channel.status);
  return {
    id: `channel:${channel.channel_id}`,
    values: { name, kind: "通知渠道", state },
    facts: facts("已绑定的通知渠道", {
      名称: name,
      "渠道 ID": channel.channel_id,
      方式: label(modes, channel.mode),
      来源: label(tiers, channel.source_tier),
      平台状态: state,
      能力: names(channel.capabilities),
      说明: text(channel.description),
      语言: text(channel.locale),
      已开启事件数: channel.enabled_event_count == null ? null : count(channel.enabled_event_count),
      事件总数: channel.total_event_count == null ? null : count(channel.total_event_count),
      验证时间: text(channel.verified_at),
      更新时间: text(channel.updated_at),
    }),
  };
}

function personalPlugins(q = ""): Route {
  return {
    ...governancePage("个人插件", "all", async (read) => {
      const [{ active, installed, themes }, channels] = await Promise.all([
        pluginPreferences(read),
        boundChannels(read),
      ]);
      const rows: Row[] = [];
      if (active) installed.add(active);
      for (const theme of themes.values()) {
        installed.delete(theme.plugin_id);
        rows.push(themeRow(theme, active === theme.plugin_id));
      }
      for (const id of installed)
        rows.push({
          id: `frontend:${id}`,
          values: {
            name: id,
            kind: active === id ? "主题" : "前端插件",
            state: active === id ? "使用中" : "已安装",
          },
          facts: facts("账号偏好", {
            "插件 ID": id,
            当前主题: active === id,
            内容: "主题预览与快捷键映射由 Web 提供",
          }),
        });
      for (const channel of channels.values()) rows.push(channelRow(channel));
      return collection(
        [
          ["name", "插件"],
          ["kind", "个人范围"],
          ["state", "状态"],
        ],
        q
          ? rows.filter((row) =>
              matching(
                q,
                row.facts.map((f) => f.value),
              ),
            )
          : rows,
        {
          summary: "按当前账号已保存的偏好与渠道绑定展示 · 不加载主题、预设或地址",
          empty: q ? "没有匹配的个人插件，请清空搜索词" : "未返回个人插件或已绑定渠道",
        },
      );
    }),
    search: {
      label: "搜索个人插件名称、ID 或能力",
      value: q,
      apply: (value) => personalPlugins(value.trim()),
    },
  };
}

type RuntimeExtension = Exclude<Extension, "workbench">;

async function activeInstallations(read: Request, ext: RuntimeExtension) {
  const ids = new Set<string>();
  function record(id: string, status: string) {
    check(Object.hasOwn(states, status));
    if (isActive(status)) ids.add(identifier(id));
  }
  switch (ext) {
    case "inference": {
      const items = (await read(installationPath)) as PluginInstallationResponse[];
      for (const item of array(items)) {
        const { installation, summary } = item;
        const manifest = installation?.manifest;
        if (summary)
          check(
            summary.plugin_id === manifest?.plugin_id &&
              summary.version === manifest.version &&
              summary.status === installation.status,
            "安装摘要与插件不符",
          );
        record(manifest?.plugin_id, installation?.status);
      }
      break;
    }
    case "trainer": {
      const items = (await read("/admin/trainer-plugins")) as TrainerPluginRecord[];
      for (const item of array(items)) record(item?.plugin_id, item?.status);
      break;
    }
    case "format_adapter": {
      const items = (await read("/admin/format-adapters")) as FormatAdapterPluginRecord[];
      for (const item of array(items))
        if (item?.source_tier !== "builtin") record(item?.format_id, item?.status);
      break;
    }
    case "notification_channel": {
      const data = (await read("/admin/notification-channels")) as NotificationChannelAdminListOut;
      for (const item of array(data?.items)) record(item?.channel_id, item?.status);
      break;
    }
  }
  return ids;
}

type Filter = { category?: string; tier?: string; q?: string };

function enabled(filter: Filter = {}): Route {
  const { category, tier, q = "" } = filter;
  return {
    ...governancePage("已启用", "all", async (read, _cursor, actor) => {
      const issues: string[] = [];
      async function supplement<T>(source: string, request: Promise<T>) {
        try {
          return await request;
        } catch (error) {
          if (!(error instanceof HttpFailure) || error.status === 401) throw error;
          issues.push(`${source}${error.status === 403 ? "无查看权限" : "读取失败"}`);
        }
      }

      const [{ entries }, prefs, channels, workbench] = await Promise.all([
        directory(read),
        supplement("个人偏好", pluginPreferences(read)),
        supplement("渠道绑定", boundChannels(read)),
        permits(actor, "manager") ? workbenchInstallations(read, issues) : [],
      ]);
      const activeWorkbench = new Map<string, (typeof workbench)[number]>();
      for (const item of workbench)
        if (isActive(item.status)) activeWorkbench.set(item.plugin, item);
      type Entry = (typeof entries)[number];
      const selected = new Map<Entry, string>();
      const bindings = new Map<Entry, string[]>();
      const pending = new Map<RuntimeExtension, Entry[]>();
      const root = permits(actor, "root");
      for (const item of entries) {
        const key = item.id.toLowerCase();
        if (item.source === "official") prefs?.themes.delete(key);
        else if (prefs?.themes.has(key)) continue;
        const ext = item.category;
        if (ext === "ui_theme") {
          if (prefs?.active === item.id) selected.set(item, "当前主题");
          continue;
        }
        if (ext === "workbench_preset") {
          if (prefs?.installed.has(item.id)) selected.set(item, "已安装预设");
          continue;
        }
        if (ext === "workbench") {
          if (
            isActive(item.statuses[0]?.status) &&
            !item.bindings.some((id) => activeWorkbench.has(id))
          )
            selected.set(item, "平台已启用");
          continue;
        }
        if (ext === "notification_channel" && channels) {
          const ids = item.bindings.filter((id) => channels.delete(id));
          if (ids.length) {
            bindings.set(item, ids);
            selected.set(item, "个人已绑定");
            continue;
          }
        }
        if (isActive(item.statuses[0]?.status)) selected.set(item, "平台已启用");
        else if (root) {
          const group = pending.get(ext);
          if (group) group.push(item);
          else pending.set(ext, [item]);
        }
      }
      await Promise.all(
        Array.from(pending, async ([ext, candidates]) => {
          const active = await supplement(`${categories[ext]}实例`, activeInstallations(read, ext));
          if (!active) return;
          for (const item of candidates)
            if (item.bindings.some((id) => active.has(id))) selected.set(item, "实例已启用");
        }),
      );

      const rows: Row[] = [];
      let total = 0;
      function include(
        row: Row,
        type: keyof typeof categories,
        source: string | undefined,
        reason: string,
      ) {
        total++;
        if ((category && category !== type) || (tier && tier !== source)) return;
        row.values.category = categories[type];
        row.values.tier = label(tiers, source);
        row.values.reason = reason;
        row.facts.unshift(...facts("已启用", { 启用依据: reason }));
        if (
          !q ||
          matching(
            q,
            row.facts.map((f) => f.value),
          )
        )
          rows.push(row);
      }
      for (const item of entries) {
        const reason = selected.get(item);
        if (!reason) continue;
        const row = catalogRow(item);
        const ids = bindings.get(item);
        if (ids) row.facts.push(...facts("个人绑定", { "绑定渠道 ID": names(ids) }));
        include(row, item.category, item.tier, reason);
      }
      for (const item of activeWorkbench.values())
        include(workbenchRow(item), "workbench", item.tier, "实例已启用");
      if (prefs?.active) {
        const theme = prefs.themes.get(prefs.active.toLowerCase());
        if (theme?.plugin_id === prefs.active) {
          const row = themeRow(theme, true);
          row.values.state = "不适用";
          include(row, "ui_theme", "third_party", "当前主题");
        }
      }
      if (channels)
        for (const channel of channels.values())
          include(channelRow(channel), "notification_channel", channel.source_tier, "目录外已绑定");

      const next = (patch: Filter) => enabled({ ...filter, ...patch });
      return collection(
        [
          ["name", "插件"],
          ["reason", "启用依据"],
          ["state", "平台状态"],
          ["category", "类型"],
          ["tier", "来源"],
        ],
        rows,
        {
          total: issues.length ? null : rows.length,
          summary: [
            ...issues,
            category && label(categories, category),
            tier && label(tiers, tier),
            q,
            "个人绑定不代表平台已启用 · 多版本按首条平台状态判断",
            root && "另计已启用实例",
          ]
            .filter(Boolean)
            .join(" · "),
          counts: `${issues.length ? "已启用总数未知 · 已确认" : "已启用"} ${total} · 匹配 ${rows.length}`,
          empty: issues.length
            ? "未能核对全部来源，请刷新后重试"
            : total
              ? "没有匹配的插件，请清除筛选或搜索词"
              : "暂无已启用的插件",
          choices: [
            { label: "清除筛选", link: enabled() },
            ...options("全部类型", categories, (category) => next({ category })),
            ...options("全部来源", tiers, (tier) => next({ tier })),
          ],
        },
      );
    }),
    search: {
      label: "搜索已启用插件的名称、ID、发布方或能力",
      value: q,
      apply: (value) => enabled({ ...filter, q: value.trim() }),
    },
  };
}
