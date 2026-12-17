import type { UrlStateCodec, UrlStateIssue } from "@/hooks/useUrlFilterState";
import type {
  DatasetAvailabilityState,
  DatasetItemFilters,
  DatasetLifecycleState,
} from "@/api/datasets";

export const DATASET_DATA_TYPE_VALUES = ["image", "video", "point_cloud", "multimodal"] as const;
export type DatasetDataType = (typeof DATASET_DATA_TYPE_VALUES)[number];
export interface DatasetsUrlState {
  query: string;
  state: DatasetLifecycleState;
  data_type?: DatasetDataType;
  location_id?: string;
}
export const availabilityLabels: Record<DatasetAvailabilityState, string> = {
  verified: "已核验（读取时复核）",
  missing: "文件缺失",
  changed: "内容变化待确认",
  preview_only: "仅预览可用",
  unavailable: "原图不可用",
  unverified: "待核验",
};
export function parseDatasetsUrlWithIssues(search: string | URLSearchParams): {
  state: DatasetsUrlState;
  issues: UrlStateIssue[];
} {
  const params = new URLSearchParams(typeof search === "string" ? search : search.toString());
  const issues: UrlStateIssue[] = [];
  const rawType = params.get("data_type")?.trim() ?? "";
  const type = rawType === "all" || !rawType ? undefined : rawType;
  const valid = DATASET_DATA_TYPE_VALUES.includes(type as DatasetDataType);
  if (type && !valid) issues.push({ key: "data_type", message: "未知的数据集类型" });
  const rawState = params.get("state") ?? "active";
  const stateValid = ["active", "archived", "all"].includes(rawState);
  if (!stateValid) issues.push({ key: "state", message: "未知的数据集状态" });
  return {
    state: {
      state: stateValid ? (rawState as DatasetLifecycleState) : "active",
      query: params.get("q")?.trim() ?? "",
      data_type: valid ? (type as DatasetDataType) : undefined,
      location_id: params.get("location_id")?.trim() || undefined,
    },
    issues,
  };
}
function updateDatasetsUrl(current: URLSearchParams, state: DatasetsUrlState): URLSearchParams {
  const next = new URLSearchParams(current);
  const values = {
    q: state.query.trim(),
    state: state.state === "active" ? undefined : state.state,
    data_type: state.data_type,
    location_id: state.location_id,
    page: undefined,
    page_size: undefined,
  };
  Object.entries(values).forEach(([key, value]) =>
    value ? next.set(key, value) : next.delete(key),
  );
  return next;
}
export const datasetsUrlCodec: UrlStateCodec<DatasetsUrlState> = {
  parse: parseDatasetsUrlWithIssues,
  encode: updateDatasetsUrl,
  clear: (current, defaults) => updateDatasetsUrl(current, defaults),
};
export const parseDatasetsUrl = (search: string | URLSearchParams) =>
  parseDatasetsUrlWithIssues(search).state;

export const DATASET_ITEM_FILTER_KEYS = [
  "search",
  "source_id",
  "scene_id",
  "availability",
  "media_type",
  "extension",
  "dimension_state",
  "min_width",
  "max_width",
  "min_height",
  "max_height",
] as const;
export function datasetItemFilters(params: URLSearchParams): DatasetItemFilters {
  const filters: Record<string, string | number> = {};
  DATASET_ITEM_FILTER_KEYS.forEach((key) => {
    const value = params.get(key === "search" ? "q" : key);
    if (!value) return;
    filters[key] = key.startsWith("min_") || key.startsWith("max_") ? Number(value) : value;
  });
  return filters as DatasetItemFilters;
}
export function datasetFilterPatch(
  filters: DatasetItemFilters,
): Record<string, string | undefined> {
  return Object.fromEntries(
    DATASET_ITEM_FILTER_KEYS.map((key) => [
      key === "search" ? "q" : key,
      filters[key] == null || filters[key] === "" ? undefined : String(filters[key]),
    ]),
  );
}
export function datasetFilterSignature(filters: DatasetItemFilters): string {
  const values = datasetFilterPatch(filters);
  if (values.extension) {
    values.extension = values.extension.toLowerCase().replace(/^\./, "");
    if (values.extension === "jpeg") values.extension = "jpg";
  }
  if (values.q) values.q = values.q.trim();
  return JSON.stringify(values);
}

export const DATASET_SECTION_VALUES = [
  "data",
  "sources",
  "quality",
  "projects",
  "analytics",
  "versions",
] as const;
export type DatasetTab = (typeof DATASET_SECTION_VALUES)[number];

export const DATASET_SECTION_LABELS: Record<DatasetTab, string> = {
  data: "数据样本",
  sources: "来源与同步",
  quality: "质量检测",
  projects: "项目关联",
  analytics: "标签统计",
  versions: "关联训练版本",
};

