import { apiClient } from "./client";
import type {
  LearningPolicyOut,
  LearningPolicySave,
  LearningTriggerOut,
} from "./generated/types.gen";
export type { LearningPolicyOut, LearningPolicySave };
export type LearningTask = NonNullable<LearningPolicySave["task"]>;
export type LearningTrigger = LearningTriggerOut & { run_id: string | null };
const base = (id: string) => `/projects/${id}/learning-policy`;
const taskQuery = (task: LearningTask, separator = "?") =>
  task === "detect" ? "" : `${separator}task=${task}`;
export const learningPoliciesApi = {
  get: (id: string, task: LearningTask = "detect") =>
    apiClient.get<LearningPolicyOut | null>(`${base(id)}${taskQuery(task)}`),
  save: (id: string, body: LearningPolicySave) => apiClient.put<LearningPolicyOut>(base(id), body),
  disable: (id: string, revision: number, task: LearningTask = "detect") =>
    apiClient.post<LearningPolicyOut>(
      `${base(id)}/disable?expected_revision=${revision}${taskQuery(task, "&")}`,
    ),
  check: (id: string, task: LearningTask = "detect") =>
    apiClient.post<LearningPolicyOut>(`${base(id)}/check${taskQuery(task)}`),
  triggers: (
    id: string,
    cursor?: string | null,
    task: LearningTask = "detect",
    limit = 20,
    options?: RequestInit,
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (task !== "detect") query.set("task", task);
    return apiClient.get<{
      total?: number | null;
      next_cursor?: string | null;
      has_more?: boolean;
      items: LearningTrigger[];
    }>(`${base(id)}/triggers?${query}`, options);
  },
  remove: (id: string, task: LearningTask = "detect") =>
    apiClient.delete<void>(`${base(id)}${taskQuery(task)}`),
};
