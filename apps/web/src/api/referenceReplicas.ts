import { apiClient } from "./client";
import type {
  ReferenceReplicaCandidateList,
  ReferenceReplicaList,
  ReferenceReplicaOut,
} from "./generated/types.gen";

export type { ReferenceReplicaCandidate, ReferenceReplicaOut } from "./generated/types.gen";

type CursorParams = { limit: number; cursor?: string; include_total?: boolean };
const base = (itemId: string) => `/dataset-items/${encodeURIComponent(itemId)}`;
const cursorQuery = ({ limit, cursor, include_total }: CursorParams) => {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set("cursor", cursor);
  if (include_total !== undefined) query.set("include_total", String(include_total));
  return query;
};

export const referenceReplicasApi = {
  list: (itemId: string, page: CursorParams, signal?: AbortSignal) =>
    apiClient.silentGet<ReferenceReplicaList>(
      `${base(itemId)}/reference-replicas?${cursorQuery(page)}`,
      { signal },
    ),
  candidates: (itemId: string, page: CursorParams, signal?: AbortSignal) =>
    apiClient.silentGet<ReferenceReplicaCandidateList>(
      `${base(itemId)}/reference-replica-candidates?${cursorQuery(page)}`,
      { signal },
    ),
  add: (itemId: string, replicaItemId: string, priority: number, signal?: AbortSignal) =>
    apiClient.silentPost<ReferenceReplicaOut>(
      `${base(itemId)}/reference-replicas`,
      {
        replica_item_id: replicaItemId,
        priority,
      },
      { signal },
    ),
  update: (itemId: string, replicaId: string, priority: number, signal?: AbortSignal) =>
    apiClient.patch<ReferenceReplicaOut>(
      `${base(itemId)}/reference-replicas/${encodeURIComponent(replicaId)}`,
      { priority },
      { signal },
    ),
  remove: (itemId: string, replicaId: string, signal?: AbortSignal) =>
    apiClient.silentDelete<void>(
      `${base(itemId)}/reference-replicas/${encodeURIComponent(replicaId)}`,
      { signal },
    ),
};
