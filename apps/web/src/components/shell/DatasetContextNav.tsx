import { useId, useMemo, useRef, useState } from "react";
import { Link, matchPath, useLocation } from "react-router-dom";
import type { DatasetResponse } from "@/api/datasets";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { Icon } from "@/components/ui/Icon";
import { Tooltip } from "@/components/ui/Tooltip";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { useDataset, useInfiniteDatasets } from "@/hooks/useDatasets";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { cn } from "@/lib/utils";
import { datasetTypeLabel } from "@/pages/Datasets/datasetPresentation";
import {
  datasetSectionPath,
  resolveDatasetSection,
  safeDatasetsReturn,
  type DatasetTab,
} from "@/pages/Datasets/datasetsUrlState";
import {
  SidebarHighlightScope,
  SidebarTreeNav,
  useSidebarExpandedGroups,
  type SidebarTreeItem,
} from "./SidebarTreeNav";

const PICKER_ROW_CLASS =
  "flex min-h-(--sc-ctrl-h-md) w-full min-w-0 flex-col items-start rounded-md px-2 py-1 text-start text-sm text-secondary-foreground no-underline hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

function DatasetSwitchOptions({
  datasetId,
  section,
  onSelect,
}: {
  datasetId: string;
  section: DatasetTab;
  onSelect: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search.trim());
  const datasets = useInfiniteDatasets({
    limit: 20,
    search: query || undefined,
    state: "all",
  });
  const hasLoaded = Boolean(datasets.data?.pages.length);
  const initialError = datasets.isError && !hasLoaded && !datasets.isFetchNextPageError;
  const ready = query === search.trim() && !datasets.isPending && !initialError;

  const items = useMemo(() => {
    if (!ready) return undefined;
    const seen = new Set<string>();
    const out: DatasetResponse[] = [];
    for (const page of datasets.data?.pages ?? []) {
      for (const item of page.items) {
        if (item.id === datasetId || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [datasetId, datasets.data, ready]);

  const { sentinelRef } = useVirtualInfiniteList({
    itemCount: items?.length ?? 0,
    estimateSize: 44,
    hasNextPage: Boolean(datasets.hasNextPage),
    isFetchingNextPage: datasets.isFetchingNextPage,
    isFetchNextPageError: datasets.isFetchNextPageError,
    fetchNextPage: () => datasets.fetchNextPage(),
    resetKey: query,
    scrollElementRef: scrollRef,
    enabled: ready,
  });

  const message = initialError
    ? "无法加载数据集，请重试。"
    : !ready
      ? "正在加载数据集…"
      : !items?.length && !datasets.hasNextPage
        ? "没有其他数据集"
        : "";

  return (
    <>
      <Input
        aria-label="搜索数据集"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="搜索数据集…"
        className="h-(--sc-ctrl-h-sm)"
      />
      <div role="status" className={cn("text-xs text-muted-foreground", message && "py-2")}>
        {message}
      </div>
      {initialError && (
        <Button type="button" size="sm" variant="outline" onClick={() => void datasets.refetch()}>
          重试
        </Button>
      )}
      {ready && ((items && items.length > 0) || datasets.hasNextPage) && (
        <div ref={scrollRef} className="max-h-72 overflow-y-auto overscroll-contain">
          {items && items.length > 0 && (
            <ul className="space-y-0.5">
              {items.map((item) => (
                <li key={item.id}>
                  <Link
                    to={datasetSectionPath(item.id, section)}
                    className={PICKER_ROW_CLASS}
                    onClick={onSelect}
                  >
                    <bdi className="block w-full truncate text-foreground">{item.name}</bdi>
                    <span className="block w-full truncate text-xs tabular-nums text-muted-foreground">
                      <span className="font-mono">{item.display_id}</span>
                      {" · "}
                      {datasetTypeLabel(item.data_type)}
                      {" · "}
                      {item.file_count.toLocaleString()} 样本
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />
          {(datasets.hasNextPage ||
            datasets.isFetchingNextPage ||
            datasets.isFetchNextPageError) && (
            <VirtualListFooter
              loadedCount={items?.length ?? 0}
              hasNextPage={Boolean(datasets.hasNextPage)}
              isFetchingNextPage={datasets.isFetchingNextPage}
              isFetchNextPageError={datasets.isFetchNextPageError}
              onRetryNextPage={() => void datasets.fetchNextPage()}
              onLoadMore={() => void datasets.fetchNextPage()}
              loadMoreLabel="加载更多数据集"
              showCount={false}
              showEndLabel={false}
              className="px-1 py-1.5"
            />
          )}
        </div>
      )}
    </>
  );
}

function DatasetSwitcher({
  dataset,
  section,
  rtl,
  onDismiss,
}: {
  dataset: DatasetResponse;
  section: DatasetTab;
  rtl: boolean;
  onDismiss?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const typeLabel = datasetTypeLabel(dataset.data_type);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip
        name={dataset.name}
        desc={`${dataset.display_id} · ${dataset.file_count.toLocaleString()} 样本 · ${typeLabel}`}
        side={rtl ? "left" : "right"}
      >
        <PopoverTrigger
          aria-label={`${dataset.name}，切换数据集`}
          className="sc-press flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="min-w-0 flex-1">
            <bdi className="block truncate text-sm font-semibold text-foreground">
              {dataset.name}
            </bdi>
            <span className="mt-0.5 block truncate text-xs tabular-nums text-muted-foreground">
              <span className="font-mono">{dataset.display_id}</span>
              {" · "}
              {dataset.file_count.toLocaleString()} 样本 · {typeLabel}
            </span>
          </span>
          <Icon name="chevDown" size={14} className="shrink-0 text-muted-foreground" />
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        align="start"
        className="max-h-(--available-height) w-(--anchor-width) space-y-1.5 overflow-auto overscroll-contain p-2"
      >
        <PopoverTitle className="text-sm">切换数据集</PopoverTitle>
        {open && (
          <DatasetSwitchOptions
            datasetId={dataset.id}
            section={section}
            onSelect={() => {
              setOpen(false);
              onDismiss?.();
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}

export function DatasetContextNav({
  datasetId,
  onDismiss,
}: {
  datasetId: string;
  onDismiss?: () => void;
}) {
  const location = useLocation();
  const dataHeadingId = useId();
  const usageHeadingId = useId();
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const datasetQuery = useDataset(datasetId);
  const dataset = !datasetQuery.isError ? datasetQuery.data : undefined;

  const cleanPathname = location.pathname.replace(/\/+$/, "") || "/";
  const pathSection = matchPath("/datasets/:datasetId/:section", cleanPathname)?.params.section;
  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const activeSection = useMemo(
    () => resolveDatasetSection(pathSection, params).section,
    [params, pathSection],
  );
  const returnParam = params.get("return");
  const returnTo = safeDatasetsReturn(returnParam);
  const backLabel = returnTo.startsWith("/storage") ? "返回存储位置" : "返回数据集";

  const { dataItems, usageItems } = useMemo(() => {
    const encodedId = encodeURIComponent(datasetId);
    const base = `/datasets/${encodedId}`;
    const currentUrl = `${cleanPathname}${location.search}`;
    const carryReturn = (path: string) =>
      returnParam ? `${path}?${new URLSearchParams({ return: returnParam })}` : path;

    const dataGroup: SidebarTreeItem[] = [
      {
        id: "ds-data",
        label: "数据样本",
        icon: "layers",
        to: activeSection === "data" ? currentUrl : carryReturn(base),
        active: activeSection === "data",
      },
      {
        id: "ds-sources",
        label: "来源与同步",
        icon: "folderOpen",
        to: activeSection === "sources" ? currentUrl : carryReturn(`${base}/sources`),
        active: activeSection === "sources",
      },
      {
        id: "ds-quality",
        label: "质量检测",
        icon: "clipboardCheck",
        to: activeSection === "quality" ? currentUrl : carryReturn(`${base}/quality`),
        active: activeSection === "quality",
      },
    ];

    const usageGroup: SidebarTreeItem[] = [
      {
        id: "ds-projects",
        label: "项目关联",
        icon: "link",
        to: activeSection === "projects" ? currentUrl : carryReturn(`${base}/projects`),
        active: activeSection === "projects",
      },
      {
        id: "ds-analytics",
        label: "标签统计",
        icon: "chartPerformance",
        to: activeSection === "analytics" ? currentUrl : carryReturn(`${base}/analytics`),
        active: activeSection === "analytics",
      },
      {
        id: "ds-versions",
        label: "关联训练版本",
        icon: "spline",
        to: activeSection === "versions" ? currentUrl : carryReturn(`${base}/versions`),
        active: activeSection === "versions",
      },
    ];

    return { dataItems: dataGroup, usageItems: usageGroup };
  }, [activeSection, cleanPathname, datasetId, location.search, returnParam]);

  const allItems = useMemo(() => [...dataItems, ...usageItems], [dataItems, usageItems]);
  const { expandedIds, setGroupOpen, toggleGroup, openGroup } = useSidebarExpandedGroups(allItems);

  return (
    <SidebarHighlightScope className="h-full min-h-0">
      <nav aria-label="数据集导航" className="min-w-0 space-y-3 px-3 pt-2.5 pb-4">
        <div className="space-y-1">
          <div className="relative">
            <Link
              to={returnTo}
              data-sidebar="menu-button"
              onClick={() => onDismiss?.()}
              className="sc-press relative flex min-h-(--sc-ctrl-h-sm) w-full items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground no-underline hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Icon name="arrowLeft" size={14} className="shrink-0 rtl:rotate-180" />
              <span className="truncate">{backLabel}</span>
            </Link>
          </div>
          {dataset ? (
            <DatasetSwitcher
              key={location.pathname}
              dataset={dataset}
              section={activeSection}
              rtl={rtl}
              onDismiss={onDismiss}
            />
          ) : (
            <div role="status" className="px-2 py-1 text-xs text-muted-foreground">
              {datasetQuery.isPending ? "正在加载数据集…" : ""}
            </div>
          )}
          <div aria-hidden="true" className="mx-2 pt-1.5">
            <div className="h-px bg-border/60" />
          </div>
        </div>

        <section aria-labelledby={dataHeadingId}>
          <h3 id={dataHeadingId} className="mb-1 px-2 text-xs font-medium text-muted-foreground">
            数据管理
          </h3>
          <SidebarTreeNav
            items={dataItems}
            expandedIds={expandedIds}
            onToggleGroup={toggleGroup}
            onSetGroupOpen={setGroupOpen}
            onOpenGroup={openGroup}
            onDismiss={onDismiss}
          />
        </section>

        <section aria-labelledby={usageHeadingId}>
          <h3 id={usageHeadingId} className="mb-1 px-2 text-xs font-medium text-muted-foreground">
            使用与血缘
          </h3>
          <SidebarTreeNav
            items={usageItems}
            expandedIds={expandedIds}
            onToggleGroup={toggleGroup}
            onSetGroupOpen={setGroupOpen}
            onOpenGroup={openGroup}
            onDismiss={onDismiss}
          />
        </section>
      </nav>
    </SidebarHighlightScope>
  );
}
