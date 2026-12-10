import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { listStyles } from "@/components/ui/listStyles";
import { FilterCombobox } from "@/components/filters/FilterCombobox";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { SearchInput } from "@/components/ui/SearchInput";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import {
  useInvitationStats,
  useInvitationsInfinite,
  useResendInvitation,
  useRevokeInvitation,
  useSendInvitationEmail,
} from "@/hooks/useInvitations";
import { useProjects } from "@/hooks/useProjects";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { ROLE_LABELS } from "@/constants/roles";
import { usePermissions } from "@/hooks/usePermissions";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import { invitationsApi, type InvitationResponse, type InvitationStatus } from "@/api/invitations";
import type { UserRole } from "@/types";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";
import {
  INVITATION_URL_DEFAULTS,
  INVITATION_URL_KEYS,
  invitationUrlCodec,
} from "@/pages/Users/usersUrlState";
import styles from "./InvitationListPanel.module.css";

const STATUS_LABEL: Record<InvitationStatus, string> = {
  pending: "待接受",
  accepted: "已接受",
  expired: "已过期",
  revoked: "已撤销",
};
const STATUS_COLORS = {
  pending: "warning",
  accepted: "success",
  expired: "outline",
  revoked: "danger",
} as const;

export function InvitationListPanel() {
  const { role } = usePermissions();
  const ownerId = useAuthStore((state) => state.user?.id);
  const urlState = useUrlFilterState({
    codec: invitationUrlCodec,
    defaults: INVITATION_URL_DEFAULTS,
    ownedKeys: INVITATION_URL_KEYS,
  });
  const { state: filters, issues, patch } = urlState;
  const [searchDraft, setSearchDraft] = useState(filters.q);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const syncingSearchDraft = useRef(false);
  const lastUrlQuery = useRef(filters.q);
  const debouncedSearch = useDebouncedValue(searchDraft, 250);
  const [exporting, setExporting] = useState(false);
  const [copiedLink, setCopiedLink] = useState<string | null>(null);
  const scope = role === "super_admin" ? filters.scope : "me";
  const scrollElementRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (lastUrlQuery.current === filters.q) return;
    lastUrlQuery.current = filters.q;
    if (searchDraft !== filters.q) {
      syncingSearchDraft.current = true;
      setSearchDraft(filters.q);
    }
  }, [filters.q, searchDraft]);

  useEffect(() => {
    if (syncingSearchDraft.current) {
      if (debouncedSearch === filters.q) syncingSearchDraft.current = false;
      return;
    }
    const nextSearch = debouncedSearch.trim();
    if (nextSearch !== searchDraft.trim()) return;
    if (nextSearch === filters.q) return;
    patch({ q: nextSearch }, { replace: true });
  }, [debouncedSearch, filters.q, patch, searchDraft]);

  useEffect(() => {
    if (role === "super_admin" || filters.scope === "me") return;
    patch({ scope: "me" }, { replace: true });
  }, [filters.scope, patch, role]);

  const appliedFilters = useMemo(
    () => ({
      status: filters.status,
      scope,
      search: filters.q || undefined,
      project_id: filters.projectId || undefined,
      role: filters.role || undefined,
    }),
    [filters.projectId, filters.q, filters.role, filters.status, scope],
  );
  const query = useInvitationsInfinite({ ...appliedFilters, limit: 50 });
  const statsQuery = useInvitationStats(appliedFilters);
  const { data: projects = [] } = useProjects();
  const invites = useMemo(() => {
    const seen = new Set<string>();
    const out: InvitationResponse[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [query.data]);
  const totalInvites = query.data?.pages[0]?.total ?? null;
  const stats = statsQuery.data;
  const resetKey = useMemo(() => JSON.stringify(appliedFilters), [appliedFilters]);
  const { sentinelRef, handleVisibleRange } = useVirtualInfiniteList({
    itemCount: invites.length,
    estimateSize: 48,
    hasNextPage: Boolean(query.hasNextPage),
    isFetchingNextPage: query.isFetchingNextPage,
    isFetchNextPageError: query.isFetchNextPageError,
    fetchNextPage: () => query.fetchNextPage(),
    resetKey,
    scrollElementRef,
    enabled: !query.isLoading,
  });
  const revoke = useRevokeInvitation();
  const resend = useResendInvitation();
  const sendEmail = useSendInvitationEmail();
  const pushToast = useToastStore((state) => state.push);
  const busy = revoke.isPending || resend.isPending || sendEmail.isPending;

  const actOnInvite = async (
    invitation: InvitationResponse,
    action: "revoke" | "resend" | "email",
  ) => {
    if (!ownerId || !isCurrentAuthOwner(ownerId) || busy) return;
    const token = useAuthStore.getState().token;
    const current = () => isCurrentAuthOwner(ownerId) && useAuthStore.getState().token === token;
    try {
      if (action === "revoke") await revoke.mutateAsync(invitation.id);
      if (action === "email") await sendEmail.mutateAsync(invitation.id);
      if (action === "resend") {
        const result = await resend.mutateAsync(invitation.id);
        if (!current()) return;
        setCopiedLink(result.invite_url);
        try {
          await navigator.clipboard.writeText(result.invite_url);
        } catch {
          /* The visible link remains usable. */
        }
      }
      if (current())
        pushToast({
          msg:
            action === "email"
              ? "邀请邮件已发送"
              : action === "revoke"
                ? "邀请已撤销"
                : "已生成新邀请链接",
          kind: "success",
        });
    } catch (error) {
      if (current())
        pushToast({
          msg: "邀请操作失败",
          sub: error instanceof Error ? error.message : String(error),
          kind: "error",
        });
    }
  };
  const exportRows = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await invitationsApi.exportInvitations(appliedFilters);
    } catch (error) {
      pushToast({
        msg: "导出失败",
        sub: error instanceof Error ? error.message : String(error),
        kind: "error",
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className={`${styles.root} ${listStyles.pane}`}>
      <div className={`${styles.toolbar} flex-wrap items-center justify-between gap-2`}>
        <SegmentedControl
          aria-label="邀请状态"
          value={filters.status}
          onValueChange={(status) => {
            if (status !== null) patch({ status }, { replace: false });
          }}
          className="flex-wrap"
        >
          {(["all", "pending", "accepted", "expired", "revoked"] as const).map((value) => (
            <SegmentedControlItem key={value} value={value}>
              {value === "all" ? "全部" : STATUS_LABEL[value]}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <div className="flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial">
          <SearchInput
            ariaLabel="搜索邀请"
            value={searchDraft}
            onChange={(value) => {
              syncingSearchDraft.current = false;
              setSearchDraft(value);
            }}
            placeholder="搜索邮箱或邀请人"
            width={220}
          />
          <FilterPanel
            open={filtersOpen}
            onOpenChange={setFiltersOpen}
            trigger={
              <FilterTrigger
                count={
                  Number(scope !== "me") +
                  Number(Boolean(filters.projectId)) +
                  Number(Boolean(filters.role))
                }
              />
            }
            title="邀请筛选"
            description="保留邀请状态与搜索。"
            align="end"
            className="w-80"
            footer={
              <div className="flex justify-between gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    patch({ scope: "me", projectId: "", role: "" }, { replace: false })
                  }
                >
                  恢复默认范围
                </Button>
                <Button size="sm" onClick={() => setFiltersOpen(false)}>
                  完成
                </Button>
              </div>
            }
          >
            <div className="grid gap-3">
              {role === "super_admin" && (
                <FilterCombobox
                  label="邀请范围"
                  placeholder="我邀请的"
                  options={[
                    { value: "me", label: "我邀请的" },
                    { value: "all", label: "全部邀请" },
                  ]}
                  value={scope}
                  emptyValue="me"
                  clearable={scope !== "me"}
                  onValueChange={(next) =>
                    patch({ scope: (next ?? "me") as "me" | "all" }, { replace: false })
                  }
                  className="w-full"
                />
              )}
              <FilterCombobox
                label="邀请项目筛选"
                placeholder="全部项目"
                options={projects.map((project) => ({
                  value: project.id,
                  label: project.name,
                }))}
                value={filters.projectId || null}
                emptyValue=""
                onValueChange={(next) => patch({ projectId: next ?? "" }, { replace: false })}
                className="w-full"
              />
              <FilterCombobox
                label="邀请角色筛选"
                placeholder="全部角色"
                options={Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label }))}
                value={filters.role || null}
                emptyValue=""
                onValueChange={(next) => patch({ role: next ?? "" }, { replace: false })}
                className="w-full"
              />
            </div>
          </FilterPanel>
          <Button size="sm" onClick={() => void exportRows()} disabled={exporting}>
            {exporting ? "导出中…" : "导出筛选结果"}
          </Button>
        </div>
      </div>
      {(scope !== "me" || filters.projectId || filters.role) && (
        <div
          className="flex flex-wrap gap-1.5 px-4 pb-2"
          role="group"
          aria-label="已应用的邀请筛选"
        >
          {scope !== "me" && (
            <ActiveFilterChip
              label="范围"
              value="全部邀请"
              onClick={() => setFiltersOpen(true)}
              onRemove={() => patch({ scope: "me" }, { replace: false })}
            />
          )}
          {filters.projectId && (
            <ActiveFilterChip
              label="项目"
              value={
                projects.find((project) => project.id === filters.projectId)?.name ?? "指定项目"
              }
              onClick={() => setFiltersOpen(true)}
              onRemove={() => patch({ projectId: "" }, { replace: false })}
            />
          )}
          {filters.role && (
            <ActiveFilterChip
              label="角色"
              value={ROLE_LABELS[filters.role as UserRole] ?? filters.role}
              onClick={() => setFiltersOpen(true)}
              onRemove={() => patch({ role: "" }, { replace: false })}
            />
          )}
        </div>
      )}
      {!!issues.length && (
        <div role="alert" className="px-4 pb-2 text-xs text-status-caution">
          URL 邀请筛选无法完整恢复，已使用安全默认值。
        </div>
      )}
      {stats && (
        <div className="grid grid-cols-2 gap-2 px-4 pb-3 text-xs text-muted-foreground sm:grid-cols-5">
          <span>筛选结果 {stats.total}</span>
          <span>待接受 {stats.pending}</span>
          <span>已接受 {stats.accepted}</span>
          <span>已过期 {stats.expired}</span>
          <span>已撤销 {stats.revoked}</span>
        </div>
      )}
      {((query.isError && !query.isFetchNextPageError) || statsQuery.isError) && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-status-danger"
        >
          <span>邀请记录或统计加载失败，请重试。</span>
          <Button
            size="sm"
            onClick={() => {
              void query.refetch();
              void statsQuery.refetch();
            }}
          >
            重试
          </Button>
        </div>
      )}
      {copiedLink && (
        <label className="flex flex-col gap-1 px-4 pb-3 text-xs text-muted-foreground">
          新邀请链接（旧链接已失效；可选中复制）
          <input
            readOnly
            value={copiedLink}
            className={styles.select}
            onFocus={(event) => event.target.select()}
          />
        </label>
      )}
      <VirtualTableViewport
        items={query.isLoading ? [] : invites}
        getItemKey={(invitation) => invitation.id}
        columnCount={8}
        estimateSize={48}
        scrollElementRef={scrollElementRef}
        sentinelRef={query.isLoading ? undefined : sentinelRef}
        onVisibleRangeChange={handleVisibleRange}
        className={`${styles.tableScroller} ${listStyles.viewport}`}
        tableClassName={`${styles.table} ${listStyles.table}`}
        header={
          <tr>
            {["邮箱", "角色", "数据组", "项目", "状态", "邀请人", "过期时间", "操作"].map(
              (title) => (
                <th key={title} className={styles.th}>
                  {title}
                </th>
              ),
            )}
          </tr>
        }
        empty={
          query.isLoading ? (
            <tr>
              <td colSpan={8} className={styles.cell}>
                加载邀请中…
              </td>
            </tr>
          ) : !query.isError ? (
            <tr>
              <td colSpan={8} className={styles.cell}>
                没有符合筛选条件的邀请。
              </td>
            </tr>
          ) : undefined
        }
        renderRow={(invitation) => (
          <tr key={invitation.id}>
            <td className={styles.cell}>
              <span className={`font-mono ${styles.email}`} title={invitation.email}>
                {invitation.email}
              </span>
            </td>
            <td className={styles.cell}>
              {ROLE_LABELS[invitation.role as UserRole] ?? invitation.role}
            </td>
            <td className={styles.cell}>
              <span className={styles.truncateText} title={invitation.group_name ?? undefined}>
                {invitation.group_name ?? "—"}
              </span>
            </td>
            <td className={styles.cell}>
              <span className={styles.truncateText} title={invitation.project_name ?? undefined}>
                {invitation.project_name ?? "未指定"}
              </span>
            </td>
            <td className={styles.cell}>
              <Badge variant={STATUS_COLORS[invitation.status]}>
                {STATUS_LABEL[invitation.status]}
              </Badge>
            </td>
            <td className={styles.cell}>
              <span className={styles.truncateText} title={invitation.invited_by_name ?? undefined}>
                {invitation.invited_by_name ?? "—"}
              </span>
            </td>
            <td className={`${styles.cell} ${styles.dateCell}`}>
              {new Date(invitation.expires_at).toLocaleString("zh-CN")}
            </td>
            <td className={`${styles.cell} ${styles.actionsCell}`}>
              {invitation.status !== "accepted" && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void actOnInvite(invitation, "resend")}
                    title="生成新链接（旧链接将失效）"
                  >
                    <Icon name="refresh" size={11} />
                    新链接
                  </Button>
                  {invitation.status === "pending" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void actOnInvite(invitation, "email")}
                      title="发送邀请邮件（保留当前链接）"
                    >
                      <Icon name="mail" size={11} />
                      邮件
                    </Button>
                  )}
                  {invitation.status !== "revoked" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void actOnInvite(invitation, "revoke")}
                      title="撤销邀请"
                    >
                      <Icon name="x" size={11} />
                    </Button>
                  )}
                </>
              )}
            </td>
          </tr>
        )}
        footer={
          !query.isLoading && invites.length > 0 ? (
            <VirtualListFooter
              loadedCount={invites.length}
              total={totalInvites}
              hasNextPage={Boolean(query.hasNextPage)}
              isFetchingNextPage={query.isFetchingNextPage}
              isFetchNextPageError={query.isFetchNextPageError}
              onRetryNextPage={() => void query.fetchNextPage()}
              onLoadMore={() => void query.fetchNextPage()}
            />
          ) : undefined
        }
      />
    </div>
  );
}
