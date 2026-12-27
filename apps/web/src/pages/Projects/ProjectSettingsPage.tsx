import { Activity, ClipboardCheck, TableProperties, Target } from "lucide-react";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import { ApiError } from "@/api/client";
import { Page, PageHeader } from "@/components/layout/Page";
import { Button, buttonVariants } from "@/components/shadcn/ui/button";
import { Badge } from "@/components/ui/Badge";
import { listStyles } from "@/components/ui/listStyles";
import { PROJECT_STATUS_LABELS } from "@/constants/roles";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { usePermissions } from "@/hooks/usePermissions";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { useProject } from "@/hooks/useProjects";
import type { ProjectStatus } from "@/types";
import { GeneralSection } from "./sections/GeneralSection";
import { MembersSection } from "./sections/MembersSection";
import { BatchesSection } from "./sections/BatchesSection";
import { ClassesSection } from "./sections/ClassesSection";
import { DatasetsSection } from "./sections/DatasetsSection";
import { MlBackendsSection } from "./sections/MlBackendsSection";
import { RenderingConfigSection } from "./sections/RenderingConfigSection";
import { VideoSamplingSection } from "./sections/VideoSamplingSection";
import { AnnotationGuideSection } from "./sections/AnnotationGuideSection";
import { ProjectReadinessSection } from "./sections/ProjectReadinessSection";
import {
  getProjectSettingsNavigation,
  projectSettingsSectionUrl,
  projectWorkbenchEntries,
} from "./projectSettingsNavigation";

export function ProjectSettingsPage() {
  const { id = "", section: routeSection = "" } = useParams<{ id: string; section?: string }>();
  const location = useLocation();
  const { isPersonal } = usePermissions();
  const { access, capabilities, hasCapability } = useProjectAccess(id);
  const { data: project, isLoading, error, refetch } = useProject(id);
  const isOwner = useIsProjectOwner(project ?? null);
  const superAdmin = access?.access_kind === "super_admin";
  const selected =
    project && isOwner
      ? getProjectSettingsNavigation(project, superAdmin, location.search, location.pathname, {
          isPersonal,
        }).selected
      : undefined;
  const section = selected?.key;

  if (isLoading) {
    return (
      <Page>
        <p role="status" className="text-center text-muted-foreground">
          正在加载项目…
        </p>
      </Page>
    );
  }
  if (error && !(error instanceof ApiError && (error.status === 403 || error.status === 404))) {
    return (
      <Page>
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          项目设置未能加载。
          <Button size="sm" variant="outline" onClick={() => void refetch()}>
            重新加载
          </Button>
        </div>
      </Page>
    );
  }
  if (error || !project || !selected) return <Navigate to="/unauthorized" replace />;

  if (routeSection !== selected.key) {
    return <Navigate replace to={projectSettingsSectionUrl(id, selected.key, location)} />;
  }

  const listSection =
    section === "batches" ||
    section === "members" ||
    section === "datasets" ||
    section === "ml-backends";
  const formSection =
    section === "general" ||
    section === "video-sampling" ||
    section === "rendering" ||
    section === "readiness";
  const [workbench] = projectWorkbenchEntries(project, capabilities, location, { isPersonal });
  const WorkbenchIcon = workbench?.role === "reviewer" ? ClipboardCheck : Target;
  const statusLabel = PROJECT_STATUS_LABELS[project.status as ProjectStatus];

  const content = (
    <>
      <p className="mb-1 text-xs wrap-anywhere text-muted-foreground lg:hidden">{project.name}</p>
      <PageHeader
        headingId="project-settings-heading"
        title={selected.label}
        meta={
          <>
            <span className="font-mono text-xs text-muted-foreground">{project.display_id}</span>
            <span aria-hidden="true" className="text-xs text-muted-foreground">
              ·
            </span>
            <span className="text-xs text-muted-foreground">{project.type_label}</span>
            {statusLabel && (
              <Badge
                variant={
                  project.status === "completed"
                    ? "success"
                    : project.status === "pending_review"
                      ? "warning"
                      : project.status === "archived"
                        ? "default"
                        : "accent"
                }
                dot
              >
                {statusLabel}
              </Badge>
            )}
          </>
        }
        actions={
          section === "general" ? (
            <>
              {superAdmin && !isPersonal && (
                <Link
                  to={`/audit?target_type=project&target_id=${project.id}`}
                  title="查看该项目的完整审计时间线"
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  <Activity aria-hidden="true" />
                  <span>审计追溯</span>
                </Link>
              )}
              {hasCapability("project.read") && (
                <Link
                  to={`/projects/${project.id}/data-manager/data`}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  <TableProperties aria-hidden="true" />
                  <span>Data Manager</span>
                </Link>
              )}
              {workbench && (
                <Link to={workbench.to} className={buttonVariants({ size: "sm" })}>
                  <WorkbenchIcon aria-hidden="true" />
                  <span>{workbench.label}</span>
                </Link>
              )}
            </>
          ) : undefined
        }
      />

      <section
        key={`${project.id}:${section}`}
        aria-labelledby="project-settings-heading"
        className={
          listSection
            ? `${listStyles.pane} border-t border-border pt-5`
            : "min-w-0 border-t border-border pt-5"
        }
      >
        {formSection ? (
          <div className="max-w-[1040px]">
            {section === "general" && (
              <GeneralSection project={project} canChangeOwner={superAdmin} />
            )}
            {section === "readiness" && <ProjectReadinessSection project={project} />}
            {section === "rendering" && <RenderingConfigSection project={project} />}
            {section === "video-sampling" && <VideoSamplingSection project={project} />}
          </div>
        ) : (
          <>
            {section === "classes" && <ClassesSection project={project} />}
            {section === "members" && <MembersSection project={project} />}
            {section === "datasets" && <DatasetsSection project={project} />}
            {section === "batches" && <BatchesSection project={project} />}
            {section === "ml-backends" && <MlBackendsSection project={project} />}
            {section === "annotation-guide" && <AnnotationGuideSection project={project} />}
          </>
        )}
      </section>
    </>
  );
  if (listSection) return <Page layout="fill">{content}</Page>;
  return <Page>{content}</Page>;
}
