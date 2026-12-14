import { apiClient } from "./client";

export type SystemSettingSource = "deployment" | "override";

export type SystemSettingValue = string | number | boolean | null;

export type SystemSettingKey =
  | "allow_open_registration"
  | "invitation_ttl_days"
  | "max_invitations_per_day"
  | "offline_threshold_minutes"
  | "access_token_expire_minutes"
  | "require_email_verification"
  | "login_captcha_threshold"
  | "login_failed_window_seconds"
  | "turnstile_enabled"
  | "frontend_base_url"
  | "smtp_host"
  | "smtp_port"
  | "smtp_user"
  | "smtp_password"
  | "smtp_from"
  | "notification_channel_verify_rate_limit_per_minute"
  | "dataset_import_max_files"
  | "dataset_import_max_total_bytes"
  | "task_create_sync_threshold"
  | "image_pyramid_auto_generate"
  | "image_pyramid_retry_cooldown_seconds"
  | "image_pyramid_url_expiry_seconds"
  | "image_pyramid_asset_url_batch_max"
  | "image_pyramid_gc_grace_hours"
  | "video_chunk_warmup_lookahead"
  | "video_frame_cache_ttl_days"
  | "video_chunk_cache_ttl_days"
  | "video_segment_lock_ttl_seconds"
  | "tracker_soft_time_limit_seconds"
  | "frame_preannotate_max_frames"
  | "frame_preannotate_chunk_size"
  | "frame_preannotate_max_boxes_per_frame"
  | "frame_preannotate_segment_soft_time_limit_seconds"
  | "ml_health_timeout"
  | "training_heartbeat_timeout_seconds"
  | "audit_retention_months"
  | "task_events_async";

export interface SystemSettingMetadata {
  source: SystemSettingSource;
  deployment_default: SystemSettingValue;
  updated_at: string | null;
  updated_by: string | null;
  value_type: string;
  unit: string | null;
  effect: string;
  min_value: number | null;
  max_value: number | null;
  in_range: boolean;
}

export interface SmtpStatusResponse {
  host: string | null;
  port: number | null;
  user: string | null;
  from_address: string | null;
  password_set: boolean;
  configured: boolean;
}

export type RuntimeBaselineGroup =
  | "core"
  | "security"
  | "gpu_routing"
  | "inference_training"
  | "video"
  | "imaging_masks"
  | "audit_workers";

export interface RuntimeBaselineItem {
  group: RuntimeBaselineGroup;
  key: string;
  env_var: string;
  label: string;
  value: SystemSettingValue;
  unit?: string | null;
  description: string;
}

export interface SystemSettingsResponse {
  version?: string;
  metadata?: Partial<Record<SystemSettingKey, SystemSettingMetadata>>;
  runtime_baseline?: RuntimeBaselineItem[];
  environment: string;
  invitation_ttl_days: number;
  max_invitations_per_day?: number;
  offline_threshold_minutes?: number;
  access_token_expire_minutes?: number;
  require_email_verification?: boolean;
  login_captcha_threshold?: number;
  login_failed_window_seconds?: number;
  turnstile_enabled?: boolean;
  frontend_base_url: string;
  notification_channel_verify_rate_limit_per_minute?: number;
  dataset_import_max_files?: number;
  dataset_import_max_total_bytes?: number;
  task_create_sync_threshold?: number;
  image_pyramid_auto_generate?: boolean;
  image_pyramid_retry_cooldown_seconds?: number;
  image_pyramid_url_expiry_seconds?: number;
  image_pyramid_asset_url_batch_max?: number;
  image_pyramid_gc_grace_hours?: number;
  video_chunk_warmup_lookahead?: number;
  video_frame_cache_ttl_days?: number;
  video_chunk_cache_ttl_days?: number;
  video_segment_lock_ttl_seconds?: number;
  tracker_soft_time_limit_seconds?: number;
  frame_preannotate_max_frames?: number;
  frame_preannotate_chunk_size?: number;
  frame_preannotate_max_boxes_per_frame?: number;
  frame_preannotate_segment_soft_time_limit_seconds?: number;
  ml_health_timeout?: number;
  training_heartbeat_timeout_seconds?: number;
  audit_retention_months?: number;
  task_events_async?: boolean;
  smtp: SmtpStatusResponse;
  allow_open_registration: boolean;
}

export interface SystemSettingsPatch {
  expected_version?: string;
  allow_open_registration?: boolean;
  invitation_ttl_days?: number;
  max_invitations_per_day?: number;
  offline_threshold_minutes?: number;
  access_token_expire_minutes?: number;
  require_email_verification?: boolean;
  login_captcha_threshold?: number;
  login_failed_window_seconds?: number;
  turnstile_enabled?: boolean;
  frontend_base_url?: string;
  notification_channel_verify_rate_limit_per_minute?: number;
  dataset_import_max_files?: number;
  dataset_import_max_total_bytes?: number;
  task_create_sync_threshold?: number;
  image_pyramid_auto_generate?: boolean;
  image_pyramid_retry_cooldown_seconds?: number;
  image_pyramid_url_expiry_seconds?: number;
  image_pyramid_asset_url_batch_max?: number;
  image_pyramid_gc_grace_hours?: number;
  video_chunk_warmup_lookahead?: number;
  video_frame_cache_ttl_days?: number;
  video_chunk_cache_ttl_days?: number;
  video_segment_lock_ttl_seconds?: number;
  tracker_soft_time_limit_seconds?: number;
  frame_preannotate_max_frames?: number;
  frame_preannotate_chunk_size?: number;
  frame_preannotate_max_boxes_per_frame?: number;
  frame_preannotate_segment_soft_time_limit_seconds?: number;
  ml_health_timeout?: number;
  training_heartbeat_timeout_seconds?: number;
  audit_retention_months?: number;
  task_events_async?: boolean;
  smtp_host?: string;
  smtp_port?: number | null;
  smtp_user?: string;
  smtp_password?: string;
  smtp_from?: string;
}

export interface SystemSettingsReset {
  keys: SystemSettingKey[];
  expected_version?: string;
}

export interface SmtpTestResponse {
  ok: boolean;
  to?: string;
  from?: string;
  host?: string;
  port?: number;
}

export const settingsApi = {
  getSystem: () => apiClient.get<SystemSettingsResponse>("/settings/system"),
  updateSystem: (patch: SystemSettingsPatch) =>
    apiClient.patch<SystemSettingsResponse>("/settings/system", patch),
  resetSystem: (payload: SystemSettingsReset) =>
    apiClient.post<SystemSettingsResponse>("/settings/system/reset", payload),
  testSmtp: () => apiClient.post<SmtpTestResponse>("/settings/system/test-smtp", {}),
};