export function normalizeDatasetSection(raw: string | null | undefined): DatasetTab | null {
  if (!raw) return null;
  return DATASET_SECTION_VALUES.includes(raw as DatasetTab) ? (raw as DatasetTab) : null;
}

export function datasetSectionPath(datasetId: string, section: DatasetTab, search = ""): string {
  const encodedId = encodeURIComponent(datasetId);
  const params = new URLSearchParams(search);
  params.delete("tab");
  const query = params.toString();
  const base = section === "data" ? `/datasets/${encodedId}` : `/datasets/${encodedId}/${section}`;
  return query ? `${base}?${query}` : base;
}

export function resolveDatasetSection(
  routeSection: string | undefined,
  params: URLSearchParams,
): { section: DatasetTab; canonicalRedirect: string | null; datasetQuery: URLSearchParams } {
  const next = new URLSearchParams(params);
  const rawTab = next.get("tab");
  const normalizedRoute = normalizeDatasetSection(routeSection);
  const normalizedTab = normalizeDatasetSection(rawTab);

  if (normalizedRoute) {
    const hadTabParam = next.has("tab");
    next.delete("tab");
    if (normalizedRoute === "data") {
      return {
        section: "data",
        canonicalRedirect: "",
        datasetQuery: next,
      };
    }
    return {
      section: normalizedRoute,
      canonicalRedirect: hadTabParam ? normalizedRoute : null,
      datasetQuery: next,
    };
  }

  if (routeSection) {
    next.delete("tab");
    return {
      section: "data",
      canonicalRedirect: "",
      datasetQuery: next,
    };
  }

  if (normalizedTab) {
    next.delete("tab");
    if (normalizedTab === "projects" && next.has("stats_project")) {
      return { section: "analytics", canonicalRedirect: "analytics", datasetQuery: next };
    }
    return {
      section: normalizedTab,
      canonicalRedirect: normalizedTab === "data" ? "" : normalizedTab,
      datasetQuery: next,
    };
  }

  if (next.has("source") || next.has("scan")) {
    return { section: "sources", canonicalRedirect: "sources", datasetQuery: next };
  }

  if (next.has("stats_project")) {
    return { section: "analytics", canonicalRedirect: "analytics", datasetQuery: next };
  }

  return { section: "data", canonicalRedirect: null, datasetQuery: next };
}

export function parseDatasetDetailUrl(params: URLSearchParams, routeSection?: string) {
  const normalizedRoute = normalizeDatasetSection(routeSection);
  const rawTab = params.get("tab");
  const normalizedTab = normalizeDatasetSection(rawTab);
  const tab: DatasetTab =
    normalizedRoute ??
    normalizedTab ??
    (params.has("source") || params.has("scan") ? "sources" : "data");
  const availability = params.get("availability") as DatasetAvailabilityState | null;
  return {
    tab,
    filters: datasetItemFilters(params),
    savedViewId: params.get("saved_view") || undefined,
    restoreSavedView: !!params.get("saved_view") && params.get("view_query") !== "1",
    query: params.get("q") ?? "",
    sourceId: params.get("source_id") || undefined,
    availability:
      availability && Object.prototype.hasOwnProperty.call(availabilityLabels, availability)
        ? availability
        : undefined,
    view: params.get("view") === "grid" ? ("grid" as const) : ("table" as const),
    itemId: params.get("item") || undefined,
    statsProjectId: params.has("stats_project") ? params.get("stats_project")! : undefined,
  };
}
export function safeDatasetsReturn(value: string | null): string {
  if (!value || /[\\#\r\n]/.test(value) || !/^\/(?:datasets|storage)(?:\?|$)/.test(value))
    return "/datasets";
  return value;
}
export function datasetDetailPath(
  id: string,
  listSearch = "",
  extra?: Record<string, string>,
): string {
  const params = new URLSearchParams(extra);
  params.set("return", safeDatasetsReturn(`/datasets${listSearch}`));
  return `/datasets/${encodeURIComponent(id)}?${params}`;
}
export function legacyDatasetDetailPath(params: URLSearchParams): string | null {
  const id = params.get("dataset");
  if (!id) return null;
  const list = new URLSearchParams(params);
  ["dataset", "source", "scan", "tab"].forEach((key) => list.delete(key));
  const extra: Record<string, string> = {};
  ["source", "scan"].forEach((key) => {
    if (params.get(key)) extra[key] = params.get(key)!;
  });
  if (extra.source || extra.scan) extra.tab = "sources";
  return datasetDetailPath(id, list.size ? `?${list}` : "", extra);
}
