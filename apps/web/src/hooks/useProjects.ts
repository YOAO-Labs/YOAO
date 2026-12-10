import { projectOptions } from "./workbenchOpeningQueries";
import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  projectsApi,
  type ProjectCreatePayload,
  type ProjectUpdatePayload,
  type ProjectListParams,
  type ProjectPageParams,
  type ProjectRole,
  type ProjectMemberRolePreviewPayload,
  type ProjectMemberRoleChangePayload,
} from "../api/projects";
import { useAuthStore } from "@/stores/authStore";

export function useProjects(params?: ProjectListParams) {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const tokenEpoch = useAuthStore((state) => state.token);
  return useQuery({
    queryKey: ["projects", params, userId, tokenEpoch],
    queryFn: ({ signal }) => projectsApi.list(params, { signal }),
    enabled: Boolean(userId),
  });
}

export function useProjectPage(params: ProjectPageParams = {}, options?: { enabled?: boolean }) {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const tokenEpoch = useAuthStore((state) => state.token);
  return useQuery({
    queryKey: ["projects", "page", params, userId, tokenEpoch],
    queryFn: ({ signal }) => projectsApi.page(params, { signal }),
    staleTime: 0,
    enabled: Boolean(userId) && (options?.enabled ?? true),
  });
}

export function useProjectsInfinite(
  params?: Omit<ProjectPageParams, "cursor">,
  options?: { enabled?: boolean },
) {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const tokenEpoch = useAuthStore((state) => state.token);
  const limit = params?.limit ?? 20;
  return useInfiniteQuery({
    queryKey: ["projects", "infinite", params, userId, tokenEpoch],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      projectsApi.page(
        {
          ...params,
          limit,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        { signal },
      ),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    staleTime: 0,
    enabled: Boolean(userId) && (options?.enabled ?? true),
  });
}

export function useProjectStats() {
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const tokenEpoch = useAuthStore((state) => state.token);
  return useQuery({
    queryKey: ["project-stats", userId, tokenEpoch],
    queryFn: projectsApi.stats,
    enabled: Boolean(userId),
  });
}

export function useProject(id: string) {
  return useQuery(projectOptions(id));
}

export function useProjectReadiness(id: string | undefined, options?: { paused?: boolean }) {
  const paused = Boolean(options?.paused);
  return useQuery({
    queryKey: ["project-readiness", id],
    refetchInterval: (query) =>
      paused ? false : query.state.data?.task_creation_active_jobs ? 5_000 : 30_000,
    queryFn: () => projectsApi.getReadiness(id!),
    enabled: Boolean(id),
  });
}

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: ProjectCreatePayload) => projectsApi.create(payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project-stats"] });
    },
  });
}

export function useUpdateProject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: ProjectUpdatePayload) => projectsApi.update(id, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project", id] });
      qc.invalidateQueries({ queryKey: ["project-stats"] });
    },
  });
}

export function useDeleteProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => projectsApi.remove(id),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project", id] });
      qc.invalidateQueries({ queryKey: ["project-stats"] });
    },
  });
}

export function useTransferProject(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (new_owner_id: string) => projectsApi.transfer(id, new_owner_id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project", id] });
    },
  });
}

export function useRenameClass(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { old_name: string; new_name: string; tool_unit_id?: string }) =>
      projectsApi.renameClass(id, vars.old_name, vars.new_name, vars.tool_unit_id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["project", id] });
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["annotations"] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
}

export function useProjectMembers(id: string) {
  return useQuery({
    queryKey: ["project-members", id],
    queryFn: () => projectsApi.listMembers(id),
    enabled: !!id,
  });
}

export function useProjectMentionCandidates(id: string) {
  return useQuery({
    queryKey: ["project", id, "mention-candidates"],
    queryFn: () => projectsApi.mentionCandidates(id),
    enabled: !!id,
  });
}

export function useAddProjectMember(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: { user_id: string; role: ProjectRole }) =>
      projectsApi.addMember(id, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["project-members", id] });
      qc.invalidateQueries({ queryKey: ["project", id] });
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project-access", id] });
    },
  });
}

export function usePreviewProjectMemberRole(id: string) {
  return useMutation({
    mutationFn: (vars: { memberId: string; payload: ProjectMemberRolePreviewPayload }) =>
      projectsApi.previewMemberRole(id, vars.memberId, vars.payload),
  });
}

export function useChangeProjectMemberRole(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { memberId: string; payload: ProjectMemberRoleChangePayload }) =>
      projectsApi.changeMemberRole(id, vars.memberId, vars.payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["project-members", id] });
      qc.invalidateQueries({ queryKey: ["project", id] });
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["project-access", id] });
      qc.invalidateQueries({ queryKey: ["tasks"] });
      qc.invalidateQueries({ queryKey: ["batches"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

export function useRemoveProjectMember(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (memberId: string) => projectsApi.removeMember(id, memberId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["project-members", id] });
      qc.invalidateQueries({ queryKey: ["project", id] });
      qc.invalidateQueries({ queryKey: ["projects"] });
    },
  });
}
