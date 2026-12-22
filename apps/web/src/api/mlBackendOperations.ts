import { apiClient } from "./client";

export type MLBackendOperationProvider = "gsam2" | "sam3" | "yolo" | "onnxtools" | "rapidocr";

export interface MLBackendOperationJob {
  id: string;
  provider: MLBackendOperationProvider;
  status: "queued" | "running" | "succeeded" | "failed" | "interrupted";
  phase:
    | "queued"
    | "validating"
    | "building"
    | "pulling"
    | "stopping"
    | "recreating"
    | "checking"
    | "complete";
  created_at: string;
  updated_at: string;
  events: { at: string; message: string; kind: "info" | "success" | "error" }[];
  error: string | null;
  deployment: string;
}

export interface MLBackendOperationsStatus {
  available: boolean;
  reason: string | null;
  deployment: string | null;
  runner_id: string | null;
  services: {
    provider: MLBackendOperationProvider;
    can_maintain: boolean;
    reason: string | null;
  }[];
  jobs: MLBackendOperationJob[];
}

export interface MLBackendMaintenanceTarget {
  provider: MLBackendOperationProvider;
  expected_deployment: string;
  expected_runner_id: string;
}

const operationsBase = "/admin/ml-backend-operations";

export const mlBackendOperationsApi = {
  status: (options?: RequestInit) =>
    apiClient.silentGet<MLBackendOperationsStatus>(operationsBase + "/status", options),
  maintain: (target: MLBackendMaintenanceTarget) =>
    apiClient.silentPost<MLBackendOperationJob>(operationsBase + "/jobs", target),
  job: (id: string, options?: RequestInit) =>
    apiClient.silentGet<MLBackendOperationJob>(
      `${operationsBase}/jobs/${encodeURIComponent(id)}`,
      options,
    ),
};
