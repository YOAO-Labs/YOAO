import { apiClient } from "./client";

export interface PreannotateQueueItem {
  batch_id: string;
  batch_name: string;
  batch_status: string;
  project_id: string;
  project_name: string;
  project_display_id?: string | null;
  total_tasks: number;
  prediction_count: number;
  failed_count: number;
  last_run_at?: string | null;
  can_retry: boolean;
}

export interface PreannotateQueueResponse {
  items: PreannotateQueueItem[];
  next_cursor: string | null;
  has_more: boolean;
  total: number | null;
}

export type BulkClearMode = "predictions_only" | "reset_to_draft";

export interface BulkClearRequest {
  batch_ids: string[];
  mode: BulkClearMode;
  reason: string;
}

export interface BulkClearItem {
  batch_id: string;
  reason: string;
}

export interface BulkClearResponse {
  succeeded: string[];
  skipped: BulkClearItem[];
  failed: BulkClearItem[];
}

export interface PreannotateProjectSummary {
  project_id: string;
  project_name: string;
  project_display_id?: string | null;
  type_key: string;
  data_type: string;
  ml_backend_id?: string | null;
  ml_backend_name?: string | null;
  ml_backend_state?: string | null;
  ml_backend_max_concurrency?: number | null;
  ready_batches: number;
  active_batches: number;
  last_job_at?: string | null;
  recent_failures: number;
}

export interface PreannotateProjectSummaryResponse {
  items: PreannotateProjectSummary[];
}

export const adminPreannotateApi = {
  queue: (
    limit = 50,
    options: {
      projectId?: string;
      cursor?: string | null;
      includeTotal?: boolean;
      signal?: AbortSignal;
    } = {},
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (options.projectId) query.set("project_id", options.projectId);
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.includeTotal !== undefined) {
      query.set("include_total", String(options.includeTotal));
    }
    return apiClient.get<PreannotateQueueResponse>(`/admin/preannotate-queue?${query}`, {
      signal: options.signal,
    });
  },

  bulkClear: (payload: BulkClearRequest) =>
    apiClient.post<BulkClearResponse>(`/admin/preannotate-queue/bulk-clear`, payload),

  summary: () => apiClient.get<PreannotateProjectSummaryResponse>(`/admin/preannotate-summary`),
};
