import { apiClient } from "./client";
import type { ManagedOriginalReclamationPreview } from "./generated/types.gen";

export const storageReclamationApi = {
  preview: (limit: number, cursor?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    return apiClient.get<ManagedOriginalReclamationPreview>(
      `/storage/managed-original-reclamation?${query}`,
      { signal },
    );
  },
};
