import type { ProjectCapability, ProjectResponse } from "@/api/projects";
import { ANNOTATION_GUIDE_UI_ENABLED } from "@/config/featureFlags";
import { buildProjectEntryUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";

const SETTINGS_SECTIONS = [
  { key: "general", label: "基本信息" },
  { key: "readiness", label: "开工准备" },
  { key: "classes", label: "类别与属性" },
  { key: "members", label: "成员管理" },
  { key: "datasets", label: "关联数据集" },
  { key: "batches", label: "批次管理" },
  { key: "ml-backends", label: "模型服务" },
  { key: "rendering", label: "工作台规范" },
  { key: "video-sampling", label: "视频采样" },
  { key: "annotation-guide", label: "标注指引" },
] as const;

type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type ProjectSettingsSectionKey = SettingsSection["key"];

const VALID_SECTION_KEYS = new Set<string>(SETTINGS_SECTIONS.map((section) => section.key));

export function normalizeProjectSettingsSection(
  raw: string | null | undefined,
): ProjectSettingsSectionKey | undefined {
  if (!raw) return undefined;
  const mapped =
    raw === "attributes" ? "classes" : raw === "owner" || raw === "danger" ? "general" : raw;
  return VALID_SECTION_KEYS.has(mapped) ? (mapped as ProjectSettingsSectionKey) : undefined;
}

export function extractProjectSettingsSectionFromPathname(pathname: string): string | undefined {
  const match = pathname.match(/^\/projects\/[^/]+\/settings\/([^/]+)\/?$/);
  return match?.[1];
}

export function getProjectSettingsNavigation(
  project: ProjectResponse,
  _canChangeOwner: boolean,
  search: string,
  pathname = "",
  options?: { isPersonal?: boolean },
) {
  const sections = SETTINGS_SECTIONS.filter(({ key }) => {
    if (key === "members" && options?.isPersonal) return false;
    if (key === "video-sampling") return project.data_type === "video";
    if (key === "annotation-guide") return ANNOTATION_GUIDE_UI_ENABLED;
    return true;
  });
  const requested =
    extractProjectSettingsSectionFromPathname(pathname) ??
    new URLSearchParams(search).get("section");
  const key = normalizeProjectSettingsSection(requested);
  return {
    sections,
    selected: sections.find((section) => section.key === key) ?? SETTINGS_SECTIONS[0],
  };
}

export function projectSettingsSectionUrl(
  projectId: string,
  key: ProjectSettingsSectionKey,
  current?: { search: string; hash: string },
) {
  const params = new URLSearchParams(current?.search);
  params.delete("section");
  const query = params.toString();
  return `/projects/${projectId}/settings/${key}${query ? `?${query}` : ""}${current?.hash ?? ""}`;
}

const WORKBENCH_ENTRIES = [
  { role: "annotator", capability: "annotation.write", label: "打开标注工作台" },
  { role: "reviewer", capability: "review.write", label: "打开审核工作台" },
] as const;

export function projectWorkbenchEntries(
  project: ProjectResponse,
  capabilities: ReadonlySet<ProjectCapability>,
  location: Parameters<typeof currentWorkbenchReturnTo>[0],
  options?: { isPersonal?: boolean },
) {
  const supported =
    project.type_key === "image-det" ||
    project.type_key === "lidar" ||
    project.data_type === "video" ||
    project.data_type === "lidar" ||
    project.data_type === "point_cloud";
  if (!supported) return [];

  const returnTo = currentWorkbenchReturnTo(location);
  return WORKBENCH_ENTRIES.filter(
    ({ role, capability }) =>
      capabilities.has(capability) && !(options?.isPersonal && role === "reviewer"),
  ).map(({ role, label }) => ({
    role,
    label,
    to: buildProjectEntryUrl(project.id, role, { returnTo }),
  }));
}
