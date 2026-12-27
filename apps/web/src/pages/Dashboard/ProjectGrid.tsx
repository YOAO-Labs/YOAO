import { useRef } from "react";
import { Card } from "@/components/ui/Card";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { VirtualGridViewport } from "@/components/ui/VirtualGridViewport";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { usePermissions } from "@/hooks/usePermissions";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import type { ProjectResponse } from "@/api/projects";
import {
  ProjectDirectoryActions,
  ProjectIdentity,
  ProjectProgress,
  ProjectStatus,
} from "./ProjectDirectoryItem";

interface Props {
  projects: ProjectResponse[];
  canManage: (p: ProjectResponse) => boolean;
  onSettings: (p: ProjectResponse) => void;
  returnTo: string;
  total?: number | null;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  isFetchNextPageError?: boolean;
  onFetchNextPage?: () => void;
  resetKey?: string;
}

export const projectGridClass =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3";

export function ProjectGrid({
  projects,
  canManage,
  onSettings,
  returnTo,
  total,
  hasNextPage = false,
  isFetchingNextPage = false,
  isFetchNextPageError = false,
  onFetchNextPage,
  resetKey,
}: Props) {
  const { isPersonal } = usePermissions();
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange } = useVirtualInfiniteList({
    itemCount: projects.length,
    estimateSize: 184,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage: () => onFetchNextPage?.(),
    resetKey,
    scrollElementRef,
  });

  return (
    <VirtualGridViewport
      items={projects}
      getItemKey={(project) => project.id}
      minColumnWidth={280}
      gap={12}
      estimateRowHeight={184}
      ariaLabel="项目网格"
      className="max-h-[min(68vh,720px)]"
      scrollElementRef={scrollElementRef}
      sentinelRef={sentinelRef}
      onVisibleRangeChange={handleVisibleRange}
      renderItem={(project) => {
        const manage = canManage(project);
        return (
          <Card>
            <div className="flex min-h-full flex-col gap-2.5 p-(--sc-pad-box-x)">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <ProjectIdentity project={project} canManage={manage} />
                </div>
                <ProjectStatus status={project.status} />
              </div>
              <ProjectProgress project={project} canManage={manage} />
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                {!isPersonal && (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <UserAvatar
                      size="sm"
                      user={{ name: project.owner_name, avatar_ref: project.owner_avatar_ref }}
                    />
                    <span className="wrap-anywhere">{project.owner_name ?? "—"}</span>
                    <span className="shrink-0">· {project.member_count ?? 0} 成员</span>
                  </div>
                )}
                <span>截止 {project.due_date ?? "—"}</span>
              </div>
              <div className="mt-auto">
                <ProjectDirectoryActions
                  project={project}
                  canManage={manage}
                  onSettings={onSettings}
                  returnTo={returnTo}
                />
              </div>
            </div>
          </Card>
        );
      }}
      footer={
        <VirtualListFooter
          loadedCount={projects.length}
          total={total}
          hasNextPage={hasNextPage}
          isFetchingNextPage={isFetchingNextPage}
          isFetchNextPageError={isFetchNextPageError}
          onRetryNextPage={onFetchNextPage}
          onLoadMore={onFetchNextPage}
        />
      }
    />
  );
}
