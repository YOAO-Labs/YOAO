import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/authStore";
import { apiClient } from "./client";
import type { CatalogEntry, ModelCatalogResponse } from "./generated/types.gen";

export type {
  CatalogEntry,
  CatalogOperation,
  CatalogClassMetadata,
  ModelCatalogResponse,
} from "./generated/types.gen";

export type CatalogFilters = {
  project_id?: string;
  task?: string;
  source?: string;
  status?: string;
  q?: string;
  limit?: number;
  cursor?: string | null;
  include_total?: boolean;
};

export const modelCatalogApi = {
  list: (filters: CatalogFilters = {}, projectId?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") query.set(key, String(value));
    });
    return apiClient.get<ModelCatalogResponse>(
      `${projectId ? `/projects/${projectId}` : ""}/model-catalog?${query}`,
      { signal },
    );
  },
};

export function useModelCatalog(filters: CatalogFilters = {}, projectId?: string, enabled = true) {
  const owner = useAuthStore((state) => state.user?.id);
  return useQuery({
    queryKey: ["model-catalog", owner, projectId ?? "global", filters],
    queryFn: ({ signal }) => modelCatalogApi.list(filters, projectId, signal),
    enabled,
    staleTime: 15_000,
  });
}

export function useInfiniteModelCatalog(
  filters: Omit<CatalogFilters, "cursor">,
  projectId?: string,
  enabled = true,
) {
  const owner = useAuthStore((state) => state.user?.id);
  return useInfiniteQuery({
    queryKey: ["model-catalog-infinite", owner, projectId ?? "global", filters],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      modelCatalogApi.list(
        { ...filters, cursor: pageParam ?? undefined, limit: filters.limit ?? 50 },
        projectId,
        signal,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: enabled && !!owner,
    staleTime: 15_000,
  });
}

export function isImageDetectionEntry(entry: CatalogEntry): boolean {
  return (
    entry.task === "detect" &&
    !entry.capabilities.is_interactive &&
    !(entry.capabilities.supported_prompts ?? []).includes("text") &&
    (entry.capabilities.supported_geometric_outputs ?? []).includes("bbox")
  );
}

const IMAGE_BATCH_CATALOG_TASKS = new Set(["detect", "segment", "pose", "obb"]);
const IMAGE_BATCH_GEOMETRIC_OUTPUTS = new Set([
  "bbox",
  "polygon",
  "mask",
  "keypoint",
  "rotated_bbox",
]);

export function isImageBatchCatalogEntry(entry: CatalogEntry): boolean {
  return (
    IMAGE_BATCH_CATALOG_TASKS.has(entry.task) &&
    !entry.capabilities.is_interactive &&
    !(entry.capabilities.supported_prompts ?? []).includes("text") &&
    (entry.capabilities.supported_geometric_outputs ?? []).some((out) =>
      IMAGE_BATCH_GEOMETRIC_OUTPUTS.has(out),
    )
  );
}

export function classSourceLabel(entry: Pick<CatalogEntry, "class_metadata">): string {
  const metadata = entry.class_metadata;
  if (metadata.verification_status === "mismatch") return "权重类别与声明不一致";
  if (metadata.class_source === "checkpoint") return "来自权重 · 已核验";
  if (metadata.class_source === "training_config") return "来自训练配置 · 待权重核验";
  if (metadata.class_source === "request_prompt") return "按本次提示确定";
  return "预置声明 · 未核验";
}

export function useProjectDetectionCatalog(projectId: string) {
  const owner = useAuthStore((state) => state.user?.id);
  return useQuery({
    queryKey: ["project-model-selection", owner, projectId],
    queryFn: async ({ signal }) => {
      const first = await modelCatalogApi.list({ limit: 200 }, projectId, signal);
      const items = [...first.items];
      let nextCursor = first.has_more ? (first.next_cursor ?? null) : null;
      while (nextCursor) {
        const next = await modelCatalogApi.list(
          { limit: 200, cursor: nextCursor, include_total: false },
          projectId,
          signal,
        );
        if (!next.items.length) break;
        items.push(...next.items);
        nextCursor = next.has_more ? (next.next_cursor ?? null) : null;
      }
      return { ...first, items };
    },
    enabled: !!projectId && !!owner,
    staleTime: 15_000,
  });
}
