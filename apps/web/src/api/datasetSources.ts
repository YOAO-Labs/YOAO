import { apiClient } from "./client";
import type {
  DatasetSourceList,
  DatasetSourceCapabilitiesOut,
  DatasetSourceCreate,
  DatasetSourceUpdate,
  SourceExternalProtectionUpdate,
  SourceLifecycleImpact,
  SourceLifecycleChange,
  DatasetScanList,
  DatasetScanEntryList,
  StorageLocationList,
  StorageLocationOut,
  StorageSourceSummary,
  StorageDirectoryPage,
  StorageProbeOut,
  StorageScanNodesOut,
  DatasetSourceOut,
  DatasetScanOut,
  RegisteredReferenceOut,
  DatasetRegistrationOut,
  DatasetRegistrationEntryList,
  DatasetSourceChangeList,
  SourceRevisionAccept,
  SourceRevisionResult,
  SourceMoveCandidateList,
  DatasetRegistrationConfirm,
  SourceSyncScheduleOut,
  SourceSyncScheduleUpdate,
  SourceSyncScheduleContinue,
  SourceRulesPreview,
  SourceRulesApply,
  SourceRulesImpact,
} from "./generated/types.gen";

export const datasetSourcesApi = {
  capabilities: (signal?: AbortSignal) =>
    apiClient.get<DatasetSourceCapabilitiesOut>("/dataset-sources/capabilities", { signal }),
  location: (id: string, signal?: AbortSignal) =>
    apiClient.get<StorageLocationOut>(`/storage-locations/${id}`, { signal }),
  previewRules: (
    id: string,
    payload: SourceRulesPreview,
    options: { cursor?: string; limit?: number; include_total?: boolean } = {},
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit ?? 20) });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.include_total !== undefined) {
      query.set("include_total", String(options.include_total));
    }
    return apiClient.post<SourceRulesImpact>(
      `/dataset-sources/${id}/rules/preview?${query}`,
      payload,
    );
  },
  applyRules: (id: string, payload: SourceRulesApply) =>
    apiClient.post<DatasetSourceOut>(`/dataset-sources/${id}/rules`, payload),
  syncSchedule: (id: string, signal?: AbortSignal) =>
    apiClient.get<SourceSyncScheduleOut | null>(`/dataset-sources/${id}/sync-schedule`, { signal }),
  configureSync: (id: string, payload: SourceSyncScheduleUpdate) =>
    apiClient.put<SourceSyncScheduleOut>(`/dataset-sources/${id}/sync-schedule`, payload),
  continueSync: (id: string, payload: SourceSyncScheduleContinue) =>
    apiClient.post<SourceSyncScheduleOut>(`/dataset-sources/${id}/sync-schedule/continue`, payload),
  locations: (signal?: AbortSignal) =>
    apiClient.get<StorageLocationList>("/storage-locations?limit=200", { signal }),
  locationPage: (cursor?: string, signal?: AbortSignal, limit = 20, includeTotal?: boolean) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (includeTotal !== undefined) query.set("include_total", String(includeTotal));
    return apiClient.get<StorageLocationList>(`/storage-locations?${query}`, {
      signal,
    });
  },
  sourceSummary: (
    id: string,
    options: {
      cursor?: string;
      jobsCursor?: string;
      limit?: number;
      jobsLimit?: number;
      includeTotal?: boolean;
    } = {},
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({
      limit: String(options.limit ?? 20),
      jobs_limit: String(options.jobsLimit ?? 20),
    });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.jobsCursor) query.set("jobs_cursor", options.jobsCursor);
    if (options.includeTotal !== undefined) {
      query.set("include_total", String(options.includeTotal));
    }
    return apiClient.get<StorageSourceSummary>(`/storage-locations/${id}/source-summary?${query}`, {
      signal,
    });
  },
  source: (id: string, signal?: AbortSignal) =>
    apiClient.get<DatasetSourceOut>(`/dataset-sources/${id}`, { signal }),
  scan: (id: string, signal?: AbortSignal) =>
    apiClient.get<DatasetScanOut>(`/dataset-scans/${id}`, { signal }),
  browse: (id: string, path: string, cursor?: string, signal?: AbortSignal) =>
    apiClient.get<StorageDirectoryPage>(
      `/storage-locations/${id}/directories?${new URLSearchParams({ path, limit: "50", ...(cursor ? { cursor } : {}) })}`,
      { signal },
    ),
  probe: (id: string, node_id: string, sample_file?: string) =>
    apiClient.post<StorageProbeOut>(`/storage-locations/${id}/probe`, {
      node_id,
      ...(sample_file ? { sample_file } : {}),
    }),
  scanNodes: (id: string, signal?: AbortSignal) =>
    apiClient.get<StorageScanNodesOut>(`/storage-locations/${id}/scan-nodes`, { signal }),
  sources: (
    datasetId: string,
    signal?: AbortSignal,
    options: { cursor?: string; limit?: number; include_total?: boolean } = {},
  ) => {
    const query = new URLSearchParams({
      dataset_id: datasetId,
      limit: String(options.limit ?? 200),
    });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.include_total !== undefined) {
      query.set("include_total", String(options.include_total));
    }
    return apiClient.get<DatasetSourceList>(`/dataset-sources?${query}`, { signal });
  },
  create: (payload: DatasetSourceCreate, idempotencyKey?: string) =>
    apiClient.post<DatasetSourceOut>(
      "/dataset-sources",
      payload,
      idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : undefined,
    ),
  update: (id: string, payload: DatasetSourceUpdate) =>
    apiClient.patch<DatasetSourceOut>(`/dataset-sources/${id}`, payload),
  updateProtection: (id: string, payload: SourceExternalProtectionUpdate) =>
    apiClient.put<DatasetSourceOut>(`/dataset-sources/${id}/external-protection`, payload),
  impact: (id: string) =>
    apiClient.get<SourceLifecycleImpact>(`/dataset-sources/${id}/lifecycle-impact`),
  lifecycle: (id: string, payload: SourceLifecycleChange) =>
    apiClient.post<DatasetSourceOut>(`/dataset-sources/${id}/lifecycle`, payload),
  activeRegistration: (sourceId: string, signal?: AbortSignal) =>
    apiClient.get<DatasetRegistrationOut | null>(
      `/dataset-sources/${sourceId}/active-registration`,
      { signal },
    ),
  registration: (scanId: string, signal?: AbortSignal) =>
    apiClient.get<DatasetRegistrationOut | null>(`/dataset-scans/${scanId}/registration`, {
      signal,
    }),
  preflight: (scanId: string) =>
    apiClient.post<DatasetRegistrationOut>(`/dataset-scans/${scanId}/registration`),
  confirmRegistration: (
    id: string,
    scopeOrPayload: DatasetRegistrationConfirm["scope"] | DatasetRegistrationConfirm = "all_safe",
  ) =>
    apiClient.post<DatasetRegistrationOut>(
      `/dataset-registrations/${id}/confirm`,
      typeof scopeOrPayload === "string" ? { scope: scopeOrPayload } : scopeOrPayload,
    ),
  moveCandidates: (
    id: string,
    digest: string,
    cursor?: string,
    signal?: AbortSignal,
    limit = 20,
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    return apiClient.get<SourceMoveCandidateList>(
      `/dataset-registrations/${id}/changes/${digest}/move-candidates?${query}`,
      { signal },
    );
  },
  relocate: (id: string, digest: string, payload: SourceRevisionAccept) =>
    apiClient.post<SourceRevisionResult>(
      `/dataset-registrations/${id}/changes/${digest}/relocate`,
      payload,
    ),
  revalidate: (id: string, digest: string, payload: SourceRevisionAccept) =>
    apiClient.post<SourceRevisionResult>(
      `/dataset-registrations/${id}/changes/${digest}/revalidate`,
      payload,
    ),
  acceptRevision: (id: string, digest: string, payload: SourceRevisionAccept) =>
    apiClient.post<SourceRevisionResult>(
      `/dataset-registrations/${id}/changes/${digest}/accept-revision`,
      payload,
    ),
  changes: (id: string, kind: string, cursor?: string, signal?: AbortSignal, limit = 20) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (kind) query.set("kind", kind);
    return apiClient.get<DatasetSourceChangeList>(`/dataset-registrations/${id}/changes?${query}`, {
      signal,
    });
  },
  resumeRegistration: (id: string) =>
    apiClient.post<DatasetRegistrationOut>(`/dataset-registrations/${id}/resume`),
  retryRegistrationEntry: (id: string, path: string) =>
    apiClient.post<DatasetRegistrationOut>(`/dataset-registrations/${id}/entries/${path}/retry`),
  registrationEntries: (
    id: string,
    cursor: string | undefined,
    errorsOnly: boolean,
    signal?: AbortSignal,
    limit = 20,
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (errorsOnly) query.set("state", "error");
    return apiClient.get<DatasetRegistrationEntryList>(
      `/dataset-registrations/${id}/entries?${query}`,
      { signal },
    );
  },
  scans: (
    sourceId: string,
    signal?: AbortSignal,
    options: {
      cursor?: string;
      complete?: boolean;
      active_only?: boolean;
      limit?: number;
      include_total?: boolean;
    } = {},
  ) => {
    const query = new URLSearchParams({ limit: String(options.limit ?? 20) });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.complete !== undefined) query.set("complete", String(options.complete));
    if (options.active_only !== undefined) query.set("active_only", String(options.active_only));
    if (options.include_total !== undefined) {
      query.set("include_total", String(options.include_total));
    }
    return apiClient.get<DatasetScanList>(`/dataset-sources/${sourceId}/scans?${query}`, {
      signal,
    });
  },
  start: (sourceId: string) => apiClient.post<DatasetScanOut>(`/dataset-sources/${sourceId}/scans`),
  resume: (runId: string) => apiClient.post<DatasetScanOut>(`/dataset-scans/${runId}/resume`),
  entries: (runId: string, cursor?: string, signal?: AbortSignal, limit = 20) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    return apiClient.get<DatasetScanEntryList>(`/dataset-scans/${runId}/entries?${query}`, {
      signal,
    });
  },
  register: (runId: string, path: string) =>
    apiClient.post<RegisteredReferenceOut>(`/dataset-scans/${runId}/entries/${path}/register`),
};
