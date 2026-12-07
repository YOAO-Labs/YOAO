import { apiClient } from "./client";
import type {
  ManagedOriginalRetentionApply,
  ManagedOriginalRetentionChange,
  ManagedOriginalRetentionPreview,
  ManagedOriginalRetentionState,
} from "./generated/types.gen";

const path = (id: string) => `/storage/managed-original-retirements/${id}/retention`;

export const managedOriginalRetentionApi = {
  state: (id: string, limit: number, cursor?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    return apiClient.get<ManagedOriginalRetentionState>(`${path(id)}?${query}`, {
      signal,
    });
  },
  preview: (id: string, payload: ManagedOriginalRetentionChange) =>
    apiClient.post<ManagedOriginalRetentionPreview>(`${path(id)}-preview`, payload),
  apply: (id: string, payload: ManagedOriginalRetentionApply) =>
    apiClient.post<ManagedOriginalRetentionState>(path(id), payload),
};
