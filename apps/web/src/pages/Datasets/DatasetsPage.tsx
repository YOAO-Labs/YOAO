import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Database, FolderInput, Plus } from "lucide-react";
import { useInfiniteDatasets } from "@/hooks/useDatasets";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { usePermissions } from "@/hooks/usePermissions";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { ImportDatasetWizard } from "@/components/datasets/ImportDatasetWizard";
import { CreateReferenceDatasetModal } from "@/components/datasets/CreateReferenceDatasetModal";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { SearchInput } from "@/components/ui/SearchInput";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { listStyles } from "@/components/ui/listStyles";
import {
  datasetDetailPath,
  datasetsUrlCodec,
  legacyDatasetDetailPath,
  parseDatasetsUrl,
} from "./datasetsUrlState";

const typeLabels: Record<string, string> = {
  image: "图像",
  video: "视频",
  point_cloud: "3D 点云",
  multimodal: "多模态",
  other: "其他",
};
const typeFilterOptions: FilterComboboxOption[] = Object.entries(typeLabels)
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
    estimateSize: 64,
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
  const cell = "border-b border-border px-4 py-3 text-left text-sm";
  return (
    <Page layout="fill">
      <PageHeader
        title={NAV.datasets.label}
        description="浏览样本、管理来源与项目使用"
        actions={
          canManage && (
            <>
              <Button
                onClick={() => {
                  createdReference.current = null;
                  setReferenceOpen(true);
                }}
              >
                <FolderInput className="mr-1.5 size-3.5" />
                接入服务器目录
              </Button>
              <Button variant="primary" onClick={() => setImportOpen(true)}>
                <Plus className="mr-1.5 size-3.5" />
                新建数据集
              </Button>
            </>
          )
        }
      />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>共 {total ?? "—"} 个数据集</span>
        {canManage && (
          <Link
            className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
            to="/storage?tab=locations"
          >
            管理存储位置
          </Link>
        )}
      </div>
      {state.location_id && (
        <div className="mb-3 flex items-center gap-2 rounded-md bg-muted p-3 text-xs">
          <span>当前仅显示所选存储位置的可见数据集</span>
          <Button size="xs" onClick={() => patch({ location_id: undefined })}>
            清除位置筛选
          </Button>
        </div>
      )}
      <Card className={listStyles.pane}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-3">
          <SegmentedControl
            aria-label="数据集状态"
            value={state.state}
            onValueChange={(value) => patch({ state: value as typeof state.state })}
          >
            <SegmentedControlItem value="active">活动</SegmentedControlItem>
            <SegmentedControlItem value="archived">已归档</SegmentedControlItem>
            <SegmentedControlItem value="all">全部</SegmentedControlItem>
          </SegmentedControl>
          <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
            <SearchInput
              ariaLabel="搜索数据集"
              placeholder="搜索数据集..."
              value={query}
              onChange={(value) => {
                setQuery(value);
                patch({ query: value });
              }}
              width={240}
            />
            <FilterPanel
              open={filterOpen}
              onOpenChange={setFilterOpen}
              trigger={<FilterTrigger count={state.data_type ? 1 : 0} />}
              title="筛选数据集"
              className="w-72"
            >
              <div className="space-y-3">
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
            </FilterPanel>
          </div>
        </div>
        {result.error && !rows.length && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 p-4 text-xs text-status-danger"
          >
            {result.error.message}
            <Button size="sm" onClick={() => void result.refetch()}>
              重试数据集
            </Button>
          </div>
        )}
        <VirtualTableViewport
          items={rows}
          getItemKey={(ds) => ds.id}
          columnCount={6}
          estimateSize={64}
          className={`${listStyles.viewport} overflow-x-auto @container`}
          tableClassName={`${listStyles.table} min-w-full`}
          scrollElementRef={scrollRef}
          sentinelRef={sentinelRef}
          onVisibleRangeChange={handleVisibleRange}
          header={
            <tr>
              {["数据集", "类型", "样本数", "关联项目", "最近变更", ""].map((label, i) => (
                <th key={i} className={`${cell} bg-muted font-medium text-muted-foreground`}>
                  {label}
                </th>
              ))}
            </tr>
          }
          renderRow={(ds) => (
            <tr key={ds.id}>
              <td className={cell}>
                <Link
                  className="inline-flex items-center gap-2 font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                  to={datasetDetailPath(ds.id, location.search)}
                >
                  <Database className="size-3.5 shrink-0" />
                  {ds.name}
                </Link>
                {ds.archived_at && (
                  <Badge variant="outline" className="ml-2">
                    已归档
                  </Badge>
                )}
                <p className="mt-1 max-w-80 truncate text-muted-foreground">
                  {ds.description || ds.display_id}
                </p>
              </td>
              <td className={cell}>
                <Badge variant="outline">{typeLabels[ds.data_type] ?? ds.data_type}</Badge>
                {ds.has_scenes && (
                  <span className="ml-2 text-xs text-muted-foreground">含 Scene</span>
                )}
              </td>
              <td className={`${cell} tabular-nums`}>{ds.file_count.toLocaleString()}</td>
              <td className={`${cell} tabular-nums`}>{ds.project_count}</td>
              <td className={`${cell} text-muted-foreground`}>
                {new Date(ds.updated_at).toLocaleDateString("zh-CN")}
              </td>
              <td className={cell}>
                <Link
                  className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
                  to={datasetDetailPath(ds.id, location.search)}
                >
                  查看详情
                </Link>
              </td>
            </tr>
          )}
          empty={
            result.isLoading ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
                >
                  正在加载数据集…
                </td>
              </tr>
            ) : !result.error ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground"
                >
                  {state.query || state.data_type || state.location_id || state.state !== "active"
                    ? "没有匹配的数据集"
                    : "暂无数据集，接入服务器目录或上传文件开始"}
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
      </Card>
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
            if (createdReference.current)
              navigate(
                datasetDetailPath(createdReference.current, location.search, { tab: "sources" }),
              );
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
