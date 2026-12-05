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
  { key: "owner", label: "负责人" },
  { key: "danger", label: "危险操作" },
] as const;

type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export function getProjectSettingsNavigation(
  project: ProjectResponse,
  canChangeOwner: boolean,
  search: string,
) {
  const sections = SETTINGS_SECTIONS.filter(({ key }) => {
    if (key === "owner") return canChangeOwner;
    if (key === "video-sampling") return project.data_type === "video";
    if (key === "annotation-guide") return ANNOTATION_GUIDE_UI_ENABLED;
    return true;
  });
  const requested = new URLSearchParams(search).get("section");
  const key = requested === "attributes" ? "classes" : requested;
  return {
    sections,
    selected: sections.find((section) => section.key === key) ?? SETTINGS_SECTIONS[0],
  };
}

export function projectSettingsSectionUrl(
  projectId: string,
  key: SettingsSection["key"],
  current?: { search: string; hash: string },
) {
  const params = new URLSearchParams(current?.search);
  params.set("section", key);
  return `/projects/${projectId}/settings?${params}${current?.hash ?? ""}`;
}

const WORKBENCH_ENTRIES = [
  { role: "annotator", capability: "annotation.write", label: "打开标注工作台" },
  { role: "reviewer", capability: "review.write", label: "打开审核工作台" },
] as const;

export function projectWorkbenchEntries(
  project: ProjectResponse,
  capabilities: ReadonlySet<ProjectCapability>,
  location: Parameters<typeof currentWorkbenchReturnTo>[0],
) {
  const supported =
    project.type_key === "image-det" ||
    project.type_key === "lidar" ||
    project.data_type === "video" ||
    project.data_type === "lidar" ||
    project.data_type === "point_cloud";
  if (!supported) return [];

  const returnTo = currentWorkbenchReturnTo(location);
  return WORKBENCH_ENTRIES.filter(({ capability }) => capabilities.has(capability)).map(
    ({ role, label }) => ({
      role,
      label,
      to: buildProjectEntryUrl(project.id, role, { returnTo }),
    }),
  );
}
