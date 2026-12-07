import { apiClient } from "./client";
import type {
  TrainingHubCatalog,
  TrainingProjectPage,
  TrainingQueuePage,
} from "./generated/types.gen";

export type {
  TrainingHubCatalog,
  TrainingProjectSummary,
  TrainingQueuePage,
} from "./generated/types.gen";
export type QueueState = "active" | "finished" | "failed" | "all";

export const trainingHubApi = {
  catalog: () => apiClient.get<TrainingHubCatalog>("/training/catalog"),
  projects: (search = "", cursor?: string | null, limit = 20, options?: RequestInit) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (search) query.set("search", search);
    if (cursor) query.set("cursor", cursor);
    return apiClient.get<TrainingProjectPage>(`/training/projects?${query}`, options);
  },
  runs: (
    state: QueueState,
    cursor?: string | null,
    framework = "",
    limit = 20,
    options?: RequestInit,
  ) => {
    const query = new URLSearchParams({ state, limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (framework) query.set("framework", framework);
    return apiClient.get<TrainingQueuePage>(`/training/runs?${query}`, options);
  },
};
