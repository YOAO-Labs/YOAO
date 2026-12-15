import { listStyles } from "@/components/ui/listStyles";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

import type {
  DataManagerEntityScope,
  DataManagerFilterField,
  DataManagerObject,
  DataManagerTrack,
  TaskFilterOp,
  TaskFilterRule,
  TaskSortItem,
} from "@/api/taskViews";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import { FilterCombobox } from "@/components/filters/FilterCombobox";
import { FilterValueEditor } from "@/components/filters/FilterValueEditor";
import { useFilterDraftValidity } from "@/components/filters/useFilterDraftValidity";
import { Skeleton } from "@/components/shadcn/ui/skeleton";
import { useAuthStore } from "@/stores/authStore";
import { usePermissions } from "@/hooks/usePermissions";
import {
  useCreateTaskView,
  useDataManagerObjects,
  useDataManagerSchema,
  useDataManagerTracks,
  useDeleteTaskView,
  useTaskViews,
  useUpdateTaskView,
} from "@/hooks/useTaskViews";
import { cn } from "@/lib/utils";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { filterOperatorLabel } from "@/lib/filters/types";
import {
  combineKeyword,
  collapseEmptyGroups,
  hasNestedGroups,
  isExpressionValid,
  isEmptyFilter,
  isFilterGroup,
  isFilterRule,
  removeAtPath,
  splitKeyword,
  updateRuleAtPath,
  validateFilterStructure,
  type DataManagerFilterExpression,
} from "./dataManagerFilterExpression";
import { DataManagerAnalyticsPanel } from "./DataManagerAnalyticsPanel";
import { DataManagerErrorState } from "./DataManagerErrorState";
import { DataManagerExpressionEditor } from "./DataManagerExpressionEditor";
import {
  DataManagerFilterBar,
  DataManagerFilterTrigger,
  type DataManagerFilterChip,
} from "./DataManagerFilterBar";
import { DataManagerLensTabs } from "./DataManagerLensTabs";
import { DataManagerLensToolbar } from "./DataManagerLensToolbar";
import { DataManagerViewActions } from "./DataManagerViewActions";
import {
  DataManagerDeleteViewDialog,
  DataManagerDiscardViewDialog,
  DataManagerSaveViewDialog,
} from "./DataManagerViewDialogs";
import { DataManagerViewsRail } from "./DataManagerViewsRail";
import {
  EMPTY_VALUE,
  formatAnnotationSource,
  formatGeometryType,
  formatTrackQualityIssue,
} from "./dataManagerLabels";
import { EntityDetailSheet } from "./EntityDetailSheet";
import {
  DATA_MANAGER_FILTER_KEYS,
  dataManagerUrlCodec,
  hasFilterUrlOverrides,
  parseDataManagerUrl,
  resolveDataManagerSort,
  updateDataManagerUrl,
} from "./dataManagerUrlState";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";

type EntityScope = Exclude<DataManagerEntityScope, "tasks">;
type FilterNode = DataManagerFilterExpression;
type EntityRow = DataManagerObject | DataManagerTrack;

function displayValue(value: unknown) {
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

function entityRuleSummary(
  rule: FilterNode & { field: string; op: TaskFilterOp },
  field: DataManagerFilterField | undefined,
) {
  if (rule.op === "exists" || rule.op === "missing") return filterOperatorLabel(rule.op);
  if (rule.value === null) return `${filterOperatorLabel(rule.op)} 空值`;
  const raw = displayValue(rule.value);
  const option = field?.options.find((item) => item.value === raw);
  return `${filterOperatorLabel(rule.op)} ${(option?.label ?? raw) || "未填写"}`;
}

function sourceSummary(values: Record<string, number>) {
  const items = Object.entries(values).filter(([, count]) => count > 0);
  return items.length
    ? items.map(([key, count]) => `${formatAnnotationSource(key)} ${count}`).join(" / ")
    : EMPTY_VALUE;
}

function attributeSummary(values: Record<string, unknown>) {
  const items = Object.entries(values).slice(0, 3);
  return items.length
    ? items.map(([key, value]) => `${key}=${String(value)}`).join(" / ")
    : EMPTY_VALUE;
}

function formatDate(value: string | null) {
  if (!value) return EMPTY_VALUE;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

const NUMERIC_ENTITY_COLUMNS = new Set(["feedback", "confidence"]);

function objectCell(
  row: DataManagerObject,
  column: string,
  ordinal: number,
  trackOrdinals: ReadonlyMap<string, number>,
  onOpenDetail: () => void,
) {
  switch (column) {
    case "class_name":
      return (
        <button
          type="button"
          className="max-w-full truncate text-start font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          onClick={(event) => {
            event.stopPropagation();
            onOpenDetail();
          }}
        >
          {row.class_name}
        </button>
      );
    case "source":
      return <Badge variant="outline">{formatAnnotationSource(row.source)}</Badge>;
    case "tool_geometry":
      return `${row.tool_unit_id} / ${formatGeometryType(row.annotation_type)}`;
    case "track_id":
      return row.track_id ? (
        <span className="inline-flex items-center gap-1 font-sans tabular-nums">
          轨迹 {trackOrdinals.get(row.track_id)}
          <CopyValueButton
            value={row.track_id}
            kind="id"
            label={`复制对象轨迹 ${trackOrdinals.get(row.track_id)} ID`}
          />
        </span>
      ) : (
        EMPTY_VALUE
      );
    case "attributes":
      return attributeSummary(row.attributes);
    case "task_location":
      return `${row.task_display_id}${row.location.scene_name ? ` / ${row.location.scene_name}` : ""}${row.location.scene_frame_index !== null ? ` / F${row.location.scene_frame_index}` : row.location.video_frame_index !== null ? ` / F${row.location.video_frame_index}` : ""}`;
    case "feedback":
      return row.unresolved_feedback_count ? (
        <Badge variant="warning">{row.unresolved_feedback_count}</Badge>
      ) : (
        "0"
      );
    case "updated_at":
      return formatDate(row.updated_at);
    case "confidence":
      return row.confidence === null ? EMPTY_VALUE : row.confidence.toFixed(3);
    case "created_by":
      return row.created_by_name ?? EMPTY_VALUE;
    case "annotation_id":
      return (
        <span className="inline-flex items-center gap-1 font-sans tabular-nums">
          对象 {ordinal}
          <CopyValueButton value={row.annotation_id} kind="id" label="复制标注 ID" />
        </span>
      );
    default:
      return EMPTY_VALUE;
  }
}

