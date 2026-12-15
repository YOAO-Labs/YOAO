import { matchPath } from "react-router-dom";
import type { IconName } from "@/components/ui/Icon";
import type { PageKey, PlatformRole } from "@/types";
import type { SidebarBadge, SidebarTreeItem, SidebarTreeSubItem } from "./SidebarTreeNav";

export type DestinationId =
  | "overview"
  | "projectsAdmin"
  | "projects"
  | "annotate"
  | "review"
  | "aiPre"
  | "modelMarket"
  | "training"
  | "datasets"
  | "storage"
  | "projectTemplates"
  | "users"
  | "audit"
  | "adminPeople"
  | "adminAnalytics"
  | "adminHealth"
  | "bugs"
  | "myPerformance"
  | "plugins"
  | "settings";

export interface NavDestination {
  page: PageKey;
  path: string;
  icon: IconName;
  label: string;
}

export const NAV: Record<DestinationId, NavDestination> = {
  overview: { page: "dashboard", path: "/overview", icon: "home", label: "平台概览" },
  projectsAdmin: { page: "dashboard", path: "/dashboard", icon: "folderKanban", label: "项目管理" },
  projects: { page: "dashboard", path: "/dashboard", icon: "dashboard", label: "项目总览" },
  annotate: { page: "annotate", path: "/annotate", icon: "target", label: "标注工作" },
  review: { page: "review", path: "/review", icon: "clipboardCheck", label: "质检审核" },
  aiPre: { page: "ai-pre", path: "/ai-pre", icon: "sparkles", label: "AI 预标注" },
  modelMarket: { page: "model-market", path: "/model-market", icon: "bot", label: "模型市场" },
  training: { page: "training", path: "/training", icon: "listStart", label: "训练队列" },
  datasets: { page: "datasets", path: "/datasets", icon: "layers", label: "数据集" },
  storage: { page: "storage", path: "/storage", icon: "db", label: "存储管理" },
  projectTemplates: {
    page: "project-templates",
    path: "/project-templates",
    icon: "book",
    label: "项目模板",
  },
  users: { page: "users", path: "/users", icon: "userRoundCog", label: "用户与权限" },
  audit: { page: "audit", path: "/audit", icon: "shield", label: "审计日志" },
  adminPeople: {
    page: "admin-people",
    path: "/admin/people",
    icon: "chartPerformance",
    label: "标注员绩效",
  },
  adminAnalytics: {
    page: "admin-analytics",
    path: "/admin/analytics",
    icon: "chartAnalytics",
    label: "离线分析",
  },
  adminHealth: {
    page: "admin-health",
    path: "/admin/health",
    icon: "activity",
    label: "系统健康",
  },
  bugs: { page: "bugs", path: "/bugs", icon: "bug", label: "Bug 反馈" },
  myPerformance: {
    page: "my-performance",
    path: "/me/performance",
    icon: "gauge",
    label: "我的绩效",
  },
  plugins: { page: "plugins", path: "/plugins", icon: "puzzle", label: "插件市场" },
  settings: { page: "settings", path: "/settings", icon: "settings", label: "设置" },
};

export const ACCOUNT_DESTINATIONS = [NAV.users, NAV.audit, NAV.adminHealth, NAV.bugs, NAV.settings];

export interface SubNavItem {
  key: string;
  label: string;
  icon: IconName;
  to: string;
  active: boolean;
  replace?: boolean;
}

export type SystemHealthTabKey = "services" | "performance";

export interface SystemHealthTabMeta {
  key: SystemHealthTabKey;
  label: string;
  icon: IconName;
}

const SYSTEM_HEALTH_TABS: readonly SystemHealthTabMeta[] = [
  {
    key: "services",
    label: "服务健康",
    icon: "activity",
  },
  {
    key: "performance",
    label: "性能监控",
    icon: "gauge",
  },
];

export function systemHealthPath(tab: SystemHealthTabKey, search = "") {
  const params = new URLSearchParams(search);
  if (tab === "services") params.delete("tab");
  else params.set("tab", tab);
  const query = params.toString();
  return query ? `${NAV.adminHealth.path}?${query}` : NAV.adminHealth.path;
}

