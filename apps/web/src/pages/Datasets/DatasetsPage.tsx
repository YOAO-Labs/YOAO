import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Database, FolderInput, HardDrive, Plus } from "lucide-react";
import { useInfiniteDatasets } from "@/hooks/useDatasets";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { usePermissions } from "@/hooks/usePermissions";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { ImportDatasetWizard } from "@/components/datasets/ImportDatasetWizard";
import { CreateReferenceDatasetModal } from "@/components/datasets/CreateReferenceDatasetModal";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { buttonVariants } from "@/components/shadcn/ui/button";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { CopyableError } from "@/components/ui/CopyableError";
import { SearchInput } from "@/components/ui/SearchInput";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { listStyles } from "@/components/ui/listStyles";
import { cn } from "@/lib/utils";
import { DATASET_TYPE_LABELS, datasetTypeLabel, formatDateZh } from "./datasetPresentation";
import {
  datasetDetailPath,
  datasetSectionPath,
  datasetsUrlCodec,
  legacyDatasetDetailPath,
  parseDatasetsUrl,
  safeDatasetsReturn,
} from "./datasetsUrlState";

const typeFilterOptions: FilterComboboxOption[] = Object.entries(DATASET_TYPE_LABELS)
  .filter(([key]) => key !== "other")
  .map(([value, label]) => ({ value, label }));

export function DatasetsPage() {
  const revision = useSessionRevision();
  const [params] = useSearchParams();
  const legacy = legacyDatasetDetailPath(params);
  if (legacy) return <Navigate replace to={legacy} />;
  if (["connections", "connectors", "数据连接器"].includes(params.get("tab") ?? ""))
    return <Navigate replace to="/storage?tab=locations" />;
  return <DatasetsList key={revision} />;
}

