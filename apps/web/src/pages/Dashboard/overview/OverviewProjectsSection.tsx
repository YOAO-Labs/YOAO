import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { PageSection } from "@/components/layout/PageSection";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { Tooltip } from "@/components/ui/Tooltip";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { listStyles } from "@/components/ui/listStyles";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { useToastStore } from "@/components/ui/Toast";
import { useProjectPage } from "@/hooks/useProjects";
import { usePermissions } from "@/hooks/usePermissions";
import { projectDisplayType } from "@/utils/projectDisplay";
import { buildProjectEntryUrl, currentWorkbenchReturnTo } from "@/utils/workbenchNavigation";
import type { ProjectResponse } from "@/api/projects";
import type { DashboardStatus } from "../dashboardUrlState";

const WORKBENCH_DATA_TYPES = new Set(["image", "video", "lidar"]);

const DATA_TYPE_ICONS: Record<string, IconName> = {
  image: "image",
  video: "video",
  lidar: "cube",
};

export interface OverviewProjectsSectionProps {
  totalProjects: number;
  inProgress: number;
  pendingReview: number;
  completed: number;
  archived: number;
}

interface StatusSegment {
  key: string;
  label: string;
  count: number;
  barClass: string;
  dotClass: string;
  filterStatus?: DashboardStatus;
}

function StatusRatioSegment({ pct, barClass }: { pct: number; barClass: string }) {
  const segRef = useElementStyle<HTMLSpanElement>({ width: `${pct}%` });
  return <span ref={segRef} className={`h-full min-w-1 ${barClass}`} />;
}

