import type { IconName } from "@/components/ui/Icon";
import type { PageKey } from "@/types";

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
  overview: { page: "dashboard", path: "/overview", icon: "dashboard", label: "平台概览" },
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

export function systemHealthPath(tab: "services" | "performance", search = "") {
  const params = new URLSearchParams(search);
  if (tab === "services") params.delete("tab");
  else params.set("tab", tab);
  const query = params.toString();
  return query ? `${NAV.adminHealth.path}?${query}` : NAV.adminHealth.path;
}

export interface NavSection {
  label: string;
  items: readonly DestinationId[];
}

export const navSectionsForRole = (isSuperAdmin: boolean): NavSection[] => [
  {
    label: "工作区",
    items: isSuperAdmin
      ? ["overview", "projectsAdmin", "annotate", "review"]
      : ["projects", "annotate", "review"],
  },
  {
    label: "智能",
    items: ["aiPre", "modelMarket", "training"],
  },
  {
    label: "管理",
    items: [
      "datasets",
      "storage",
      "projectTemplates",
      "users",
      "audit",
      "adminPeople",
      "adminAnalytics",
      "adminHealth",
      ...(isSuperAdmin ? (["bugs"] as const) : []),
      "myPerformance",
      "settings",
    ],
  },
];