export function getSystemHealthNavigation(role: PlatformRole, search = "") {
  const canSeeServices = role === "super_admin";
  const tabs = canSeeServices
    ? SYSTEM_HEALTH_TABS
    : SYSTEM_HEALTH_TABS.filter((item) => item.key === "performance");
  const rawTab = new URLSearchParams(search).get("tab");
  const activeTab: SystemHealthTabKey =
    !canSeeServices || rawTab === "performance" ? "performance" : "services";
  const selected = tabs.find((item) => item.key === activeTab) ?? tabs[0];
  const items: SubNavItem[] = tabs.map((item) => ({
    key: item.key,
    label: item.label,
    icon: item.icon,
    to: systemHealthPath(item.key, search),
    active: item.key === selected.key,
    replace: false,
  }));
  return { label: NAV.adminHealth.label, canSeeServices, activeTab, selected, items };
}

export type SettingsSectionKey = "profile" | "apikeys" | "notifications" | "system";

export interface SettingsSectionMeta {
  key: SettingsSectionKey;
  label: string;
  icon: IconName;
}

const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    key: "profile",
    label: "个人资料",
    icon: "user",
  },
  {
    key: "apikeys",
    label: "API 密钥",
    icon: "key",
  },
  {
    key: "notifications",
    label: "通知偏好",
    icon: "slidersHorizontal",
  },
  {
    key: "system",
    label: "高级设置",
    icon: "settings",
  },
];

export function settingsSectionPath(section: SettingsSectionKey, search = "", hash = "") {
  const params = new URLSearchParams(search);
  params.delete("section");
  const query = params.toString();
  return `${NAV.settings.path}/${section}${query ? `?${query}` : ""}${hash}`;
}

export function getSettingsNavigation(role: PlatformRole, search = "", pathname = "") {
  const sections =
    role === "super_admin"
      ? SETTINGS_SECTIONS
      : SETTINGS_SECTIONS.filter((item) => item.key !== "system");
  const pathSection = matchPath("/settings/:section", pathname)?.params.section;
  const requested = pathSection ?? new URLSearchParams(search).get("section");
  const selected = sections.find((item) => item.key === requested) ?? sections[0];
  const items: SubNavItem[] = sections.map((item) => ({
    key: item.key,
    label: item.label,
    icon: item.icon,
    to: settingsSectionPath(item.key),
    active: item.key === selected.key,
    replace: false,
  }));
  return { label: NAV.settings.label, sections, selected, items };
}

export type UsersTabKey = "members" | "roles" | "groups" | "invitations";

export interface UsersTabMeta {
  key: UsersTabKey;
  label: string;
  icon: IconName;
}

const USERS_TABS: readonly UsersTabMeta[] = [
  {
    key: "members",
    label: "成员",
    icon: "users",
  },
  {
    key: "roles",
    label: "角色",
    icon: "shield",
  },
  {
    key: "groups",
    label: "数据组",
    icon: "folder",
  },
  {
    key: "invitations",
    label: "邀请记录",
    icon: "mail",
  },
];

export function usersTabPath(tab: UsersTabKey, search = "") {
  const params = new URLSearchParams(search);
  if (tab === "members") params.delete("tab");
  else params.set("tab", tab);
  const query = params.toString();
  return query ? `${NAV.users.path}?${query}` : NAV.users.path;
}

export function getUsersNavigation(search = "") {
  const requested = new URLSearchParams(search).get("tab");
  const selected = USERS_TABS.find((item) => item.key === requested) ?? USERS_TABS[0];
  const items: SubNavItem[] = USERS_TABS.map((item) => ({
    key: item.key,
    label: item.label,
    icon: item.icon,
    to: usersTabPath(item.key, search),
    active: item.key === selected.key,
    replace: false,
  }));
  return { label: NAV.users.label, tabs: USERS_TABS, selected, items };
}

export type PluginMarketSectionKey = "plugins" | "instances";

export interface PluginMarketSectionMeta {
  key: PluginMarketSectionKey;
  label: string;
  icon: IconName;
}

