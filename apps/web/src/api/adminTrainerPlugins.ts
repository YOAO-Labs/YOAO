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

export interface StartTrainerTrialRequest {
  execution_mode: "container" | "local_process";
  image?: string | null;
  package_path?: string | null;
  plugin_id?: string | null;
  catalog_id?: string | null;
  target_resource_id?: string | null;
  auto_enable?: boolean | null;
}

export interface RetryTrainerPluginTrialRequest {
  target_resource_id?: string | null;
  auto_enable?: boolean | null;
}

export interface TrainerTrialArtifactHashOut {
  path: string;
  sha256: string;
  size_bytes: number;
}

export interface TrainerTrialEvidenceOut {
  protocol_version?: string;
  validate_config_ok: boolean;
  real_train_ok: boolean;
  exit_code: number;
  events_count: number;
  events_sha256: string;
  result_sha256: string;
  weights: TrainerTrialArtifactHashOut[];
  checkpoints?: TrainerTrialArtifactHashOut[];
  loaded_members?: string[];
  members_digest?: string | null;
  trial_published: false;
  network_mode?: string;
  input_readonly?: boolean;
}

export interface TrainerTrialJobOut {
  id: string;
  plugin_id: string | null;
  execution_mode: "container" | "local_process";
  artifact: string | null;
  package_path: string | null;
  source_tier: "official" | "third_party";
  security_profile: "default" | "strict";
  auto_enable: boolean;
  target_resource_id: string | null;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  phase: string;
  cancel_requested: boolean;
  resource_id: string | null;
  executor_id: string | null;
  exit_code: number | null;
  logs: string[];
  trial_evidence: TrainerTrialEvidenceOut | null;
  qualification_report_sha256: string | null;
  result_plugin: TrainerPluginRecord | null;
  error_code: string | null;
  error_message: string | null;
  trial_published: false;
  heartbeat_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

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
  startTrial: (payload: StartTrainerTrialRequest) =>
    apiClient.silentPost<TrainerTrialJobOut>("/admin/trainer-plugins/trials", payload),
  retryPluginTrial: (pluginId: string, payload: RetryTrainerPluginTrialRequest = {}) =>
    apiClient.silentPost<TrainerTrialJobOut>(
      `/admin/trainer-plugins/${encodeURIComponent(pluginId)}/trials`,
      payload,
    ),
  getTrial: (trialId: string) =>
    apiClient.get<TrainerTrialJobOut>(
      `/admin/trainer-plugins/trials/${encodeURIComponent(trialId)}`,
    ),
  listTrials: (pluginId?: string) =>
    apiClient.get<TrainerTrialJobOut[]>(
      pluginId
        ? `/admin/trainer-plugins/trials?plugin_id=${encodeURIComponent(pluginId)}`
        : "/admin/trainer-plugins/trials",
    ),
  cancelTrial: (trialId: string) =>
    apiClient.silentPost<TrainerTrialJobOut>(
      `/admin/trainer-plugins/trials/${encodeURIComponent(trialId)}/cancel`,
      {},
    ),
};