function ProjectStatusBadge({ status }: { status: ProjectResponse["status"] }) {
  switch (status) {
    case "in_progress":
      return (
        <Badge variant="accent" dot>
          进行中
        </Badge>
      );
    case "completed":
      return (
        <Badge variant="success" dot>
          已完成
        </Badge>
      );
    case "pending_review":
      return (
        <Badge variant="warning" dot>
          待审核
        </Badge>
      );
    case "archived":
      return (
        <Badge variant="outline" dot>
          已归档
        </Badge>
      );
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

export function OverviewProjectsSection({
  totalProjects,
  inProgress,
  pendingReview,
  completed,
  archived,
}: OverviewProjectsSectionProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { isPersonal } = usePermissions();
  const pushToast = useToastStore((s) => s.push);
  const {
    data: projectPage,
    isLoading,
    isError,
    refetch,
  } = useProjectPage({ limit: 5, include_total: false });

  const projects = projectPage?.items ?? [];
  const denom = Math.max(1, totalProjects);
  const segments: StatusSegment[] = [
    {
      key: "in_progress",
      label: "进行中",
      count: inProgress,
      barClass: "bg-chart-1",
      dotClass: "bg-chart-1",
      filterStatus: "in_progress",
    },
    ...(!isPersonal || pendingReview > 0
      ? [
          {
            key: "pending_review",
            label: "待审核",
            count: pendingReview,
            barClass: "bg-chart-3",
            dotClass: "bg-chart-3",
            filterStatus: "pending_review" as const,
          },
        ]
      : []),
    {
      key: "completed",
      label: "已完成",
      count: completed,
      barClass: "bg-chart-2",
      dotClass: "bg-chart-2",
      filterStatus: "completed",
    },
    {
      key: "archived",
      label: "已归档",
      count: archived,
      barClass: "bg-muted-foreground/40",
      dotClass: "bg-muted-foreground/40",
    },
  ];

  const onOpenProject = (p: ProjectResponse) => {
    if (p.data_type && WORKBENCH_DATA_TYPES.has(p.data_type)) {
      navigate(
        buildProjectEntryUrl(p.id, p.my_project_role, {
          returnTo: currentWorkbenchReturnTo(location),
        }),
      );
    } else {
      pushToast({
        msg: `项目 "${p.name}" 已打开`,
        sub: `${projectDisplayType(p)} 的标注界面尚未实现`,
      });
    }
  };

  return (
    <PageSection
      title="项目进展"
      actions={
        <div className="flex flex-wrap items-center gap-3">
          {!isLoading && projects.length > 0 && (
            <span className="text-xs text-muted-foreground">最近创建的 {projects.length} 个</span>
          )}
          <Link
            to="/dashboard"
            className="inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            查看全部项目
            <Icon name="chevRight" size={11} />
          </Link>
        </div>
      }
    >
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {segments.map((seg) => {
            const inner = (
              <>
                <span
                  aria-hidden="true"
                  className={`size-2 shrink-0 rounded-full ${seg.dotClass}`}
                />
                <span>{seg.label}</span>
                <span className="font-medium tabular-nums text-foreground">{seg.count}</span>
              </>
            );
            return seg.filterStatus ? (
              <Link
                key={seg.key}
                to={`/dashboard?status=${seg.filterStatus}`}
                className="inline-flex items-center gap-1.5 rounded-sm no-underline hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {inner}
              </Link>
            ) : (
              <span key={seg.key} className="inline-flex items-center gap-1.5">
                {inner}
              </span>
            );
          })}
        </div>
        <div
          aria-hidden="true"
          className="flex h-1.5 min-w-[160px] flex-1 overflow-hidden rounded-full bg-muted gap-px"
        >
          {segments
            .filter((seg) => seg.count > 0)
            .map((seg) => (
              <StatusRatioSegment
                key={seg.key}
                pct={(seg.count / denom) * 100}
                barClass={seg.barClass}
              />
            ))}
        </div>
      </div>

      <div className={listStyles.surface}>
        {isLoading && <div className={listStyles.empty}>加载中...</div>}
        {!isLoading && isError && (
          <div className={listStyles.empty}>
            <span>最近项目加载失败。</span>{" "}
            <Button size="sm" variant="ghost" onClick={() => void refetch()}>
              重试
            </Button>
          </div>
        )}
        {!isLoading && !isError && projects.length === 0 && (
          <div className={listStyles.empty}>
            暂无项目，可前往{" "}
            <Link to="/dashboard?new=1" className="text-foreground underline underline-offset-2">
              项目管理
            </Link>{" "}
            新建
          </div>
        )}
        {!isLoading && !isError && projects.length > 0 && (
          <ScrollArea className={listStyles.scroll}>
            <table className={listStyles.table}>
              <thead>
                <tr>
                  <th className="pl-4">项目</th>
                  {!isPersonal && <th>负责人</th>}
                  <th>任务进度</th>
                  <th>状态</th>
                  <th className="pr-4 text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => {
                  const total = p.total_tasks || 0;
                  const pct = total > 0 ? Math.round((p.completed_tasks / total) * 100) : 0;
                  const aiPct =
                    total > 0 && p.ai_enabled
                      ? Math.round(((p.ai_completed_tasks ?? 0) / total) * 100)
                      : 0;
                  const startedPct =
                    total > 0
                      ? Math.round(
                          (((p.in_progress_tasks ?? 0) + p.review_tasks + p.completed_tasks) /
                            total) *
                            100,
                        )
                      : 0;

                  return (
                    <tr
                      key={p.id}
                      className="cursor-pointer"
                      onClick={() => navigate(`/projects/${p.id}/settings/general`)}
                    >
                      <td className="pl-4">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
                            <Icon
                              name={DATA_TYPE_ICONS[p.data_type ?? "image"] ?? "image"}
                              size={14}
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="max-w-[260px] truncate text-sm font-medium">
                              {p.name}
                            </div>
                            <div className="max-w-[260px] truncate text-xs text-muted-foreground">
                              <span className="font-mono">{p.display_id}</span> ·{" "}
                              {projectDisplayType(p)}
                            </div>
                          </div>
                        </div>
                      </td>
                      {!isPersonal && (
                        <td>
                          <div className="flex min-w-0 items-center gap-2">
                            <UserAvatar
                              size="sm"
                              user={{ name: p.owner_name, avatar_ref: p.owner_avatar_ref }}
                            />
                            <div className="min-w-0">
                              <div className="max-w-[140px] truncate text-sm">
                                {p.owner_name ?? "—"}
                              </div>
                              <div className="text-xs tabular-nums text-muted-foreground">
                                {p.member_count} 名成员
                              </div>
                            </div>
                          </div>
                        </td>
                      )}
                      <td className="min-w-[160px]">
                        <div className="max-w-[200px]">
                          <ProgressBar value={pct} aiValue={aiPct} inProgressValue={startedPct} />
                          <div className="mt-1 flex items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
                            <span>
                              {p.completed_tasks.toLocaleString()} / {total.toLocaleString()}
                            </span>
                            <span className="font-medium text-foreground">{pct}%</span>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap">
                        <ProjectStatusBadge status={p.status} />
                      </td>
                      <td
                        className="w-px pr-4 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-1 whitespace-nowrap">
                          <Tooltip name="项目设置" side="top">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="size-8 px-0 text-muted-foreground hover:text-foreground has-[>svg]:px-0"
                              aria-label={`${p.name} 项目设置`}
                              onClick={() => navigate(`/projects/${p.id}/settings/general`)}
                            >
                              <Icon name="settings" size={14} />
                            </Button>
                          </Tooltip>
                          <Tooltip name="打开工作台" side="top">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="size-8 px-0 text-muted-foreground hover:text-foreground has-[>svg]:px-0"
                              aria-label={`打开 ${p.name} 工作台`}
                              onClick={() => onOpenProject(p)}
                            >
                              <Icon name="target" size={14} />
                            </Button>
                          </Tooltip>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ScrollArea>
        )}
      </div>
    </PageSection>
  );
}