export function pluginMarketSectionPath(
  section: PluginMarketSectionKey,
  role: PlatformRole,
): string {
  if (section === "instances") {
    if (role === "super_admin") return `${NAV.plugins.path}?tab=governance`;
    if (role === "project_admin") return `${NAV.plugins.path}?tab=instances`;
  }
  return NAV.plugins.path;
}

export function getPluginMarketNavigation(role: PlatformRole, search = "") {
  const sections: readonly PluginMarketSectionMeta[] =
    role === "super_admin"
      ? [
          { key: "plugins", label: "插件", icon: "blocks" },
          { key: "instances", label: "实例", icon: "shield" },
        ]
      : role === "project_admin"
        ? [
            { key: "plugins", label: "插件", icon: "blocks" },
            { key: "instances", label: "实例", icon: "layers" },
          ]
        : [{ key: "plugins", label: "插件", icon: "blocks" }];
  const params = new URLSearchParams(search);
  const rawTab = params.get("tab");
  const activeKey: PluginMarketSectionKey =
    (role === "super_admin" && (rawTab === "governance" || rawTab === "instances")) ||
    (role === "project_admin" && rawTab === "instances")
      ? "instances"
      : "plugins";
  const selected = sections.find((item) => item.key === activeKey) ?? sections[0];
  const hasSelectedPlugin = Boolean(params.get("plugin")?.trim());
  const items: SubNavItem[] = sections.map((item) => ({
    key: item.key,
    label: item.label,
    icon: item.icon,
    to: pluginMarketSectionPath(item.key, role),
    active: item.key === selected.key,
    replace: false,
  }));
  return { label: NAV.plugins.label, sections, selected, items, hasSelectedPlugin };
}

export interface NavSection {
  id: "workspace" | "ai" | "assets" | "analytics" | "plugins";
  icon: IconName;
  shortLabel: string;
  label: string;
  items: readonly DestinationId[];
}

export const navSectionsForRole = (role: PlatformRole): NavSection[] => [
  {
    id: "workspace",
    icon: "grid",
    shortLabel: "工作区",
    label: "工作区",
    items:
      role === "super_admin"
        ? ["projectsAdmin", "annotate", "review"]
        : ["projects", "annotate", "review"],
  },
  {
    id: "ai",
    icon: "brain",
    shortLabel: "智能",
    label: "智能与模型",
    items: ["aiPre", "modelMarket", "training"],
  },
  {
    id: "assets",
    icon: "archive",
    shortLabel: "资产",
    label: "数据与资产",
    items: ["datasets", "storage", "projectTemplates"],
  },
  {
    id: "analytics",
    icon: "chartPie",
    shortLabel: "分析",
    label: "绩效与分析",
    items: ["adminPeople", "adminAnalytics", "myPerformance"],
  },
  {
    id: "plugins",
    icon: "puzzle",
    shortLabel: "插件",
    label: "插件市场",
    items: ["plugins"],
  },
];

export interface SidebarSection extends Omit<NavSection, "items"> {
  items: NavDestination[];
}

export type SidebarPanel =
  | { kind: "none" }
  | { kind: "project"; projectId: string }
  | { kind: "system"; title: string; flatSettingsOnly: boolean }
  | { kind: "section"; section: SidebarSection };

export function getVisibleNavSections(
  role: PlatformRole,
  allowedPages: readonly PageKey[],
): SidebarSection[] {
  return navSectionsForRole(role)
    .map((section) => ({
      ...section,
      items: section.items.map((id) => NAV[id]).filter((item) => allowedPages.includes(item.page)),
    }))
    .filter((section) => section.items.length > 0);
}

export function getVisibleSystemDestinations(
  role: PlatformRole,
  allowedPages: readonly PageKey[],
): NavDestination[] {
  return ACCOUNT_DESTINATIONS.filter(
    ({ page }) => allowedPages.includes(page) && (page !== "bugs" || role === "super_admin"),
  );
}

