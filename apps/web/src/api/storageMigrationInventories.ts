import { apiClient } from "./client";
import type { AsyncJobStatus } from "./asyncJobs";

export interface StorageMigrationInventoryLimits {
  max_pages: number;
  max_entries: number;
  max_object_bytes: number;
  max_total_bytes: number;
  max_seconds: number;
  read_timeout_seconds: number;
  page_size: number;
}

export interface StorageMigrationInventoryCounts {
  buckets: number;
  objects: number;
  delete_markers: number;
  multipart: number;
  verified_objects: number;
  verified_bytes: number;
  bytes_read: number;
  pages: number;
  issues: number;
  entries: number;
}

export interface StorageMigrationInventoryItem {
  job_id: string;
  window_id?: string | null;
  window_revision?: number | null;
  status: AsyncJobStatus;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  scope: "selected-configured-source";
  source_location_id: string;
  migration_ready: false;
  limits: StorageMigrationInventoryLimits;
  handling: Record<string, "migrate" | "rebuild" | "retain" | "unreviewed">;
  cancel_requested: boolean;
  complete: boolean | null;
  counts: StorageMigrationInventoryCounts | null;
  error_code: string | null;
  report_available: boolean;
  report_sha256: string | null;
  report_size_bytes: number | null;
}

export interface StorageMigrationInventoryHistory {
  items: StorageMigrationInventoryItem[];
  next_cursor: string | null;
  has_more: boolean;
  total: number | null;
}

export interface StorageMigrationInventoryStart {
  item: StorageMigrationInventoryItem;
  reused: boolean;
}

const PATH = "/storage/migration-inventories";

export const storageMigrationInventoriesApi = {
  list: (cursor?: string, limit = 20, signal?: AbortSignal, includeTotal?: boolean) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (includeTotal !== undefined) query.set("include_total", String(includeTotal));
    return apiClient.get<StorageMigrationInventoryHistory>(`${PATH}?${query}`, {
      signal,
    });
  },
  start: (limits: StorageMigrationInventoryLimits, windowId?: string) =>
    apiClient.post<StorageMigrationInventoryStart>(PATH, {
      limits,
      ...(windowId ? { window_id: windowId } : {}),
    }),
  dispatch: (jobId: string) =>
    apiClient.post<StorageMigrationInventoryStart>(`${PATH}/${encodeURIComponent(jobId)}/dispatch`),
  report: (jobId: string, signal?: AbortSignal) =>
    apiClient.silentGetBlob(`${PATH}/${encodeURIComponent(jobId)}/report`, { signal }),
};
