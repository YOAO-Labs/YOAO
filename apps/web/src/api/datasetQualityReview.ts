import { apiClient } from "./client";
import type {
  QualityReviewPreview,
  QualityReviewBatchOut,
  QualityReviewBatchList,
  QualityReviewMemberList,
} from "./generated/types.gen";

export type ReviewBatch = QualityReviewBatchOut;
export type ReviewPreview = QualityReviewPreview;
const base = (dataset: string, run: string) =>
  `/datasets/${encodeURIComponent(dataset)}/quality-runs/${encodeURIComponent(run)}/review-batches`;
export const datasetQualityReviewApi = {
  preview: (dataset: string, run: string, body: ReviewPreview) =>
    apiClient.post<ReviewBatch>(`${base(dataset, run)}/preview`, body),
  list: (
    dataset: string,
    run: string,
    options: { limit: number; cursor?: string; include_total?: boolean },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit) });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.include_total !== undefined) {
      query.set("include_total", String(options.include_total));
    }
    return apiClient.get<QualityReviewBatchList>(`${base(dataset, run)}?${query}`, { signal });
  },
  get: (dataset: string, run: string, batch: string, signal?: AbortSignal) =>
    apiClient.get<ReviewBatch>(`${base(dataset, run)}/${encodeURIComponent(batch)}`, { signal }),
  members: (
    dataset: string,
    run: string,
    batch: string,
    options: { limit: number; cursor?: string; include_total?: boolean },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit) });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.include_total !== undefined) {
      query.set("include_total", String(options.include_total));
    }
    return apiClient.get<QualityReviewMemberList>(
      `${base(dataset, run)}/${encodeURIComponent(batch)}/members?${query}`,
      { signal },
    );
  },
  execute: (dataset: string, run: string, batch: ReviewBatch) =>
    apiClient.post<ReviewBatch>(`${base(dataset, run)}/${encodeURIComponent(batch.id)}/execute`, {
      scope_digest: batch.scope_digest,
      range_policy: "snapshot",
    }),
  resume: (dataset: string, run: string, batch: string) =>
    apiClient.post<ReviewBatch>(`${base(dataset, run)}/${encodeURIComponent(batch)}/resume`, {}),
};