export function getSystemRailMeta(
  role: PlatformRole,
  allowedPages: readonly PageKey[],
): {
  title: string;
  shortLabel: string;
  defaultPath: string;
  flatSettingsOnly: boolean;
} | null {
  const destinations = getVisibleSystemDestinations(role, allowedPages);
  if (destinations.length === 0) return null;
  const flatSettingsOnly = destinations.length === 1 && destinations[0].page === "settings";
  return {
    title: flatSettingsOnly ? NAV.settings.label : "系统与设置",
    shortLabel: "设置",
    defaultPath: destinations.some((item) => item.page === "settings")
      ? NAV.settings.path
      : destinations[0].path,
    flatSettingsOnly,
  };
}

export function resolveSidebarRoutePanel({
  pathname,
  role,
  allowedPages,
  sections,
  projectId,
}: {
  pathname: string;
  search?: string;
  role: PlatformRole;
  allowedPages: readonly PageKey[];
  sections: readonly SidebarSection[];
  projectId?: string;
}): SidebarPanel {
  if (projectId) return { kind: "project", projectId };
  const systemDestinations = getVisibleSystemDestinations(role, allowedPages);
  if (systemDestinations.some(({ path }) => matchPath({ path, end: false }, pathname))) {
    const meta = getSystemRailMeta(role, allowedPages);
    if (meta) {
      return { kind: "system", title: meta.title, flatSettingsOnly: meta.flatSettingsOnly };
    }
  }
  const matchedSection = sections.find((section) =>
    section.items.some(({ path }) => matchPath({ path, end: false }, pathname)),
  );
  return matchedSection ? { kind: "section", section: matchedSection } : { kind: "none" };
}

export function buildSystemTreeItems({
  pathname,
  search,
  role,
  allowedPages,
  flatSettingsOnly,
}: {
  pathname: string;
  search: string;
  role: PlatformRole;
  allowedPages: readonly PageKey[];
  flatSettingsOnly: boolean;
}): SidebarTreeItem[] {
  const onSettings = Boolean(matchPath({ path: NAV.settings.path, end: false }, pathname));
  const settingsNav = getSettingsNavigation(
    role,
    onSettings ? search : "",
    onSettings ? pathname : "",
  );
  const currentUrl = `${pathname}${search}`;

  if (flatSettingsOnly) {
    return settingsNav.items.map((item) => ({
      id: `sys-set-${item.key}`,
      label: item.label,
      icon: item.icon,
      to: onSettings && item.active ? currentUrl : item.to,
      active: onSettings && item.active,
      replace: item.replace,
    }));
  }

  const destinations = getVisibleSystemDestinations(role, allowedPages);
  const items: SidebarTreeItem[] = [];

  for (const dest of destinations) {
    if (dest.page === "users") {
      const onUsers = Boolean(matchPath({ path: NAV.users.path, end: false }, pathname));
      const usersNav = getUsersNavigation(onUsers ? search : "");
      items.push({
        id: "sys-users",
        label: dest.label,
        icon: dest.icon,
        to: usersNav.items[0]?.to ?? dest.path,
        active: onUsers,
        children: usersNav.items.map((sub) => ({
          id: `sys-users-${sub.key}`,
          label: sub.label,
          to: sub.to,
          active: onUsers && sub.active,
          replace: sub.replace,
        })),
      });
      continue;
    }

    if (dest.page === "admin-health") {
      const onHealth = Boolean(matchPath({ path: NAV.adminHealth.path, end: false }, pathname));
      const healthNav = getSystemHealthNavigation(role, onHealth ? search : "");
      items.push({
        id: "sys-health",
        label: dest.label,
        icon: dest.icon,
        to: healthNav.items[0]?.to ?? dest.path,
        active: onHealth,
        children:
          healthNav.items.length > 1
            ? healthNav.items.map((sub) => ({
                id: `sys-health-${sub.key}`,
                label: sub.label,
                to: sub.to,
                active: onHealth && sub.active,
                replace: sub.replace,
              }))
            : undefined,
      });
      continue;
    }

    if (dest.page === "settings") {
      items.push({
        id: "sys-settings",
        label: dest.label,
        icon: dest.icon,
        to: onSettings ? currentUrl : (settingsNav.items[0]?.to ?? dest.path),
        active: onSettings,
        children: settingsNav.items.map((sub) => ({
          id: `sys-set-${sub.key}`,
          label: sub.label,
          to: onSettings && sub.active ? currentUrl : sub.to,
          active: onSettings && sub.active,
          replace: sub.replace,
        })),
      });
      continue;
    }

    const active = Boolean(matchPath({ path: dest.path, end: false }, pathname));
    items.push({
      id: `sys-${dest.page}`,
      label: dest.label,
      icon: dest.icon,
      to: dest.path,
      active,
    });
  }

  return items;
}