function DatasetsList() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const state = parseDatasetsUrl(params);
  const capture = useSessionGuard();
  const currentOwner = capture();
  const { role } = usePermissions();
  const canManage = role === "super_admin" || role === "project_admin";
  const client = useQueryClient();
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const createdReference = useRef<string | null>(null);
  const importOpen = ["1", "new"].includes(params.get("import") ?? "");
  const [query, setQuery] = useState(state.query);
  useEffect(() => setQuery(state.query), [state.query]);
  const search = useDebouncedValue(query, 250);

  const result = useInfiniteDatasets({
    search: search.trim() || undefined,
    data_type: state.data_type,
    state: state.state,
    location_id: state.location_id,
    limit: 50,
  });
  const rows = useMemo(
    () => result.data?.pages.flatMap((page) => page.items) ?? [],
    [result.data?.pages],
  );
  const total = result.data?.pages[0]?.total ?? null;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: rows.length,
    estimateSize: 60,
    hasNextPage: Boolean(result.hasNextPage),
    isFetchingNextPage: result.isFetchingNextPage,
    isFetchNextPageError: result.isFetchNextPageError,
    fetchNextPage: () => result.fetchNextPage(),
    resetKey: `${search.trim()}|${state.data_type ?? ""}|${state.state}|${state.location_id ?? ""}`,
    scrollElementRef: scrollRef,
    enabled: !result.isLoading,
  });

  const patch = (values: Partial<typeof state>) =>
    setParams((current) =>
      datasetsUrlCodec.encode(current, { ...parseDatasetsUrl(current), ...values }),
    );
  const setImportOpen = (open: boolean) =>
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (open) next.set("import", "1");
      else next.delete("import");
      return next;
    });

  const hasFilters = Boolean(
    state.query || state.data_type || state.location_id || state.state !== "active",
  );
  const clearAllFilters = () => {
    setQuery("");
    patch({ query: "", data_type: undefined, location_id: undefined, state: "active" });
  };

  return (
    <Page layout="fill">
      <PageHeader
        title={NAV.datasets.label}
        meta={
          <Badge variant="outline" className="tabular-nums">
            {total == null ? "—" : `${total.toLocaleString()} 个数据集`}
          </Badge>
        }
        actions={
          canManage && (
            <>
              <Link
                to="/storage?tab=locations"
                className={buttonVariants({ variant: "ghost", size: "sm" })}
              >
                <HardDrive aria-hidden="true" className="size-3.5" />
                管理存储位置
              </Link>
              <Button
                size="sm"
                onClick={() => {
                  createdReference.current = null;
                  setReferenceOpen(true);
                }}
              >
                <FolderInput aria-hidden="true" className="size-3.5" />
                接入服务器目录
              </Button>
              <Button size="sm" variant="primary" onClick={() => setImportOpen(true)}>
                <Plus aria-hidden="true" className="size-3.5" />
                新建数据集
              </Button>
            </>
          )
        }
      />

      <div className={cn(listStyles.pane, "border-t border-border pt-3")}>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label="数据集状态"
              value={state.state}
              onValueChange={(value) => patch({ state: value as typeof state.state })}
            >
              <SegmentedControlItem value="active">活动</SegmentedControlItem>
              <SegmentedControlItem value="archived">已归档</SegmentedControlItem>
              <SegmentedControlItem value="all">全部</SegmentedControlItem>
            </SegmentedControl>
            {state.data_type && (
              <ActiveFilterChip
                label="类型"
                value={datasetTypeLabel(state.data_type)}
                onRemove={() => patch({ data_type: undefined })}
              />
            )}
            {state.location_id && (
              <ActiveFilterChip
                label="存储位置"
                value="指定位置"
                onRemove={() => patch({ location_id: undefined })}
              />
            )}
          </div>
          <div className="flex min-w-[200px] flex-1 items-center justify-end gap-2 sm:min-w-0 sm:flex-initial">
            <SearchInput
              ariaLabel="搜索数据集"
              placeholder="搜索数据集…"
              value={query}
              onChange={(value) => {
                setQuery(value);
                patch({ query: value });
              }}
              width={undefined}
              className="min-w-0 flex-1 sm:w-60 sm:flex-initial"
            />
            <FilterPanel
              open={filterOpen}
              onOpenChange={setFilterOpen}
              trigger={<FilterTrigger count={state.data_type ? 1 : 0} />}
              title="筛选数据集"
              className="w-72"
            >
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-muted-foreground">数据类型</span>
                  <FilterCombobox
                    label="数据类型"
                    placeholder="全部类型"
                    options={typeFilterOptions}
                    value={state.data_type ?? null}
                    emptyValue={null}
                    onValueChange={(next) =>
                      patch({
                        data_type: (next as typeof state.data_type) || undefined,
                      })
                    }
                    className="w-full"
                  />
                </div>
              </div>
            </FilterPanel>
          </div>
        </div>

        {result.error && !rows.length && (
          <div
            role="alert"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
          >
            <CopyableError message={result.error.message} />
            <Button size="xs" onClick={() => void result.refetch()}>
              重试
            </Button>
          </div>
        )}

        <div
          role="region"
          aria-label="数据集列表"
          tabIndex={0}
          className={cn(listStyles.pane, "border-t border-border")}
        >
          <VirtualTableViewport
            items={rows}
            getItemKey={(ds) => ds.id}
            columnCount={6}
            estimateSize={60}
            tableAriaLabel="数据集列表"
            tableAriaBusy={result.isLoading || result.isFetchingNextPage}
            className={cn(listStyles.viewport, "overflow-x-auto")}
            tableClassName={cn(listStyles.table, "min-w-[640px]")}
            scrollElementRef={scrollRef}
            sentinelRef={sentinelRef}
            onVisibleRangeChange={handleVisibleRange}
            header={
              <tr>
                <th scope="col">数据集</th>
                <th scope="col">类型</th>
                <th scope="col" className="text-end">
                  样本数
                </th>
                <th scope="col" className="text-end">
                  关联项目
                </th>
                <th scope="col">最近变更</th>
                <th scope="col" className="text-end">
                  <span className="sr-only">操作</span>
                </th>
              </tr>
            }
            renderRow={(ds) => {
              const detailHref = datasetDetailPath(ds.id, location.search);
              return (
                <tr key={ds.id} className="group">
                  <td className="min-w-0 max-w-md">
                    <div className="flex min-w-0 items-center gap-2">
                      <Database
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <Link
                        title={ds.name}
                        className="min-w-0 truncate rounded-sm font-medium text-foreground underline-offset-4 hover:underline"
                        to={detailHref}
                      >
                        {ds.name}
                      </Link>
                      {ds.archived_at && (
                        <Badge variant="warning" dot className="shrink-0">
                          已归档
                        </Badge>
                      )}
                    </div>
                    {ds.description ? (
                      <p
                        title={ds.description}
                        className="mt-0.5 max-w-md truncate text-xs text-muted-foreground"
                      >
                        {ds.description}
                      </p>
                    ) : (
                      <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                        {ds.display_id}
                      </p>
                    )}
                  </td>
                  <td className="whitespace-nowrap">
                    <div className="inline-flex items-center gap-1.5">
                      <Badge variant="outline">{datasetTypeLabel(ds.data_type)}</Badge>
                      {ds.has_scenes && <Badge variant="default">含 Scene</Badge>}
                    </div>
                  </td>
                  <td className={listStyles.numericCell}>{ds.file_count.toLocaleString()}</td>
                  <td className={listStyles.numericCell}>
                    {(ds.project_count ?? 0).toLocaleString()}
                  </td>
                  <td className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                    <time dateTime={ds.updated_at}>{formatDateZh(ds.updated_at)}</time>
                  </td>
                  <td className="whitespace-nowrap text-end">
                    <Link
                      aria-label={`查看「${ds.name}」详情`}
                      className={cn(
                        buttonVariants({ variant: "ghost", size: "xs" }),
                        "text-muted-foreground hover:text-foreground",
                      )}
                      to={detailHref}
                    >
                      详情
                      <ChevronRight aria-hidden="true" className="size-3.5 rtl:rotate-180" />
                    </Link>
                  </td>
                </tr>
              );
            }}
            empty={
              result.isLoading ? (
                <tr>
                  <td colSpan={6} className={listStyles.empty}>
                    <span role="status">正在加载数据集…</span>
                  </td>
                </tr>
              ) : !result.error ? (
                <tr>
                  <td colSpan={6}>
                    <div className="sc-empty-enter flex flex-col items-center px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center">
                      <Database
                        aria-hidden="true"
                        className="mb-2.5 size-6 text-muted-foreground"
                      />
                      <h2 className="text-sm font-medium text-foreground">
                        {hasFilters ? "没有匹配的数据集" : "尚未创建数据集"}
                      </h2>
                      <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                        {hasFilters
                          ? "调整搜索词或筛选条件，或清除全部筛选查看所有数据集。"
                          : "上传本地文件或接入已登记的服务器目录，统一管理图像、视频与点云样本。"}
                      </p>
                      <div className="mt-3 flex flex-wrap justify-center gap-2">
                        {hasFilters ? (
                          <Button size="sm" onClick={clearAllFilters}>
                            清除全部筛选
                          </Button>
                        ) : (
                          canManage && (
                            <>
                              <Button
                                size="sm"
                                variant="primary"
                                onClick={() => setImportOpen(true)}
                              >
                                <Plus aria-hidden="true" className="size-3.5" />
                                新建数据集
                              </Button>
                              <Button
                                size="sm"
                                onClick={() => {
                                  createdReference.current = null;
                                  setReferenceOpen(true);
                                }}
                              >
                                <FolderInput aria-hidden="true" className="size-3.5" />
                                接入服务器目录
                              </Button>
                            </>
                          )
                        )}
                      </div>
                    </div>
                  </td>
                </tr>
              ) : null
            }
            footer={
              <VirtualListFooter
                loadedCount={rows.length}
                total={total}
                hasNextPage={Boolean(result.hasNextPage)}
                isFetchingNextPage={result.isFetchingNextPage}
                isFetchNextPageError={result.isFetchNextPageError}
                errorMessage={result.error?.message ?? "加载更多数据集失败，请重试"}
                onRetryNextPage={() => void result.fetchNextPage()}
                onLoadMore={triggerNextPage}
                loadMoreLabel="加载更多数据集"
              />
            }
          />
        </div>
      </div>

      {referenceOpen && (
        <CreateReferenceDatasetModal
          onCreated={(ds) => {
            if (!currentOwner()) return;
            createdReference.current = ds.id;
            void client.invalidateQueries({ queryKey: ["datasets"] });
          }}
          onClose={() => {
            if (!currentOwner()) return;
            setReferenceOpen(false);
            if (createdReference.current) {
              const returnQuery = new URLSearchParams({
                return: safeDatasetsReturn(`/datasets${location.search}`),
              });
              navigate(datasetSectionPath(createdReference.current, "sources", `?${returnQuery}`));
            }
          }}
        />
      )}
      <ImportDatasetWizard
        open={importOpen && canManage}
        onClose={() => setImportOpen(false)}
        onUploaded={() => {
          if (currentOwner()) void client.invalidateQueries({ queryKey: ["datasets"] });
        }}
      />
    </Page>
  );
}
