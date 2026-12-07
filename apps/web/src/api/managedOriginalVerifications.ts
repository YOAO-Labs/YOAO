import { apiClient } from "./client";
import type {
  ManagedOriginalVerificationHistory,
  ManagedOriginalVerificationStart,
} from "./generated/types.gen";

const path = (id: string) => `/storage/managed-original-retirements/${id}/verifications`;

export const managedOriginalVerificationsApi = {
  history: (
    id: string,
    limit: number,
    cursor?: string,
    signal?: AbortSignal,
    includeTotal?: boolean,
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (includeTotal !== undefined) query.set("include_total", String(includeTotal));
    return apiClient.get<ManagedOriginalVerificationHistory>(`${path(id)}?${query}`, {
      signal,
    });
  },
  start: (id: string) => apiClient.post<ManagedOriginalVerificationStart>(path(id)),
};