function withTabParam(
  pathname: string,
  currentSearch: string,
  key: string,
  value: string,
  defaultValue?: string,
) {
  const params = new URLSearchParams(currentSearch);
  if (defaultValue !== undefined && value === defaultValue) params.delete(key);
  else params.set(key, value);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function buildSectionTreeItems({
  section,
  pathname,
  search,
  role,
  reviewCount,
  preAnnotatedTotal,
  failedTotal,
  datasetId,
}: {
  section: SidebarSection;
  pathname: string;
  search: string;
  role: PlatformRole;
  reviewCount: number;
  preAnnotatedTotal: number;
  failedTotal: number;
  datasetId?: string;
}): SidebarTreeItem[] {
  const cleanPathname = pathname.replace(/\/+$/, "") || "/";
  if (section.id === "plugins") {
    const onPlugins = Boolean(matchPath({ path: NAV.plugins.path, end: false }, cleanPathname));
    const pluginNav = getPluginMarketNavigation(role, onPlugins ? search : "");
    return pluginNav.items.map((item) => ({
      id: `plugins-${item.key}`,
      label: item.label,
      icon: item.icon,
      to: item.to,
      active: onPlugins && item.active,
      allowReselect: onPlugins && pluginNav.hasSelectedPlugin,
      replace: item.replace,
    }));
  }

  const params = new URLSearchParams(search);
  const isSuperAdmin = role === "super_admin";
  const isEmployee = role === "employee";

  return section.items.map((dest): SidebarTreeItem => {
    if (dest.page === "dashboard") {
      const onDashboard = cleanPathname === "/dashboard";
      if (isEmployee) {
        const rawMode = params.get("mode");
        const mode = rawMode === "review" || rawMode === "browse" ? rawMode : "annotate";
        const children: SidebarTreeSubItem[] = [
          {
            id: "emp-annotate",
            label: "标注工作",
            to: "/dashboard?mode=annotate",
            active: onDashboard && mode === "annotate",
          },
          {
            id: "emp-review",
            label: "质检工作",
            to: "/dashboard?mode=review",
            active: onDashboard && mode === "review",
          },
          {
            id: "emp-browse",
            label: "浏览项目",
            to: "/dashboard?mode=browse",
            active: onDashboard && mode === "browse",
          },
        ];
        return {
          id: "nav-dashboard",
          label: dest.label,
          icon: dest.icon,
          to: "/dashboard?mode=annotate",
          active: onDashboard,
          children,
        };
      }
      return {
        id: "nav-dashboard",
        label: dest.label,
        icon: dest.icon,
        to: dest.path,
        active: onDashboard,
      };
    }

    if (dest.page === "annotate") {
      const onAnnotate = Boolean(matchPath({ path: "/annotate", end: false }, cleanPathname));
      const rejectedOnly = params.get("status") === "rejected";
      return {
        id: "nav-annotate",
        label: dest.label,
        icon: dest.icon,
        to: dest.path,
        active: onAnnotate,
        children: [
          {
            id: "annotate-all",
            label: "全部批次",
            to: "/annotate",
            active: onAnnotate && !rejectedOnly,
          },
          {
            id: "annotate-rejected",
            label: "驳回待重做",
            to: "/annotate?status=rejected",
            active: onAnnotate && rejectedOnly,
          },
        ],
      };
    }

    if (dest.page === "review") {
      return {
        id: "nav-review",
        label: dest.label,
        icon: dest.icon,
        to: dest.path,
        active: Boolean(matchPath({ path: "/review", end: false }, cleanPathname)),
        badges: reviewCount > 0 ? [{ text: `${reviewCount} 待审核`, tone: "neutral" }] : undefined,
      };
    }

    if (dest.page === "ai-pre") {
      const onAiPre = Boolean(matchPath({ path: "/ai-pre", end: false }, cleanPathname));
      const onPipelines = cleanPathname === "/ai-pre/pipelines";
      const onJobs = cleanPathname === "/ai-pre/jobs";
      const jobsTab = params.get("tab") === "video" ? "video" : "image";
      const collapsedBadges: SidebarBadge[] = [];
      if (preAnnotatedTotal > 0) {
        collapsedBadges.push({
          text: String(preAnnotatedTotal),
          srLabel: "待接管",
          tone: "info",
        });
      }
      if (failedTotal > 0) {
        collapsedBadges.push({
          text: String(failedTotal),
          srLabel: "失败",
          tone: "danger",
        });
      }
      return {
        id: "nav-ai-pre",
        label: dest.label,
        icon: dest.icon,
        to: "/ai-pre",
        active: onAiPre,
        badges: collapsedBadges.length > 0 ? collapsedBadges : undefined,
        hideBadgesWhenOpen: true,
        children: [
          {
            id: "ai-pre-run",
            label: "执行预标注",
            to: "/ai-pre",
            active: onAiPre && !onPipelines && !onJobs,
            badge:
              preAnnotatedTotal > 0
                ? { text: `${preAnnotatedTotal} 待接管`, tone: "info" }
                : undefined,
          },
          {
            id: "ai-pre-pipelines",
            label: "编排库",
            to: "/ai-pre/pipelines",
            active: onPipelines,
          },
          {
            id: "ai-pre-jobs-image",
            label: "图像任务历史",
            to: onJobs
              ? withTabParam("/ai-pre/jobs", search, "tab", "image")
              : "/ai-pre/jobs?tab=image",
            active: onJobs && jobsTab === "image",
            badge: failedTotal > 0 ? { text: `${failedTotal} 失败`, tone: "danger" } : undefined,
          },
          {
            id: "ai-pre-jobs-video",
            label: "视频追踪历史",
            to: onJobs
              ? withTabParam("/ai-pre/jobs", search, "tab", "video")
              : "/ai-pre/jobs?tab=video",
            active: onJobs && jobsTab === "video",
          },
        ],
      };
    }

    if (dest.page === "model-market") {
      const onMarket = Boolean(matchPath({ path: "/model-market", end: false }, cleanPathname));
      const rawTab = params.get("tab");
      const activeTab =
        rawTab === "protocol" || rawTab === "registry" || (rawTab === "runtime" && isSuperAdmin)
          ? rawTab
          : "models";
      const children: SidebarTreeSubItem[] = [
        {
          id: "mm-models",
          label: "模型目录",
          to: "/model-market",
          active: onMarket && activeTab === "models",
        },
        {
          id: "mm-protocol",
          label: "协议能力",
          to: "/model-market?tab=protocol",
          active: onMarket && activeTab === "protocol",
        },
        ...(isSuperAdmin
          ? [
              {
                id: "mm-runtime",
                label: "运行时观测",
                to: "/model-market?tab=runtime",
                active: onMarket && activeTab === "runtime",
              },
            ]
          : []),
        {
          id: "mm-registry",
          label: "注册管理",
          to: "/model-market?tab=registry",
          active: onMarket && activeTab === "registry",
        },
      ];
      return {
        id: "nav-model-market",
        label: dest.label,
        icon: dest.icon,
        to: "/model-market",
        active: onMarket,
        children,
      };
    }

    if (dest.page === "training") {
      const onTraining = Boolean(matchPath({ path: "/training", end: false }, cleanPathname));
      const rawTab = params.get("tab");
      const activeTab = rawTab === "queue" || rawTab === "warehouses" ? rawTab : "start";
      return {
        id: "nav-training",
        label: dest.label,
        icon: dest.icon,
        to: "/training?tab=start",
        active: onTraining,
        children: [
          {
            id: "train-start",
            label: "开始训练",
            to: "/training?tab=start",
            active: onTraining && activeTab === "start",
          },
          {
            id: "train-queue",
            label: "队列与历史",
            to: "/training?tab=queue",
            active: onTraining && activeTab === "queue",
          },
          {
            id: "train-warehouses",
            label: "训练仓库",
            to: "/training?tab=warehouses",
            active: onTraining && activeTab === "warehouses",
          },
        ],
      };
    }

    if (dest.page === "datasets") {
      const onDatasets = Boolean(matchPath({ path: "/datasets", end: false }, cleanPathname));
      if (datasetId) {
        const rawTab = params.get("tab");
        const activeTab =
          rawTab === "sources" ||
          rawTab === "quality" ||
          rawTab === "projects" ||
          rawTab === "versions"
            ? rawTab
            : "data";
        const base = `/datasets/${datasetId}`;
        return {
          id: "nav-datasets",
          label: dest.label,
          icon: dest.icon,
          to: "/datasets",
          active: onDatasets,
          children: [
            {
              id: "ds-data",
              label: "数据样本",
              to: `${base}?tab=data`,
              active: activeTab === "data",
            },
            {
              id: "ds-sources",
              label: "来源与同步",
              to: `${base}?tab=sources`,
              active: activeTab === "sources",
            },
            {
              id: "ds-quality",
              label: "质量概览",
              to: `${base}?tab=quality`,
              active: activeTab === "quality",
            },
            {
              id: "ds-projects",
              label: "项目关联",
              to: `${base}?tab=projects`,
              active: activeTab === "projects",
            },
            {
              id: "ds-versions",
              label: "关联训练版本",
              to: `${base}?tab=versions`,
              active: activeTab === "versions",
            },
          ],
        };
      }
      return {
        id: "nav-datasets",
        label: dest.label,
        icon: dest.icon,
        to: "/datasets",
        active: onDatasets,
      };
    }

    if (dest.page === "storage") {
      const onStorage = Boolean(matchPath({ path: "/storage", end: false }, cleanPathname));
      const rawTab = params.get("tab");
      const activeTab =
        rawTab === "bindings" ||
        rawTab === "migration" ||
        rawTab === "video-failures" ||
        (isSuperAdmin && (rawTab === "agents" || rawTab === "usage"))
          ? rawTab
          : "locations";
      const storageSearch = onStorage ? search : "";
      const children: SidebarTreeSubItem[] = [
        {
          id: "storage-locations",
          label: "存储位置",
          to: withTabParam("/storage", storageSearch, "tab", "locations", "locations"),
          active: onStorage && activeTab === "locations",
        },
        {
          id: "storage-bindings",
          label: "用途映射",
          to: withTabParam("/storage", storageSearch, "tab", "bindings", "locations"),
          active: onStorage && activeTab === "bindings",
        },
        {
          id: "storage-migration",
          label: "迁移准备",
          to: withTabParam("/storage", storageSearch, "tab", "migration", "locations"),
          active: onStorage && activeTab === "migration",
        },
        ...(isSuperAdmin
          ? [
              {
                id: "storage-agents",
                label: "站点与 Agent",
                to: withTabParam("/storage", storageSearch, "tab", "agents", "locations"),
                active: onStorage && activeTab === "agents",
              },
              {
                id: "storage-usage",
                label: "平台对象占用",
                to: withTabParam("/storage", storageSearch, "tab", "usage", "locations"),
                active: onStorage && activeTab === "usage",
              },
            ]
          : []),
        {
          id: "storage-video-failures",
          label: "视频资产失败",
          to: withTabParam("/storage", storageSearch, "tab", "video-failures", "locations"),
          active: onStorage && activeTab === "video-failures",
        },
      ];
      return {
        id: "nav-storage",
        label: dest.label,
        icon: dest.icon,
        to: "/storage",
        active: onStorage,
        children,
      };
    }

    return {
      id: `nav-${dest.page}`,
      label: dest.label,
      icon: dest.icon,
      to: dest.path,
      active: Boolean(matchPath({ path: dest.path, end: false }, cleanPathname)),
    };
  });
}