function trackCell(
  row: DataManagerTrack,
  column: string,
  ordinal: number,
  onOpenDetail: () => void,
) {
  switch (column) {
    case "track_id":
      return (
        <span className="inline-flex items-center gap-1 font-sans tabular-nums">
          <button
            type="button"
            className="truncate text-start font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={(event) => {
              event.stopPropagation();
              onOpenDetail();
            }}
          >
            轨迹 {ordinal}
          </button>
          <CopyValueButton value={row.track_id} kind="id" label="复制轨迹 ID" />
        </span>
      );
    case "class_name":
      return row.class_name ?? "不一致";
    case "track_kind":
      return row.track_kind === "compact_video" ? "视频轨迹" : "Scene 轨迹";
    case "range":
      return row.start_frame === null ? "跨多个 Scene" : `F${row.start_frame} - F${row.end_frame}`;
    case "coverage":
      return row.track_kind === "compact_video"
        ? `${row.keyframe_count} 关键帧`
        : `${row.occurrence_count} 实例 / ${row.distinct_frame_count} 帧`;
    case "visibility":
      return `${row.outside_range_count} 不可见 / ${row.occluded_count} 遮挡`;
    case "sources":
      return sourceSummary(row.sources.annotation_sources);
    case "attributes":
      return attributeSummary(row.attributes);
    case "quality":
      return row.quality_issues.length
        ? row.quality_issues.map(formatTrackQualityIssue).join(" / ")
        : "正常";
    default:
      return EMPTY_VALUE;
  }
}

function signature(filter: FilterNode, sort: TaskSortItem[], columns: string[]) {
  return JSON.stringify({ filter_json: filter, sort_json: sort, columns_json: columns });
}

