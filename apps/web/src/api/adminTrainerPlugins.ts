import { apiClient } from "./client";
import type {
  QualifyTrainerPluginRequest,
  RegisterTrainerPluginRequest,
  TrainerPluginRecord,
  TransitionTrainerPluginRequest,
} from "./generated/types.gen";

export type {
  QualifyTrainerPluginRequest,
  RegisterTrainerPluginRequest,
  TrainerPluginRecord,
  TransitionTrainerPluginRequest,
};

export const adminTrainerPluginsApi = {
  list: (includeRetired = true) =>
    apiClient.get<TrainerPluginRecord[]>(
      `/admin/trainer-plugins?include_retired=${includeRetired ? "true" : "false"}`,
    ),
  get: (pluginId: string) =>
    apiClient.get<TrainerPluginRecord>(`/admin/trainer-plugins/${encodeURIComponent(pluginId)}`),
  register: (payload: RegisterTrainerPluginRequest) =>
    apiClient.silentPost<TrainerPluginRecord>("/admin/trainer-plugins", payload),
  qualify: (pluginId: string, payload: QualifyTrainerPluginRequest) =>
    apiClient.silentPost<TrainerPluginRecord>(
      `/admin/trainer-plugins/${encodeURIComponent(pluginId)}/qualify`,
      payload,
    ),
  enable: (pluginId: string, expectedRevision: number) =>
    apiClient.silentPost<TrainerPluginRecord>(
      `/admin/trainer-plugins/${encodeURIComponent(pluginId)}/enable`,
      { expected_revision: expectedRevision } satisfies TransitionTrainerPluginRequest,
    ),
  disable: (pluginId: string, expectedRevision: number) =>
    apiClient.silentPost<TrainerPluginRecord>(
      `/admin/trainer-plugins/${encodeURIComponent(pluginId)}/disable`,
      { expected_revision: expectedRevision } satisfies TransitionTrainerPluginRequest,
    ),
  retire: (pluginId: string, expectedRevision: number) =>
    apiClient.silentPost<TrainerPluginRecord>(
      `/admin/trainer-plugins/${encodeURIComponent(pluginId)}/retire`,
      { expected_revision: expectedRevision } satisfies TransitionTrainerPluginRequest,
    ),
};
