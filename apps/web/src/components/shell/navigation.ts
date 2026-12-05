import { matchPath } from "react-router-dom";
import type { IconName } from "@/components/ui/Icon";
import type { PageKey, PlatformRole } from "@/types";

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

export interface DedicatedSubNav {
  label: string;
  items: SubNavItem[];
}

export type SystemHealthTabKey = "services" | "performance";

export interface SystemHealthTabMeta {
  key: SystemHealthTabKey;
  label: string;
  icon: IconName;
  description: string;
}

const SYSTEM_HEALTH_TABS: readonly SystemHealthTabMeta[] = [
  {
    key: "services",
    label: "服务健康",
    icon: "activity",
    description: "查看基础服务与队列探测状态，排查平台可用性。",
  },
  {
    key: "performance",
    label: "性能监控",
    icon: "gauge",
    description: "按宿主机实时查看推理服务的资源使用情况。",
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

export type SettingsSectionKey =
  | "profile"
  | "workbench"
  | "apikeys"
  | "feedback"
  | "notifications"
  | "system";

export interface SettingsSectionMeta {
  key: SettingsSectionKey;
  label: string;
  icon: IconName;
  description: string;
}

const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    key: "profile",
    label: "个人资料",
    icon: "user",
    description: "管理基本资料、登录密码、活跃会话与账号安全",
  },
  {
    key: "workbench",
    label: "标注偏好",
    icon: "image",
    description: "配置画布显示、编辑辅助与工作台默认行为",
  },
  {
    key: "apikeys",
    label: "API 密钥",
    icon: "key",
    description: "管理用于脚本与外部工具调用的个人访问密钥",
  },
  {
    key: "feedback",
    label: "我的反馈",
    icon: "flag",
    description: "查看你提交的问题反馈与处理进展",
  },
  {
    key: "notifications",
    label: "通知偏好",
    icon: "slidersHorizontal",
    description: "自定义各类站内通知的接收与弹窗提醒方式",
  },
  {
    key: "system",
    label: "系统设置",
    icon: "settings",
    description: "管理开放注册、邮件服务、模型运维与连接器白名单",
  },
];

export function settingsSectionPath(section: SettingsSectionKey, search = "") {
  const params = new URLSearchParams(search);
  if (section === "profile") params.delete("section");
  else params.set("section", section);
  const query = params.toString();
  return query ? `${NAV.settings.path}?${query}` : NAV.settings.path;
}

export function getSettingsNavigation(role: PlatformRole, search = "") {
  const sections =
    role === "super_admin"
      ? SETTINGS_SECTIONS
      : SETTINGS_SECTIONS.filter((item) => item.key !== "system");
  const requested = new URLSearchParams(search).get("section");
  const selected = sections.find((item) => item.key === requested) ?? sections[0];
  const items: SubNavItem[] = sections.map((item) => ({
    key: item.key,
    label: item.label,
    icon: item.icon,
    to: settingsSectionPath(item.key, search),
    active: item.key === selected.key,
    replace: true,
  }));
  return { label: NAV.settings.label, sections, selected, items };
}

export type UsersTabKey = "members" | "roles" | "groups" | "invitations";

export interface UsersTabMeta {
  key: UsersTabKey;
  label: string;
  icon: IconName;
  description: string;
}

const USERS_TABS: readonly UsersTabMeta[] = [
  {
    key: "members",
    label: "成员",
    icon: "users",
    description: "管理团队成员账号、状态筛选与批量分组",
  },
  {
    key: "roles",
    label: "角色",
    icon: "shield",
    description: "查看平台内置角色及其细分操作权限矩阵",
  },
  {
    key: "groups",
    label: "数据组",
    icon: "folder",
    description: "组织成员数据分组并查看各组成员分布",
  },
  {
    key: "invitations",
    label: "邀请记录",
    icon: "mail",
    description: "追踪已发出的注册邀请状态、重发或撤销邀请",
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

export interface NavSection {
  id: "workspace" | "ai" | "assets" | "analytics";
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
];

export interface SidebarSection extends Omit<NavSection, "items"> {
  items: NavDestination[];
}

export type SidebarPanel =
  | { kind: "none" }
  | { kind: "project"; projectId: string }
  | { kind: "subnav"; nav: DedicatedSubNav }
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

export function resolveSidebarRoutePanel({
  pathname,
  search,
  role,
  allowedPages,
  sections,
  projectId,
}: {
  pathname: string;
  search: string;
  role: PlatformRole;
  allowedPages: readonly PageKey[];
  sections: readonly SidebarSection[];
  projectId?: string;
}): SidebarPanel {
  if (projectId) return { kind: "project", projectId };
  if (
    matchPath({ path: NAV.adminHealth.path, end: false }, pathname) &&
    allowedPages.includes("admin-health")
  ) {
    const nav = getSystemHealthNavigation(role, search);
    return nav.items.length > 1 ? { kind: "subnav", nav } : { kind: "none" };
  }
  if (
    matchPath({ path: NAV.settings.path, end: false }, pathname) &&
    allowedPages.includes("settings")
  ) {
    const nav = getSettingsNavigation(role, search);
    return nav.items.length > 1 ? { kind: "subnav", nav } : { kind: "none" };
  }
  if (matchPath({ path: NAV.users.path, end: false }, pathname) && allowedPages.includes("users")) {
    const nav = getUsersNavigation(search);
    return nav.items.length > 1 ? { kind: "subnav", nav } : { kind: "none" };
  }
  const matchedSection = sections.find((section) =>
    section.items.some(({ path }) => matchPath({ path, end: false }, pathname)),
  );
  return matchedSection ? { kind: "section", section: matchedSection } : { kind: "none" };
}