export function EntityDataManagerLens({
  projectId,
  projectName,
  projectDisplayId,
  projectOwnerId,
  scope,
  availableScopes,
  onScopeChange,
  onDirtyChange,
}: {
  projectId: string;
  projectName: string;
  projectDisplayId: string;
  projectOwnerId: string;
  scope: EntityScope;
  availableScopes: DataManagerEntityScope[];
  onScopeChange: (scope: DataManagerEntityScope) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const urlState = useUrlFilterState({
    codec: dataManagerUrlCodec,
    ownedKeys: DATA_MANAGER_FILTER_KEYS,
    defaults: {
      lens: scope,
      view: null,
      query: "",
      filter: null,
      sort: null,
      columns: null,
      selected: null,
    },
  });
  const currentUrl = urlState.state;
  const { role } = usePermissions();
  const user = useAuthStore((state) => state.user);
  const pushToast = useToastStore((state) => state.push);
  const viewsQ = useTaskViews(projectId, scope);
  const schemaQ = useDataManagerSchema(projectId, scope);
  const createView = useCreateTaskView(projectId);
  const updateView = useUpdateTaskView(projectId);
  const deleteView = useDeleteTaskView(projectId);
  const [selectedKey, setSelectedKey] = useState(
    currentUrl.lens === scope && currentUrl.view ? currentUrl.view : "builtin:all",
  );
  const draftOwner = `${projectId}:${user?.id ?? "anonymous"}:${scope}:${selectedKey}`;
  const mutationOwnerRef = useRef(draftOwner);
  mutationOwnerRef.current = draftOwner;
  const { hasInvalidDraft, onDraftValidityChange } = useFilterDraftValidity(draftOwner);
  const [keyword, setKeyword] = useState("");
  const [keywordFlushKey, setKeywordFlushKey] = useState(0);
  const debouncedKeyword = useDebouncedValue(keyword, 250, keywordFlushKey);
  const [filter, setFilter] = useState<FilterNode>({});
  const [appliedFilter, setAppliedFilter] = useState<FilterNode>({});
  const [sort, setSort] = useState<TaskSortItem[]>([]);
  const [columns, setColumns] = useState<string[]>([]);
  const [baseline, setBaseline] = useState("");
  const [selected, setSelected] = useState(currentUrl.lens === scope ? currentUrl.selected : null);
  const [pendingViewKey, setPendingViewKey] = useState<string | null>(null);
  const [pendingScope, setPendingScope] = useState<DataManagerEntityScope | null>(null);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [saveName, setSaveName] = useState(scope === "objects" ? "对象视图" : "轨迹视图");
  const [saveVisibility, setSaveVisibility] = useState<"private" | "project">("private");
  const [pendingDeleteViewKey, setPendingDeleteViewKey] = useState<string | null>(null);
  const [analyticsActive, setAnalyticsActive] = useState(false);
  const [viewsRailOpen, setViewsRailOpen] = useState(true);
  const hydrationRef = useRef<string | null>(null);
  const lastWrittenUrlRef = useRef<string | null>(null);
  const pendingViewKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  const skipUrlSyncRef = useRef(false);
  const previousUrlRef = useRef(searchParams.toString());
  const identityRef = useRef(`${projectId}:${user?.id ?? "anonymous"}:${scope}`);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const nextIdentity = `${projectId}:${user?.id ?? "anonymous"}:${scope}`;
    if (identityRef.current === nextIdentity) return;
    identityRef.current = nextIdentity;
    setSelected(null);
    setSearchParams(
      (current) =>
        updateDataManagerUrl(current, {
          ...parseDataManagerUrl(current),
          lens: scope,
          selected: null,
        }),
      { replace: true },
    );
  }, [projectId, scope, setSearchParams, user?.id]);

  const views = useMemo(() => viewsQ.data?.items ?? [], [viewsQ.data?.items]);
  const selectedView = useMemo(
    () =>
      views.find(
        (view) => (view.id ? `saved:${view.id}` : `builtin:${view.key}`) === selectedKey,
      ) ?? null,
    [selectedKey, views],
  );
  const fields = useMemo(
    () => (schemaQ.data?.filter_fields ?? []).filter((field) => field.key !== "task.keyword"),
    [schemaQ.data?.filter_fields],
  );
  const columnOptions = schemaQ.data?.columns ?? [];
  const defaultColumns = useMemo(
    () => schemaQ.data?.default_columns ?? [],
    [schemaQ.data?.default_columns],
  );

  useEffect(() => {
    if (lastWrittenUrlRef.current === searchParams.toString()) return;
    if (pendingViewKeyRef.current === selectedKey) return;
    const requestedKey =
      currentUrl.lens === scope && currentUrl.view ? currentUrl.view : "builtin:all";
    if (requestedKey !== selectedKey) {
      hydrationRef.current = null;
      setSelectedKey(requestedKey);
    }
  }, [currentUrl.lens, currentUrl.view, scope, searchParams, selectedKey]);

  useEffect(() => {
    const urlString = searchParams.toString();
    if (previousUrlRef.current === urlString) return;
    previousUrlRef.current = urlString;
    if (lastWrittenUrlRef.current === urlString) return;
    const nextSelected = currentUrl.lens === scope ? currentUrl.selected : null;
    if (nextSelected !== selected) setSelected(nextSelected);
  }, [currentUrl.lens, currentUrl.selected, scope, searchParams, selected]);

  useEffect(() => {
    if (!views.length) return;
    if (!selectedView) {
      const first = views[0];
      const firstKey = first.id ? `saved:${first.id}` : `builtin:${first.key}`;
      hydrationRef.current = null;
      setSelectedKey(firstKey);
      setSearchParams(
        updateDataManagerUrl(searchParams, {
          lens: scope,
          view: firstKey,
          query: currentUrl.query,
          filter: currentUrl.filter,
          sort: currentUrl.sort,
          columns: currentUrl.columns,
          selected: currentUrl.selected,
        }),
        { replace: true },
      );
    }
  }, [currentUrl, searchParams, scope, selectedView, setSearchParams, views]);

  useEffect(() => {
    if (!selectedView || !schemaQ.data) return;
    const url = currentUrl;
    const useUrl =
      url.lens === scope &&
      (!url.view || url.view === selectedKey) &&
      hasFilterUrlOverrides(searchParams);
    if (lastWrittenUrlRef.current === searchParams.toString()) {
      lastWrittenUrlRef.current = null;
      if (pendingViewKeyRef.current !== selectedKey) return;
      pendingViewKeyRef.current = null;
    }
    const hydrationKey = `${scope}:${selectedKey}:${selectedView.updated_at ?? "builtin"}:${useUrl ? searchParams.toString() : "view"}`;
    if (hydrationRef.current === hydrationKey) return;
    const source = (useUrl && url.filter ? url.filter : selectedView.filter_json) as
      | DataManagerFilterExpression
      | Record<string, unknown>;
    const structureIssue = validateFilterStructure(source);
    const restored = structureIssue ? source : collapseEmptyGroups(source);
    const split = structureIssue ? { query: "", filter: restored } : splitKeyword(restored);
    const nextFilter = split.filter;
    const nextKeyword = useUrl && searchParams.has("q") ? url.query : split.query;
    const allowedColumns = new Set(schemaQ.data.columns.map((column) => column.key));
    const restoredColumns = (
      useUrl && url.columns?.length
        ? url.columns
        : selectedView.columns_json.length
          ? selectedView.columns_json
          : defaultColumns
    ).filter((column) => allowedColumns.has(column));
    const nextColumns = restoredColumns.length ? restoredColumns : defaultColumns;
    const nextSort = resolveDataManagerSort(
      useUrl ? url.sort : null,
      selectedView.sort_json,
      schemaQ.data.sort_fields.map((field) => field.value),
      schemaQ.data.sort_fields[0]?.value ?? "track.track_id",
    );
    setFilter(nextFilter);
    setAppliedFilter(nextFilter);
    setKeyword(nextKeyword);
    setKeywordFlushKey((value) => value + 1);
    setColumns(nextColumns);
    setSort(nextSort);
    setBaseline(
      structureIssue
        ? ""
        : signature(combineKeyword(nextKeyword, nextFilter), nextSort, nextColumns),
    );
    hydrationRef.current = hydrationKey;
    skipUrlSyncRef.current = true;
  }, [currentUrl, defaultColumns, schemaQ.data, scope, searchParams, selectedKey, selectedView]);

  const expressionValid = useMemo(() => isExpressionValid(filter, fields), [fields, filter]);
  const filterStructureIssue = useMemo(() => validateFilterStructure(filter), [filter]);
  const filterReady = expressionValid && !hasInvalidDraft;
  useEffect(() => {
    if (expressionValid) setAppliedFilter(filter);
  }, [expressionValid, filter]);
  const queryFilter = useMemo(
    () => (filterReady ? filter : filterStructureIssue ? {} : appliedFilter),
    [appliedFilter, filter, filterReady, filterStructureIssue],
  );
  const filterJson = useMemo(
    () => combineKeyword(debouncedKeyword, queryFilter),
    [debouncedKeyword, queryFilter],
  );
  const currentSignature = useMemo(
    () => signature(filterJson, sort, columns),
    [columns, filterJson, sort],
  );
  const isDirty = Boolean(baseline && (!filterReady || baseline !== currentSignature));
  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);
  const selectionFilterSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hydrationRef.current) return;
    if (selectionFilterSignatureRef.current === null) {
      selectionFilterSignatureRef.current = currentSignature;
      return;
    }
    if (baseline && currentSignature === baseline) {
      selectionFilterSignatureRef.current = currentSignature;
      return;
    }
    if (selectionFilterSignatureRef.current !== currentSignature) {
      selectionFilterSignatureRef.current = currentSignature;
      setSelected(null);
    }
  }, [baseline, currentSignature]);
  const paginationScope = JSON.stringify([projectId, scope, selectedKey, currentSignature]);
  const queryPayload = useMemo(
    () => ({
      filter_json: filterJson as Record<string, unknown>,
      sort_json: sort,
      columns_json: columns,
      limit: 50,
    }),
    [columns, filterJson, sort],
  );
  const queryReady = Boolean(
    selectedView &&
    schemaQ.data &&
    hydrationRef.current &&
    expressionValid &&
    sort.length &&
    sort.every((item) => schemaQ.data?.sort_fields.some((field) => field.value === item.field)) &&
    columns.length,
  );
  const objectsQ = useDataManagerObjects(
    projectId,
    queryPayload,
    queryReady && scope === "objects",
  );
  const tracksQ = useDataManagerTracks(projectId, queryPayload, queryReady && scope === "tracks");
  const activeQ = scope === "objects" ? objectsQ : tracksQ;
  const rows = useMemo<EntityRow[]>(
    () =>
      scope === "objects"
        ? (objectsQ.data?.pages.flatMap((page) => page.items) ?? [])
        : (tracksQ.data?.pages.flatMap((page) => page.items) ?? []),
    [scope, objectsQ.data?.pages, tracksQ.data?.pages],
  );
  const trackOrdinals = useMemo(() => {
    const ordinals = new Map<string, number>();
    for (const row of rows) {
      if (row.track_id && !ordinals.has(row.track_id)) {
        ordinals.set(row.track_id, ordinals.size + 1);
      }
    }
    return ordinals;
  }, [rows]);
  const total = activeQ.data?.pages[0]?.total ?? 0;
  const facets = activeQ.data?.pages[0]?.facets;

  const { sentinelRef, handleVisibleRange, triggerNextPage } = useVirtualInfiniteList({
    itemCount: rows.length,
    estimateSize: 52,
    hasNextPage: Boolean(activeQ.hasNextPage),
    isFetchingNextPage: activeQ.isFetchingNextPage,
    isFetchNextPageError: activeQ.isFetchNextPageError,
    fetchNextPage: () => activeQ.fetchNextPage(),
    resetKey: paginationScope,
    scrollElementRef: tableScrollRef,
    enabled: queryReady && !activeQ.isLoading,
  });

  useEffect(() => {
    tableScrollRef.current?.scrollTo({ top: 0 });
  }, [filterJson, sort, columns]);

  useEffect(() => {
    if (!hydrationRef.current || skipUrlSyncRef.current || !filterReady) {
      skipUrlSyncRef.current = false;
      return;
    }
    const next = updateDataManagerUrl(searchParams, {
      lens: scope,
      view: selectedKey,
      query: keyword,
      filter: queryFilter as Record<string, unknown>,
      sort,
      columns,
      selected,
    });
    if (next.toString() !== searchParams.toString()) {
      lastWrittenUrlRef.current = next.toString();
      setSearchParams(next, { replace: true });
    }
  }, [
    columns,
    keyword,
    queryFilter,
    scope,
    searchParams,
    selected,
    selectedKey,
    setSearchParams,
    sort,
    filterReady,
  ]);

  const canManageProject =
    role === "super_admin" || (role === "project_admin" && user?.id === projectOwnerId);
  const canEditSelected = Boolean(
    selectedView?.id &&
    (selectedView.visibility === "private"
      ? selectedView.owner_id === user?.id || role === "super_admin"
      : canManageProject),
  );

  const switchView = (key: string) => {
    const next = updateDataManagerUrl(searchParams, {
      lens: scope,
      view: key,
      query: "",
      filter: null,
      sort: null,
      columns: null,
      selected: null,
    });
    hydrationRef.current = null;
    skipUrlSyncRef.current = false;
    pendingViewKeyRef.current = key;
    lastWrittenUrlRef.current = next.toString();
    setSelectedKey(key);
    setSearchParams(next);
  };

  const saveCurrent = async () => {
    if (!filterReady) {
      pushToast({ msg: "请先完成筛选条件", kind: "warning" });
      return;
    }
    const ownerAtStart = draftOwner;
    const payload = {
      name: selectedView?.name ?? (scope === "objects" ? "对象视图" : "轨迹视图"),
      visibility: selectedView?.visibility ?? ("private" as const),
      filter_json: filterJson as Record<string, unknown>,
      sort_json: sort,
      columns_json: columns,
    };
    if (canEditSelected && selectedView?.id) {
      try {
        await updateView.mutateAsync({ viewId: selectedView.id, payload });
        if (!mountedRef.current || mutationOwnerRef.current !== ownerAtStart) return;
        setBaseline(currentSignature);
        pushToast({ msg: "视图已保存", kind: "success" });
      } catch {
        if (!mountedRef.current || mutationOwnerRef.current !== ownerAtStart) return;
        pushToast({ msg: "无法保存视图", kind: "error" });
      }
      return;
    }
    setSaveName(`${selectedView?.name ?? (scope === "objects" ? "对象视图" : "轨迹视图")} 副本`);
    setSaveVisibility("private");
    setSaveDialogOpen(true);
  };

  const createSavedView = async () => {
    if (!saveName.trim() || !filterReady) return;
    const ownerAtStart = draftOwner;
    try {
      const created = await createView.mutateAsync({
        name: saveName.trim(),
        visibility: saveVisibility,
        entity_scope: scope,
        filter_json: filterJson as Record<string, unknown>,
        sort_json: sort,
        columns_json: columns,
      });
      if (!mountedRef.current || mutationOwnerRef.current !== ownerAtStart) return;
      await viewsQ.refetch();
      if (!mountedRef.current || mutationOwnerRef.current !== ownerAtStart) return;
      switchView(`saved:${created.id}`);
      setSaveDialogOpen(false);
      pushToast({ msg: "视图已创建", kind: "success" });
    } catch {
      if (!mountedRef.current || mutationOwnerRef.current !== ownerAtStart) return;
      pushToast({ msg: "无法创建视图", sub: "名称可能已存在", kind: "error" });
    }
  };

  const canEditViewItem = (view: (typeof views)[number]) =>
    Boolean(
      view.id &&
      (view.visibility === "private"
        ? view.owner_id === user?.id || role === "super_admin"
        : canManageProject),
    );

  const pendingDeleteView = pendingDeleteViewKey
    ? views.find(
        (view) => (view.id ? `saved:${view.id}` : `builtin:${view.key}`) === pendingDeleteViewKey,
      )
    : undefined;

  const deleteViewByKey = async (key: string) => {
    const target = views.find(
      (view) => (view.id ? `saved:${view.id}` : `builtin:${view.key}`) === key,
    );
    if (!target?.id || !canEditViewItem(target)) return;
    try {
      await deleteView.mutateAsync(target.id);
      if (key === selectedKey) switchView("builtin:all");
      pushToast({ msg: "视图已删除", kind: "success" });
    } catch {
      pushToast({ msg: "无法删除视图", kind: "error" });
    }
  };
  const expressionRuleEntries = isFilterGroup(filter)
    ? (filter.rules
        .map((rule, index) => ({ rule, path: [index] }))
        .filter(({ rule }) => isFilterRule(rule)) as Array<{
        rule: FilterNode & { field: string; op: TaskFilterOp };
        path: number[];
      }>)
    : isFilterRule(filter)
      ? [{ rule: filter, path: [] }]
      : [];
  const topRuleEntries = expressionRuleEntries;
  const toggleFacetRule = (field: string, value: string) => {
    if (!fields.some((item) => item.key === field)) return;
    const existing =
      !isFilterGroup(filter) || filter.op === "and"
        ? expressionRuleEntries.find(
            ({ rule }) => rule.field === field && rule.op === "eq" && String(rule.value) === value,
          )
        : undefined;
    if (existing) {
      setFilter(removeAtPath(filter, existing.path));
      return;
    }
    const nextRule: TaskFilterRule = { field, op: "eq", value };
    setFilter(isEmptyFilter(filter) ? nextRule : { op: "and", rules: [filter, nextRule] });
  };
  const filterChips: DataManagerFilterChip[] = topRuleEntries.map(({ rule, path }) => {
    const field = fields.find((item) => item.key === rule.field);
    return {
      id: `${path.join(".")}:${rule.field}`,
      onRemove: () => setFilter(removeAtPath(filter, path)),
      label: field?.label ?? rule.field,
      value: entityRuleSummary(rule, field),
      editor: (
        <div className="flex flex-col gap-2">
          <FilterCombobox
            label="操作符"
            placeholder="选择操作符"
            options={(field?.operators ?? [rule.op]).map((op) => ({
              value: op,
              label: filterOperatorLabel(op),
            }))}
            value={rule.op}
            clearable={false}
            onValueChange={(next) => {
              if (!next) return;
              setFilter(
                updateRuleAtPath(filter, path, (item) => ({
                  ...item,
                  op: next as TaskFilterOp,
                })),
              );
            }}
            className="w-full"
          />
          {field ? (
            <FilterValueEditor
              field={field}
              operator={rule.op}
              appliedValue={rule.value}
              editorId={`${draftOwner}:chip:${path.join(".") || "root"}`}
              onDraftValidityChange={onDraftValidityChange}
              onCommit={(value) =>
                setFilter(updateRuleAtPath(filter, path, (item) => ({ ...item, value })))
              }
            />
          ) : (
            <div role="alert" className="text-xs text-status-danger">
              此字段不在当前项目和查看粒度支持的筛选字段中，请移除条件后再查询。
            </div>
          )}
          <Button variant="ghost" size="sm" onClick={() => setFilter(removeAtPath(filter, path))}>
            <Icon name="trash" size={12} />
            移除条件
          </Button>
        </div>
      ),
    };
  });
  const viewGroups = [
    { key: "builtin", label: "内置视图", items: views.filter((view) => view.builtin) },
    {
      key: "project",
      label: "项目共享",
      items: views.filter((view) => !view.builtin && view.visibility === "project"),
    },
    {
      key: "private",
      label: "仅自己",
      items: views.filter((view) => !view.builtin && view.visibility !== "project"),
    },
  ]
    .filter((group) => group.items.length)
    .map((group) => ({
      key: group.key,
      label: group.label,
      items: group.items.map((view) => ({
        key: view.id ? `saved:${view.id}` : `builtin:${view.key}`,
        name: view.name,
        count: view.result_count ?? null,
        invalid: view.invalid_fields.length > 0,
        editable: canEditViewItem(view),
      })),
    }));

  if (schemaQ.isError) {
    return (
      <DataManagerErrorState
        title="无法加载 Data Manager 筛选字段"
        description="请检查网络或服务状态后重试。"
        onRetry={() => void schemaQ.refetch()}
        retryLabel="重试"
      />
    );
  }

  const defaultEntityColumns = schemaQ.data?.default_columns?.length
    ? schemaQ.data.default_columns
    : columnOptions.slice(0, 8).map((item) => item.key);
  const hasActiveFilters = !isEmptyFilter(filter) || Boolean(debouncedKeyword || keyword);
  const getEntityId = (row: EntityRow) =>
    scope === "objects"
      ? (row as DataManagerObject).annotation_id
      : (row as DataManagerTrack).track_ref;
  const selectedRowIndex = selected ? rows.findIndex((row) => getEntityId(row) === selected) : -1;
  const entityStepControls =
    selectedRowIndex >= 0 && rows.length > 1
      ? {
          index: selectedRowIndex,
          total: rows.length,
          onPrev: () => {
            if (selectedRowIndex > 0) setSelected(getEntityId(rows[selectedRowIndex - 1]));
          },
          onNext: () => {
            if (selectedRowIndex < rows.length - 1)
              setSelected(getEntityId(rows[selectedRowIndex + 1]));
          },
        }
      : undefined;

  return (
    <div className={listStyles.pane}>
      <DataManagerLensTabs
        activeTab={analyticsActive ? "analytics" : scope}
        availableScopes={availableScopes}
        onTabChange={(nextTab) => {
          if (nextTab === "analytics") {
            setAnalyticsActive(true);
            return;
          }
          if (nextTab === scope) {
            setAnalyticsActive(false);
            return;
          }
          setAnalyticsActive(false);
          if (isDirty) setPendingScope(nextTab);
          else onScopeChange(nextTab);
        }}
        trailing={
          <div
            className="flex flex-wrap items-center gap-2"
            aria-label={`${projectName} ${projectDisplayId} 数据浏览`}
          >
            <span className="font-sans text-xs tabular-nums text-muted-foreground">
              匹配 {total.toLocaleString()} {scope === "objects" ? "个对象" : "条轨迹"} · 可见{" "}
              {(facets?.task_total ?? 0).toLocaleString()} 条任务
            </span>
            <Badge variant={isDirty ? "warning" : canEditSelected ? "default" : "outline"}>
              {isDirty ? "未保存" : canEditSelected ? "可编辑" : "只读"}
            </Badge>
            <DataManagerViewActions
              onRefresh={() => {
                if (!queryReady || !filterReady) return;
                activeQ.refetch();
              }}
              refreshDisabled={!queryReady || !filterReady || activeQ.isFetching}
              onSave={saveCurrent}
              saveDisabled={!filterReady || createView.isPending || updateView.isPending}
            />
          </div>
        }
      >
        <div
          data-dm-scroll-owner="data"
          className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden pt-2"
        >
          {!!urlState.issues.length && (
            <div role="alert" className="shrink-0 text-xs text-status-caution">
              URL 状态无法完整恢复，已使用安全默认值。
            </div>
          )}

          {analyticsActive ? (
            <DataManagerAnalyticsPanel
              scope={scope}
              facets={facets}
              isLoading={activeQ.isLoading}
              onSelect={(field, value) => {
                toggleFacetRule(field, value);
                setAnalyticsActive(false);
              }}
            />
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-[auto_minmax(0,1fr)] gap-3 max-lg:grid-cols-1">
              <DataManagerViewsRail
                open={viewsRailOpen}
                onToggleOpen={() => setViewsRailOpen((open) => !open)}
                groups={viewGroups}
                selectedKey={selectedKey}
                onSelect={(key) => {
                  if (key === selectedKey) return;
                  if (isDirty) setPendingViewKey(key);
                  else switchView(key);
                }}
                onRequestDelete={(key) => setPendingDeleteViewKey(key)}
                deleteDisabled={deleteView.isPending}
              />

              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
                <DataManagerLensToolbar
                  mobileViewLabel="选择实体视图"
                  mobileViewOptions={views.map((view) => ({
                    value: view.id ? `saved:${view.id}` : `builtin:${view.key}`,
                    label: view.name,
                  }))}
                  selectedViewKey={selectedKey}
                  onSelectView={(key) => {
                    if (key === selectedKey) return;
                    if (isDirty) setPendingViewKey(key);
                    else switchView(key);
                  }}
                  searchLabel="搜索任务、文件或 Scene"
                  searchPlaceholder="搜索任务、文件或 Scene"
                  searchValue={keyword}
                  onSearchChange={setKeyword}
                  filterTrigger={
                    <DataManagerFilterTrigger
                      fields={fields}
                      count={filterChips.length}
                      onAdd={(field) => {
                        const nextRule = {
                          field: field.key,
                          op: field.operators[0] ?? "eq",
                        };
                        setFilter(
                          isEmptyFilter(filter)
                            ? nextRule
                            : { op: "and", rules: [filter, nextRule] },
                        );
                      }}
                    />
                  }
                  sortLabel="实体排序字段"
                  sortOptions={schemaQ.data?.sort_fields ?? []}
                  sortField={sort[0]?.field ?? ""}
                  onSortFieldChange={(field) => {
                    setSort([{ field, direction: sort[0]?.direction ?? "asc" }]);
                  }}
                  sortDirection={sort[0]?.direction === "desc" ? "desc" : "asc"}
                  onToggleSortDirection={() => {
                    const current = sort[0];
                    if (current)
                      setSort([
                        { ...current, direction: current.direction === "asc" ? "desc" : "asc" },
                      ]);
                  }}
                  columns={columnOptions.map((col) => ({
                    key: col.key,
                    label: col.label,
                    locked: columns.length === 1 && columns.includes(col.key),
                  }))}
                  visibleColumns={columns}
                  onToggleColumn={(key) => {
                    setColumns((prev) =>
                      prev.includes(key)
                        ? prev.length > 1
                          ? prev.filter((item) => item !== key)
                          : prev
                        : [...prev, key],
                    );
                  }}
                  onResetColumns={() => setColumns(defaultEntityColumns)}
                >
                  <DataManagerFilterBar
                    fields={fields}
                    chips={filterChips}
                    hasConditions={!isEmptyFilter(filter)}
                    showAddTrigger={false}
                    onAdd={(field) => {
                      const nextRule = {
                        field: field.key,
                        op: field.operators[0] ?? "eq",
                      };
                      setFilter(
                        isEmptyFilter(filter) ? nextRule : { op: "and", rules: [filter, nextRule] },
                      );
                    }}
                    onClear={() => setFilter({})}
                  />
                  {isFilterGroup(filter) &&
                    (!expressionValid || filter.op === "or" || hasNestedGroups(filter)) && (
                      <DataManagerExpressionEditor
                        expression={filter}
                        fields={fields}
                        onChange={setFilter}
                        editorId={`${draftOwner}:group`}
                        onValidityChange={onDraftValidityChange}
                      />
                    )}
                  {!filterReady && (
                    <div role="alert" className="text-xs text-status-danger">
                      筛选条件尚未完成，或字段在当前项目和查看粒度下不可用；完成或移除条件后才会查询。
                    </div>
                  )}
                </DataManagerLensToolbar>

                <VirtualTableViewport
                  items={rows}
                  getItemKey={(row) => row.entity_key}
                  columnCount={Math.max(1, columns.length)}
                  estimateSize={52}
                  tableAriaLabel={scope === "objects" ? "对象数据表" : "轨迹数据表"}
                  scrollElementRef={tableScrollRef}
                  sentinelRef={sentinelRef}
                  onVisibleRangeChange={handleVisibleRange}
                  className="min-h-[280px] flex-1 w-full min-w-0 max-w-full rounded-md border border-border bg-card"
                  tableClassName={cn(
                    listStyles.table,
                    "min-w-[960px] [&_td]:overflow-hidden [&_td]:text-ellipsis [&_td]:whitespace-nowrap [&_th]:whitespace-nowrap",
                  )}
                  header={
                    <tr>
                      {columns.map((column) => {
                        const schemaColumn = columnOptions.find((item) => item.key === column);
                        const activeSort = schemaColumn?.sort_field === sort[0]?.field;
                        return (
                          <th
                            key={column}
                            aria-sort={
                              activeSort
                                ? sort[0]?.direction === "desc"
                                  ? "descending"
                                  : "ascending"
                                : "none"
                            }
                            className={cn(NUMERIC_ENTITY_COLUMNS.has(column) && "text-end")}
                          >
                            {schemaColumn?.sortable ? (
                              <button
                                type="button"
                                className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"
                                onClick={() => {
                                  if (!schemaColumn.sort_field) return;
                                  setSort([
                                    {
                                      field: schemaColumn.sort_field,
                                      direction:
                                        activeSort && sort[0]?.direction === "asc" ? "desc" : "asc",
                                    },
                                  ]);
                                }}
                              >
                                {schemaColumn.label}
                                {activeSort && (
                                  <span aria-hidden="true">
                                    {sort[0]?.direction === "desc" ? "↓" : "↑"}
                                  </span>
                                )}
                              </button>
                            ) : (
                              (schemaColumn?.label ?? column)
                            )}
                          </th>
                        );
                      })}
                    </tr>
                  }
                  renderRow={(row, index) => {
                    const rowId = getEntityId(row);
                    const entitySelected = selected === rowId;
                    const selectRow = () => setSelected(rowId);
                    return (
                      <tr
                        key={row.entity_key}
                        aria-selected={entitySelected}
                        data-selected={entitySelected || undefined}
                        className="cursor-pointer"
                        onClick={selectRow}
                      >
                        {columns.map((column) => {
                          const content =
                            scope === "objects"
                              ? objectCell(
                                  row as DataManagerObject,
                                  column,
                                  index + 1,
                                  trackOrdinals,
                                  selectRow,
                                )
                              : trackCell(row as DataManagerTrack, column, index + 1, selectRow);
                          return (
                            <td
                              key={`${row.entity_key}:${column}`}
                              className={cn(
                                NUMERIC_ENTITY_COLUMNS.has(column) && listStyles.numericCell,
                              )}
                              title={typeof content === "string" ? content : undefined}
                            >
                              {content}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  }}
                  empty={
                    activeQ.isLoading ? (
                      <>
                        {Array.from({ length: 6 }, (_, rowIndex) => (
                          <tr key={`loading-${rowIndex}`}>
                            {columns.map((column) => (
                              <td key={`loading-${rowIndex}-${column}`}>
                                <Skeleton className="h-4 w-full" />
                              </td>
                            ))}
                          </tr>
                        ))}
                      </>
                    ) : activeQ.isError ? (
                      <tr>
                        <td colSpan={Math.max(1, columns.length)} className="p-4">
                          <DataManagerErrorState
                            title="无法加载当前视图"
                            description="读取数据失败，请重试。"
                            onRetry={() => void activeQ.refetch()}
                            retryLabel="重试"
                          />
                        </td>
                      </tr>
                    ) : (
                      <tr>
                        <td
                          colSpan={Math.max(1, columns.length)}
                          className="py-(--sc-pad-empty-y) text-center text-muted-foreground"
                        >
                          {hasActiveFilters ? (
                            <div className="flex flex-col items-center justify-center py-4 text-center">
                              <div className="mb-2 flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                                <Icon name="slidersHorizontal" size={18} />
                              </div>
                              <div className="font-semibold text-foreground">
                                未找到匹配{scope === "objects" ? "对象" : "轨迹"}
                              </div>
                              <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                                当前筛选条件未匹配到任何数据，可重置筛选或调整查询关键词。
                              </p>
                              <Button
                                variant="default"
                                size="sm"
                                className="mt-3 inline-flex items-center gap-1.5"
                                onClick={() => {
                                  setFilter({});
                                  setKeyword("");
                                }}
                              >
                                <Icon name="rotate-ccw" size={12} />
                                重置所有筛选
                              </Button>
                            </div>
                          ) : (
                            "当前条件没有匹配结果"
                          )}
                        </td>
                      </tr>
                    )
                  }
                  footer={
                    <VirtualListFooter
                      loadedCount={rows.length}
                      total={total}
                      hasNextPage={Boolean(activeQ.hasNextPage)}
                      isFetchingNextPage={activeQ.isFetchingNextPage}
                      isFetchNextPageError={activeQ.isFetchNextPageError}
                      onRetryNextPage={() => void activeQ.fetchNextPage()}
                      onLoadMore={triggerNextPage}
                    />
                  }
                />
              </div>
            </div>
          )}
        </div>
      </DataManagerLensTabs>

      <EntityDetailSheet
        projectId={projectId}
        scope={scope}
        selected={selected}
        stepControls={entityStepControls}
        onOpenChange={(open) => !open && setSelected(null)}
      />

      <DataManagerSaveViewDialog
        open={saveDialogOpen}
        onOpenChange={setSaveDialogOpen}
        title={`保存${scope === "objects" ? "对象" : "轨迹"}视图`}
        description="保存当前筛选、排序和列设置。"
        name={saveName}
        onNameChange={setSaveName}
        visibility={saveVisibility}
        onVisibilityChange={setSaveVisibility}
        canManageProject={canManageProject}
        filterReady={filterReady}
        isPending={createView.isPending}
        onSave={createSavedView}
      />

      <DataManagerDiscardViewDialog
        open={Boolean(pendingViewKey || pendingScope)}
        onOpenChange={(open) => {
          if (!open) {
            setPendingViewKey(null);
            setPendingScope(null);
          }
        }}
        onConfirm={() => {
          if (pendingViewKey) switchView(pendingViewKey);
          if (pendingScope) onScopeChange(pendingScope);
          setPendingViewKey(null);
          setPendingScope(null);
        }}
      />

      <DataManagerDeleteViewDialog
        open={Boolean(pendingDeleteViewKey)}
        viewName={pendingDeleteView?.name}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteViewKey(null);
        }}
        onConfirm={async () => {
          if (pendingDeleteViewKey) await deleteViewByKey(pendingDeleteViewKey);
          setPendingDeleteViewKey(null);
        }}
      />
    </div>
  );
}
