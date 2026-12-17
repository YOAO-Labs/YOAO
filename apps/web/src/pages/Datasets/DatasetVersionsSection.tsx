import { useMemo, useRef } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, Database, ExternalLink, Snowflake } from "lucide-react";
import type { DatasetResponse, DatasetWorkbenchProject } from "@/api/datasets";
import { buttonVariants } from "@/components/shadcn/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { InfoHint } from "@/components/ui/InfoHint";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { useDatasetTrainingVersions } from "@/hooks/useDatasets";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { formatDateTimeZh, TRAINING_VERSION_STATUS_META } from "./datasetPresentation";
import { datasetTrainingPath } from "./datasetTrainingSelection";
import { datasetSectionPath } from "./datasetsUrlState";

export function DatasetVersionsSection({
  ds,
  projects,
  archived,
}: {
  ds: DatasetResponse;
  projects: DatasetWorkbenchProject[];
  archived: boolean;
}) {
  const versions = useDatasetTrainingVersions(ds.id, 20, true);
  const versionItems = useMemo(
    () => versions.data?.pages.flatMap((page) => page.items) ?? [],
    [versions.data?.pages],
  );
  const versionTotal = versions.data?.pages[0]?.total ?? null;
  const versionsScrollRef = useRef<HTMLDivElement | null>(null);
  const {
    sentinelRef: versionsSentinelRef,
    handleVisibleRange: handleVersionsVisibleRange,
    triggerNextPage: triggerVersionsNextPage,
  } = useVirtualInfiniteList({
    itemCount: versionItems.length,
    estimateSize: 56,
    hasNextPage: Boolean(versions.hasNextPage),
    isFetchingNextPage: versions.isFetchingNextPage,
    isFetchNextPageError: versions.isFetchNextPageError,
    fetchNextPage: () => versions.fetchNextPage(),
    resetKey: `${ds.id}|versions`,
    scrollElementRef: versionsScrollRef,
    enabled: !versions.isLoading,
  });

  const manageableProjects = projects.filter((project) => !archived && project.can_manage);

  return (
    <section aria-label="关联训练版本" className={listStyles.pane}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">项目中的冻结训练版本</h2>
          <InfoHint
            kind="help"
            label="查看冻结训练版本说明"
            content="版本属于各自项目，图片与标注以冻结快照为准；活跃数据集的后续变更不会改写已有版本。"
          />
          {versionTotal != null && (
            <Badge variant="outline" className="tabular-nums">
              {versionTotal.toLocaleString()}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {manageableProjects.length === 1 ? (
            <Link
              to={datasetTrainingPath(manageableProjects[0].id, ds.id)}
              className={buttonVariants({ variant: "default", size: "sm" })}
            >
              <Snowflake aria-hidden="true" className="size-3.5" />
              冻结整份数据集
            </Link>
          ) : manageableProjects.length > 1 ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button size="sm" variant="primary">
                    <Snowflake aria-hidden="true" className="size-3.5" />
                    冻结整份数据集
                    <ChevronDown aria-hidden="true" className="size-3.5" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                {manageableProjects.map((project) => (
                  <DropdownMenuItem
                    key={project.id}
                    render={<Link to={datasetTrainingPath(project.id, ds.id)} />}
                  >
                    在「{project.name}」中冻结
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : !archived ? (
            <Link
              to={datasetSectionPath(ds.id, "projects")}
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              先关联项目
            </Link>
          ) : null}
        </div>
      </div>

      {versions.error && !versionItems.length && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          <CopyableError
            message={
              versions.error instanceof Error ? versions.error.message : "加载关联版本失败，请重试"
            }
          />
          <Button size="xs" onClick={() => void versions.refetch()}>
            重试
          </Button>
        </div>
      )}

      <div
        role="region"
        aria-label="关联训练版本列表"
        tabIndex={0}
        className={cn(listStyles.pane, "border-t border-border")}
      >
        <VirtualTableViewport
          items={versionItems}
          getItemKey={(version) => version.id}
          columnCount={5}
          estimateSize={56}
          tableAriaLabel="关联训练版本列表"
          tableAriaBusy={versions.isLoading || versions.isFetchingNextPage}
          className={cn(listStyles.viewport, "overflow-x-auto")}
          tableClassName={cn(listStyles.table, "min-w-[640px]")}
          scrollElementRef={versionsScrollRef}
          sentinelRef={versionsSentinelRef}
          onVisibleRangeChange={handleVersionsVisibleRange}
          header={
            <tr>
              <th scope="col">版本名称</th>
              <th scope="col">所属项目</th>
              <th scope="col">状态</th>
              <th scope="col">创建时间</th>
              <th scope="col" className="text-end">
                操作
              </th>
            </tr>
          }
          renderRow={(version) => {
            const statusMeta = TRAINING_VERSION_STATUS_META[version.status] ?? {
              label: version.status,
              variant: "outline" as const,
            };
            const versionUrl = `/projects/${version.project_id}/learning/data/${version.id}`;
            return (
              <tr key={version.id}>
                <td className="max-w-sm">
                  <Link
                    title={version.name}
                    className="block truncate rounded-sm font-medium text-foreground underline-offset-4 hover:underline"
                    to={versionUrl}
                  >
                    {version.name}
                  </Link>
                </td>
                <td
                  className="max-w-56 truncate text-muted-foreground"
                  title={version.project_name}
                >
                  {version.project_name}
                </td>
                <td className="whitespace-nowrap">
                  <Badge variant={statusMeta.variant} dot>
                    {statusMeta.label}
                  </Badge>
                </td>
                <td className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  <time dateTime={version.created_at}>{formatDateTimeZh(version.created_at)}</time>
                </td>
                <td className="whitespace-nowrap text-end">
                  <Link
                    aria-label={`查看训练版本「${version.name}」`}
                    to={versionUrl}
                    className={buttonVariants({ variant: "ghost", size: "xs" })}
                  >
                    查看版本
                    <ExternalLink aria-hidden="true" className="size-3" />
                  </Link>
                </td>
              </tr>
            );
          }}
          empty={
            versions.isLoading ? (
              <tr>
                <td colSpan={5} className={listStyles.empty}>
                  <span role="status">正在加载关联版本…</span>
                </td>
              </tr>
            ) : !versions.error ? (
              <tr>
                <td colSpan={5}>
                  <div className="sc-empty-enter flex flex-col items-center px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                    <Database aria-hidden="true" className="mb-2.5 size-6 text-muted-foreground" />
                    <h3 className="text-sm font-medium text-foreground">暂无可见的关联训练版本</h3>
                    <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                      {manageableProjects.length > 0
                        ? "冻结整份数据集或在「数据样本」中按筛选条件冻结，即可生成可复现的训练快照。"
                        : "请先在「项目关联」中绑定有管理权限的项目，再创建冻结训练版本。"}
                    </p>
                    {manageableProjects.length === 1 && (
                      <Link
                        to={datasetTrainingPath(manageableProjects[0].id, ds.id)}
                        className={cn(buttonVariants({ variant: "default", size: "sm" }), "mt-3")}
                      >
                        <Snowflake aria-hidden="true" className="size-3.5" />
                        冻结整份数据集
                      </Link>
                    )}
                    {manageableProjects.length === 0 && !archived && (
                      <Link
                        to={datasetSectionPath(ds.id, "projects")}
                        className={cn(buttonVariants({ variant: "outline", size: "sm" }), "mt-3")}
                      >
                        前往关联项目
                      </Link>
                    )}
                  </div>
                </td>
              </tr>
            ) : null
          }
          footer={
            <VirtualListFooter
              loadedCount={versionItems.length}
              total={versionTotal}
              hasNextPage={Boolean(versions.hasNextPage)}
              isFetchingNextPage={versions.isFetchingNextPage}
              isFetchNextPageError={versions.isFetchNextPageError}
              errorMessage={
                versions.error instanceof Error ? versions.error.message : "加载关联版本失败"
              }
              onRetryNextPage={() => void versions.fetchNextPage()}
              onLoadMore={triggerVersionsNextPage}
              loadMoreLabel="加载更多关联版本"
            />
          }
        />
      </div>
    </section>
  );
}
