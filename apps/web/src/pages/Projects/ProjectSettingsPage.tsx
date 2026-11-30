import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { useLayoutEffect, useRef } from "react";
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { useProject } from "@/hooks/useProjects";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePermissions } from "@/hooks/usePermissions";
import { GeneralSection } from "./sections/GeneralSection";
import { MembersSection } from "./sections/MembersSection";
import { OwnerSection } from "./sections/OwnerSection";
import { DangerSection } from "./sections/DangerSection";
import { BatchesSection } from "./sections/BatchesSection";
import { ClassesSection } from "./sections/ClassesSection";
import { DatasetsSection } from "./sections/DatasetsSection";
import { MlBackendsSection } from "./sections/MlBackendsSection";
import { RenderingConfigSection } from "./sections/RenderingConfigSection";
import { VideoSamplingSection } from "./sections/VideoSamplingSection";
import { AnnotationGuideSection } from "./sections/AnnotationGuideSection";
import { ProjectReadinessSection } from "./sections/ProjectReadinessSection";
import { buildWorkbenchUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import { ANNOTATION_GUIDE_UI_ENABLED } from "@/config/featureFlags";
import { PageContainer } from "@/components/layout/PageContainer";
import { listStyles } from "@/components/ui/listStyles";
import { cn } from "@/lib/utils";

const SECTIONS = [
  { key: "general", label: "基本信息", icon: "settings" },
  { key: "readiness", label: "开工准备", icon: "target" },
  { key: "classes", label: "类别与属性", icon: "rect" },
  { key: "members", label: "成员管理", icon: "users" },
  { key: "datasets", label: "关联数据集", icon: "db" },
  { key: "batches", label: "批次管理", icon: "layers" },
  { key: "ml-backends", label: "模型服务", icon: "bot" },
  { key: "rendering", label: "工作台规范", icon: "eye" },
  { key: "video-sampling", label: "视频采样", icon: "target" },
  { key: "annotation-guide", label: "标注指引", icon: "book" },
  { key: "owner", label: "负责人", icon: "user" },
  { key: "danger", label: "危险操作", icon: "trash" },
] as const;

export function ProjectSettingsPage() {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { role } = usePermissions();
  const { data: project, isLoading, error } = useProject(id);
  const isOwner = useIsProjectOwner(project ?? null);
  const narrow = useMediaQuery("(width < 48rem)");
  const tablist = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const list = tablist.current;
    if (!narrow || !list) return;

    const reveal = () => {
      const tab = list.querySelector(":focus") ?? list.querySelector('[aria-selected="true"]');
      if (!tab) return;
      const rail = list.getBoundingClientRect();
      const item = tab.getBoundingClientRect();
      const inset = list.clientLeft + parseFloat(getComputedStyle(list).paddingLeft);
      const left = item.left - rail.left - inset;
      const right = item.right - rail.right + inset;
      if (left < 0) list.scrollLeft += left;
      else if (right > 0) list.scrollLeft += right;
    };

    const resize = new ResizeObserver(reveal);
    resize.observe(list);
    list.addEventListener("focusin", reveal);
    return () => {
      resize.disconnect();
      list.removeEventListener("focusin", reveal);
    };
  }, [narrow, isOwner]);

  if (isLoading) {
    return <div className="p-15 text-center text-muted-foreground">加载中...</div>;
  }
  if (error || !project) {
    return <Navigate to="/unauthorized" replace />;
  }
  if (!isOwner) {
    return <Navigate to="/unauthorized" replace />;
  }

  const isVideoProject = project.data_type === "video";
  const isPointCloudProject =
    project.data_type === "lidar" ||
    project.data_type === "point_cloud" ||
    project.type_key === "lidar";
  const canOpenWorkbench =
    project.type_key === "image-det" || isVideoProject || isPointCloudProject;
  const visibleSections = SECTIONS.filter((s) => {
    if (s.key === "owner") return role === "super_admin";
    if (s.key === "video-sampling") return isVideoProject;
    if (s.key === "annotation-guide") return ANNOTATION_GUIDE_UI_ENABLED;
    return true;
  });
  const requested = searchParams.get("section");
  const key = requested === "attributes" ? "classes" : requested;
  const section = visibleSections.find((s) => s.key === key)?.key ?? "general";

  const listSection = section === "batches" || section === "members" || section === "datasets";

  return (
    <PageContainer className={listSection ? listStyles.page : undefined}>
      <div className="mb-4">
        <button
          type="button"
          onClick={() => navigate("/dashboard")}
          className="mb-2 inline-flex cursor-pointer appearance-none items-center gap-1 border-0 bg-transparent p-0 text-xs text-muted-foreground"
        >
          <Icon name="chevLeft" size={12} />
          返回 Dashboard
        </button>
        <div className="flex items-center justify-between gap-4 max-md:flex-col max-md:items-start">
          <div>
            <h1 className="mb-1 text-xl font-semibold">{project.name}</h1>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="mono">{project.display_id}</span>
              <span>·</span>
              <span>{project.type_label}</span>
              <span>·</span>
              <Badge
                variant={
                  project.status === "completed"
                    ? "success"
                    : project.status === "pending_review"
                      ? "warning"
                      : "accent"
                }
                dot
              >
                {project.status === "in_progress" && "进行中"}
                {project.status === "completed" && "已完成"}
                {project.status === "pending_review" && "待审核"}
                {project.status === "archived" && "已归档"}
              </Badge>
            </div>
          </div>
          <div className="flex gap-2">
            {role === "super_admin" && (
              <Button
                onClick={() => navigate(`/audit?target_type=project&target_id=${project.id}`)}
                title="查看该项目的完整审计时间线"
              >
                <Icon name="activity" size={12} />
                审计追溯
              </Button>
            )}
            <Button onClick={() => navigate(`/projects/${project.id}/data-manager`)}>
              <Icon name="dataManager" size={12} />
              Data Manager
            </Button>
            {canOpenWorkbench && (
              <Button
                onClick={() =>
                  navigate(
                    buildWorkbenchUrl(project.id, {
                      returnTo: currentWorkbenchReturnTo(location),
                    }),
                  )
                }
              >
                <Icon name="target" size={12} />
                打开工作台
              </Button>
            )}
          </div>
        </div>
      </div>

      <Tabs
        value={section}
        activation="manual"
        orientation={narrow ? "horizontal" : "vertical"}
        onValueChange={(next) => {
          if (next === null) return;
          const params = new URLSearchParams(searchParams);
          params.set("section", next);
          setSearchParams(params, { replace: true });
        }}
        className={cn(
          "grid grid-cols-[200px_minmax(0,1fr)] gap-5 max-md:grid-cols-1",
          listSection &&
            "min-h-0 flex-1 grid-rows-[minmax(0,1fr)] max-md:grid-rows-[auto_minmax(0,1fr)]",
        )}
      >
        <TabsList
          ref={tablist}
          aria-label="项目设置分区"
          className={cn(
            "flex min-w-0 flex-col gap-0.5 self-start rounded-lg border border-border bg-card p-1.5 max-md:flex-row max-md:overflow-x-auto",
            listSection && "md:max-h-full md:overflow-y-auto",
          )}
        >
          {visibleSections.map(({ key, label, icon }) => (
            <TabsTab
              key={key}
              value={key}
              data-testid={`settings-tab-${key}`}
              className="flex cursor-pointer items-center gap-2 self-stretch rounded-sm px-2.5 py-2 text-left text-sm font-medium whitespace-nowrap text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-selected:bg-muted aria-selected:font-semibold aria-selected:text-foreground max-md:shrink-0"
            >
              <Icon name={icon} size={13} />
              {label}
            </TabsTab>
          ))}
        </TabsList>

        <TabsPanel
          key={section}
          value={section}
          className={listSection ? listStyles.pane : "min-w-0"}
        >
          {section === "general" && <GeneralSection project={project} />}
          {section === "readiness" && <ProjectReadinessSection project={project} />}
          {section === "classes" && <ClassesSection project={project} />}
          {section === "members" && <MembersSection project={project} />}
          {section === "datasets" && <DatasetsSection key={project.id} project={project} />}
          {section === "batches" && <BatchesSection project={project} />}
          {section === "ml-backends" && <MlBackendsSection project={project} />}
          {section === "rendering" && <RenderingConfigSection project={project} />}
          {section === "video-sampling" && <VideoSamplingSection project={project} />}
          {section === "annotation-guide" && <AnnotationGuideSection project={project} />}
          {section === "owner" && <OwnerSection project={project} />}
          {section === "danger" && <DangerSection project={project} />}
        </TabsPanel>
      </Tabs>
    </PageContainer>
  );
}
