import { ApiError, apiClient } from "./client";
import type {
  AgentCreate,
  AgentLimits,
  AgentList,
  AgentLocationCreate,
  AgentOut,
  AgentPairingOut,
  SiteCreate,
  SiteList,
  SiteOut,
  StorageLocationList,
  StorageLocationOut,
} from "./generated/types.gen";

export type { AgentLimits };

export const siteAgentsApi = {
  sites: (cursor?: string, signal?: AbortSignal, limit = 200, includeTotal?: boolean) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (includeTotal !== undefined) query.set("include_total", String(includeTotal));
    return apiClient.get<SiteList>(`/site-agents/sites?${query}`, { signal });
  },
  createSite: (payload: SiteCreate) => apiClient.post<SiteOut>("/site-agents/sites", payload),
  agents: (
    cursor: string | undefined,
    limit: number,
    siteId: string,
    signal?: AbortSignal,
    includeTotal?: boolean,
  ) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (siteId) query.set("site_id", siteId);
    if (includeTotal !== undefined) query.set("include_total", String(includeTotal));
    return apiClient.get<AgentList>(`/site-agents/agents?${query}`, { signal });
  },
  agent: async (id: string, signal?: AbortSignal) => {
    const result = await apiClient.get<AgentList>(
      `/site-agents/agents?${new URLSearchParams({ agent_id: id, limit: "1" })}`,
      { signal },
    );
    const agent = result.items.find((item) => item.id === id);
    if (!agent) throw new ApiError(404, "Agent 不存在或无权查看");
    return agent;
  },
  createAgent: (siteId: string, payload: AgentCreate) =>
    apiClient.post<AgentPairingOut>(`/site-agents/sites/${siteId}/agents`, payload),
  drain: (id: string, revision: number, draining: boolean) =>
    apiClient.post<AgentOut>(`/site-agents/agents/${id}/drain`, {
      expected_revision: revision,
      draining,
    }),
  rotate: (id: string, revision: number) =>
    apiClient.post<AgentPairingOut>(`/site-agents/agents/${id}/rotate`, {
      expected_revision: revision,
    }),
  revoke: (id: string, revision: number) =>
    apiClient.post<AgentOut>(`/site-agents/agents/${id}/revoke`, {
      expected_revision: revision,
    }),
  locations: (
    agentId: string,
    cursor: string | undefined,
    limit: number,
    signal?: AbortSignal,
    includeTotal?: boolean,
  ) => {
    const query = new URLSearchParams({ agent_id: agentId, limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    if (includeTotal !== undefined) query.set("include_total", String(includeTotal));
    return apiClient.get<StorageLocationList>(`/storage-locations?${query}`, { signal });
  },
  registerLocation: (payload: AgentLocationCreate) =>
    apiClient.post<StorageLocationOut>("/storage-locations/agent", payload),
};
