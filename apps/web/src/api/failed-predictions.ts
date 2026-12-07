import { apiClient } from "./client";

export interface FailedPredictionItem {
  id: string;
  task_id: string | null;
  task_display_id: string | null;
  project_id: string;
  project_name: string | null;
  ml_backend_id: string | null;
  backend_name: string | null;
  model_version: string | null;
  error_type: string;
  message: string;
  retry_count: number;
  last_retry_at: string | null;
  dismissed_at: string | null;
  created_at: string;
}

export interface FailedPredictionList {
  items: FailedPredictionItem[];
  next_cursor: string | null;
  has_more: boolean;
  total: number | null;
}

export interface FailedPredictionListParams {
  limit?: number;
  cursor?: string | null;
  include_total?: boolean;
  include_dismissed?: boolean;
}

export interface RetryResponse {
  status: string;
  failed_id: string;
}

export interface DismissResponse {
  status: string;
  failed_id: string;
  dismissed_at: string | null;
}

export const failedPredictionsApi = {
  list: (params: FailedPredictionListParams = {}, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (params.limit != null) q.set("limit", String(params.limit));
    if (params.cursor) q.set("cursor", params.cursor);
    if (params.include_total !== undefined) q.set("include_total", String(params.include_total));
    if (params.include_dismissed) q.set("include_dismissed", "true");
    const qs = q.toString();
    const path = qs ? `/admin/failed-predictions?${qs}` : "/admin/failed-predictions";
    return signal
      ? apiClient.get<FailedPredictionList>(path, { signal })
      : apiClient.get<FailedPredictionList>(path);
  },

  retry: (failedId: string) =>
    apiClient.post<RetryResponse>(`/admin/failed-predictions/${failedId}/retry`),

  dismiss: (failedId: string) =>
    apiClient.post<DismissResponse>(`/admin/failed-predictions/${failedId}/dismiss`),

  restore: (failedId: string) =>
    apiClient.post<DismissResponse>(`/admin/failed-predictions/${failedId}/restore`),
};
