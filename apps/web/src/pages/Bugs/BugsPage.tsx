import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { Page, PageHeader } from "@/components/layout/Page";
import { NAV } from "@/components/shell/navigation";
import { listStyles } from "@/components/ui/listStyles";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { ActiveFilterChip } from "@/components/filters/ActiveFilterChip";
import { Button } from "@/components/ui/Button";
import { SearchInput } from "@/components/ui/SearchInput";
import { lazy, Suspense, useState, useEffect, useMemo, useRef } from "react";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { bugReportsApi, type BugReportDetail, type BugReportResponse } from "@/api/bug-reports";
import { useToastStore } from "@/components/ui/Toast";
import { Icon } from "@/components/ui/Icon";
import { MarkdownBlock } from "@/components/bugreport/MarkdownBlock";
import type { MarkdownEditorProps } from "@/components/markdown/MarkdownEditor";
import { useUrlFilterState } from "@/hooks/useUrlFilterState";
import { useBugReports } from "@/hooks/useBugReports";
import { useBugAttachmentDownload } from "@/hooks/useBugAttachmentDownload";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import { BUGS_URL_DEFAULTS, BUGS_URL_KEYS, bugsUrlCodec } from "./bugsUrlState";
import { BUG_SEVERITY_LABELS } from "@/constants/bugReports";
import styles from "./BugsPage.module.css";

const STATUS_OPTIONS = ["new", "triaged", "in_progress", "fixed", "wont_fix", "duplicate"];
const SEVERITY_OPTIONS = ["low", "medium", "high", "critical"];
const MAX_COMMENT_LENGTH = 10_000;

type CompactMarkdownEditorProps = Pick<
  MarkdownEditorProps,
  | "value"
  | "onChange"
  | "onSubmit"
  | "placeholder"
  | "documentId"
  | "label"
  | "variant"
  | "disabled"
>;

const MarkdownEditor = lazy(() =>
  import("@/components/markdown/MarkdownEditor").then((m) => ({
    default: m.MarkdownEditor,
  })),
);

const codePointLength = (value: string) => Array.from(value).length;

function CompactMarkdownEditor(props: CompactMarkdownEditorProps) {
  return (
    <Suspense fallback={<div className={styles.commentInput}>编辑器加载中…</div>}>
      <MarkdownEditor {...props} />
    </Suspense>
  );
}

const statusLabel: Record<string, string> = {
  new: "新提交",
  triaged: "已确认",
  in_progress: "处理中",
  fixed: "已修复",
  wont_fix: "不修复",
  duplicate: "重复",
};

const severityClass: Record<string, string> = {
  low: styles.severityLow,
  medium: styles.severityMedium,
  high: styles.severityHigh,
  critical: styles.severityCritical,
};

interface AuthOwnerSnapshot {
  userId: string | null;
  token: string | null;
}

function captureAuthOwner(): AuthOwnerSnapshot {
  const current = useAuthStore.getState();
  return { userId: current.user?.id ?? null, token: current.token };
}

function isCurrentOwner(snapshot: AuthOwnerSnapshot): boolean {
  return Boolean(
    snapshot.userId &&
    snapshot.token &&
    snapshot.token === useAuthStore.getState().token &&
    isCurrentAuthOwner(snapshot.userId),
  );
}

export function BugsPage() {
  const urlState = useUrlFilterState({
    codec: bugsUrlCodec,
    defaults: BUGS_URL_DEFAULTS,
    ownedKeys: BUGS_URL_KEYS,
  });
  const { state: filters, issues, patch } = urlState;
  const authOwnerId = useAuthStore((state) => state.user?.id ?? null);
  const authToken = useAuthStore((state) => state.token);
  const listParams = useMemo(
    () => ({
      status: filters.status || undefined,
      severity: filters.severity || undefined,
      limit: 50,
    }),
    [filters.severity, filters.status],
  );
  const listQuery = useBugReports(listParams);
  const items = useMemo(() => {
    const seen = new Set<string>();
    const merged: BugReportResponse[] = [];
    for (const page of listQuery.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }, [listQuery.data?.pages]);
  const total = listQuery.data?.pages[0]?.total ?? items.length;
  const trimmedQuery = filters.q.trim().toLowerCase();
  const visibleItems = useMemo(() => {
    if (!trimmedQuery) return items;
    return items.filter(
      (item) =>
        item.display_id.toLowerCase().includes(trimmedQuery) ||
        item.title.toLowerCase().includes(trimmedQuery) ||
        item.route.toLowerCase().includes(trimmedQuery) ||
        item.description.toLowerCase().includes(trimmedQuery),
    );
  }, [items, trimmedQuery]);
  const loading = listQuery.isLoading;
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const infinite = useVirtualInfiniteList({
    itemCount: visibleItems.length,
    estimateSize: 44,
    hasNextPage: Boolean(listQuery.hasNextPage),
    isFetchingNextPage: listQuery.isFetchingNextPage,
    isFetchNextPageError: listQuery.isFetchNextPageError,
    fetchNextPage: () => listQuery.fetchNextPage(),
    resetKey: `${filters.status}\0${filters.severity}\0${trimmedQuery}`,
    scrollElementRef: listScrollRef,
  });
  const [detailId, setDetailId] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [detail, setDetail] = useState<BugReportDetail | null>(null);
  const downloads = useBugAttachmentDownload(detail?.id ?? null);
  const [commentText, setCommentText] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const detailRequestRef = useRef(0);
  const activeDetailIdRef = useRef<string | null>(null);
  const commentRequestRef = useRef(0);
  const authScopeRef = useRef<AuthOwnerSnapshot>({ userId: authOwnerId, token: authToken });
  const pushToast = useToastStore((s) => s.push);

  useEffect(() => {
    const previous = authScopeRef.current;
    if (previous.userId === authOwnerId && previous.token === authToken) return;
    authScopeRef.current = { userId: authOwnerId, token: authToken };
    detailRequestRef.current += 1;
    commentRequestRef.current += 1;
    activeDetailIdRef.current = null;
    setDetailId(null);
    setDetail(null);
    setCommentText("");
    setPostingComment(false);
  }, [authOwnerId, authToken]);

  useEffect(() => {
    if (listQuery.error) pushToast({ msg: "加载失败", kind: "error" });
  }, [listQuery.error, pushToast]);

  const loadDetail = async (id: string) => {
    const owner = captureAuthOwner();
    if (!isCurrentOwner(owner)) return;
    const requestId = ++detailRequestRef.current;
    commentRequestRef.current += 1;
    if (activeDetailIdRef.current !== id) setCommentText("");
    activeDetailIdRef.current = id;
    setDetailId(id);
    setDetail(null);
    setPostingComment(false);
    try {
      const data = await bugReportsApi.get(id);
      if (
        !isCurrentOwner(owner) ||
        requestId !== detailRequestRef.current ||
        activeDetailIdRef.current !== id
      )
        return;
      setDetail(data);
    } catch {
      if (
        isCurrentOwner(owner) &&
        requestId === detailRequestRef.current &&
        activeDetailIdRef.current === id
      ) {
        pushToast({ msg: "加载详情失败", kind: "error" });
      }
    }
  };

  const updateStatus = async (id: string, status: string) => {
    const owner = captureAuthOwner();
    if (!isCurrentOwner(owner)) return;
    const detailScope = detailRequestRef.current;
    try {
      await bugReportsApi.update(id, { status });
      if (!isCurrentOwner(owner)) return;
      pushToast({ msg: "状态已更新", kind: "success" });
      void listQuery.refetch();
      if (activeDetailIdRef.current === id && detailRequestRef.current === detailScope) {
        void loadDetail(id);
      }
    } catch {
      if (!isCurrentOwner(owner)) return;
      pushToast({ msg: "更新失败", kind: "error" });
    }
  };

  const addComment = async (submittedText = commentText) => {
    const owner = captureAuthOwner();
    if (!isCurrentOwner(owner) || !detailId || !submittedText.trim() || postingComment) return;
    const body = submittedText.trim();
    if (codePointLength(body) > MAX_COMMENT_LENGTH) {
      pushToast({ msg: `评论不能超过 ${MAX_COMMENT_LENGTH} 个字符`, kind: "error" });
      return;
    }
    const reportId = detailId;
    const detailScope = detailRequestRef.current;
    const requestId = ++commentRequestRef.current;
    setPostingComment(true);
    try {
      await bugReportsApi.addComment(reportId, body);
      if (
        !isCurrentOwner(owner) ||
        requestId !== commentRequestRef.current ||
        detailScope !== detailRequestRef.current ||
        activeDetailIdRef.current !== reportId
      ) {
        return;
      }
      setCommentText("");
      void loadDetail(reportId);
    } catch {
      if (
        isCurrentOwner(owner) &&
        requestId === commentRequestRef.current &&
        detailScope === detailRequestRef.current &&
        activeDetailIdRef.current === reportId
      ) {
        pushToast({ msg: "评论失败", kind: "error" });
      }
    } finally {
      if (isCurrentOwner(owner) && requestId === commentRequestRef.current) {
        setPostingComment(false);
      }
    }
  };

  const invalidateDetailScope = () => {
    downloads.invalidate();
    detailRequestRef.current += 1;
    commentRequestRef.current += 1;
    activeDetailIdRef.current = null;
    setPostingComment(false);
  };

  return (
    <Page layout="fill" width="full">
      <PageHeader title={NAV.bugs.label} description="查看、筛选与跟进用户提交的问题反馈。" />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className={styles.totalText}>
          {trimmedQuery ? `已匹配 ${visibleItems.length} 条（共 ${total} 条）` : `共 ${total} 条`}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            type="search"
            placeholder="搜索编号、标题或页面路径…"
            ariaLabel="搜索问题反馈"
            value={filters.q}
            onChange={(value) => patch({ q: value }, { replace: true })}
            width={260}
          />
          <FilterPanel
            open={filterOpen}
            onOpenChange={setFilterOpen}
            trigger={
              <FilterTrigger
                count={Number(Boolean(filters.status)) + Number(Boolean(filters.severity))}
              />
            }
            title="筛选问题反馈"
            className="w-80"
            footer={
              filters.status || filters.severity ? (
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => patch({ status: "", severity: "" }, { replace: false })}
                  >
                    清除筛选
                  </Button>
                </div>
              ) : undefined
            }
          >
            <div className="space-y-3">
              <FilterCombobox
                label="问题状态"
                placeholder="全部状态"
                options={STATUS_OPTIONS.map(
                  (s): FilterComboboxOption => ({
                    value: s,
                    label: statusLabel[s],
                  }),
                )}
                value={filters.status || null}
                emptyValue=""
                onValueChange={(next) => patch({ status: next ?? "" }, { replace: false })}
                className="w-full"
              />
              <FilterCombobox
                label="严重度"
                placeholder="全部严重度"
                options={SEVERITY_OPTIONS.map(
                  (s): FilterComboboxOption => ({
                    value: s,
                    label: BUG_SEVERITY_LABELS[s],
                  }),
                )}
                value={filters.severity || null}
                emptyValue=""
                onValueChange={(next) => patch({ severity: next ?? "" }, { replace: false })}
                className="w-full"
              />
            </div>
          </FilterPanel>
        </div>
      </div>
      {(filters.status || filters.severity || trimmedQuery) && (
        <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="已应用的问题筛选">
          {trimmedQuery && (
            <ActiveFilterChip
              label="搜索"
              value={filters.q.trim()}
              onRemove={() => patch({ q: "" }, { replace: false })}
            />
          )}
          {filters.status && (
            <ActiveFilterChip
              label="状态"
              value={statusLabel[filters.status] ?? filters.status}
              onClick={() => setFilterOpen(true)}
              onRemove={() => patch({ status: "" }, { replace: false })}
            />
          )}
          {filters.severity && (
            <ActiveFilterChip
              label="严重度"
              value={BUG_SEVERITY_LABELS[filters.severity] ?? filters.severity}
              onClick={() => setFilterOpen(true)}
              onRemove={() => patch({ severity: "" }, { replace: false })}
            />
          )}
        </div>
      )}
      {!!issues.length && (
        <div role="alert" className="mb-3 text-xs text-status-caution">
          URL BUG 筛选无法完整恢复，已使用安全默认值。
        </div>
      )}

      <div className={detailId ? styles.layoutWithDetail : styles.layout}>
        <div className={listStyles.pane}>
          {loading ? (
            <div className={styles.emptyState}>加载中...</div>
          ) : (
            <VirtualTableViewport
              items={visibleItems}
              getItemKey={(item) => item.id}
              columnCount={5}
              estimateSize={44}
              pinnedKey={detailId ?? undefined}
              tableAriaLabel="问题反馈列表"
              className={listStyles.viewport}
              tableClassName={`${listStyles.table} min-w-[540px]`}
              scrollElementRef={listScrollRef}
              sentinelRef={infinite.sentinelRef}
              onVisibleRangeChange={infinite.handleVisibleRange}
              header={
                <tr className={styles.headerRow}>
                  <th>ID</th>
                  <th>标题</th>
                  <th>严重度</th>
                  <th>状态</th>
                  <th>时间</th>
                </tr>
              }
              empty={
                <tr>
                  <td colSpan={5} className={styles.emptyState}>
                    {trimmedQuery ? "没有匹配的反馈" : "暂无反馈"}
                  </td>
                </tr>
              }
              renderRow={(item) => (
                <tr
                  key={item.id}
                  onClick={() => loadDetail(item.id)}
                  className={
                    detailId === item.id
                      ? `${styles.itemRow} ${styles.itemRowSelected}`
                      : styles.itemRow
                  }
                >
                  <td className={styles.idCell}>{item.display_id}</td>
                  <td className={styles.titleCell}>
                    {item.title.length > 40 ? item.title.slice(0, 40) + "..." : item.title}
                  </td>
                  <td>
                    <span className={`${styles.severity} ${severityClass[item.severity] ?? ""}`}>
                      {BUG_SEVERITY_LABELS[item.severity] ?? item.severity}
                    </span>
                  </td>
                  <td>
                    {statusLabel[item.status] ?? item.status}
                    {item.reopen_count > 0 && (
                      <span
                        title={
                          item.last_reopened_at
                            ? `最近重开：${new Date(item.last_reopened_at).toLocaleString("zh-CN")}`
                            : undefined
                        }
                        className={styles.reopenPill}
                      >
                        ↻{item.reopen_count}
                      </span>
                    )}
                  </td>
                  <td className={styles.dateCell}>
                    {new Date(item.created_at).toLocaleDateString("zh-CN")}
                  </td>
                </tr>
              )}
              footer={
                <VirtualListFooter
                  loadedCount={items.length}
                  total={listQuery.data?.pages[0]?.total ?? null}
                  hasNextPage={Boolean(listQuery.hasNextPage)}
                  isFetchingNextPage={listQuery.isFetchingNextPage}
                  isFetchNextPageError={listQuery.isFetchNextPageError}
                  onRetryNextPage={() => void listQuery.fetchNextPage()}
                  onLoadMore={infinite.triggerNextPage}
                  loadMoreLabel="加载更多反馈"
                />
              }
            />
          )}
        </div>

        {detailId && detail && (
          <ScrollArea className={styles.detailPanel}>
            <div className={styles.detailHeader}>
              <h2 className={styles.detailTitle}>
                {detail.display_id}: {detail.title}
              </h2>
              <button
                onClick={() => {
                  invalidateDetailScope();
                  setDetailId(null);
                  setDetail(null);
                }}
                className={styles.closeButton}
              >
                <Icon name="x" size={14} />
              </button>
            </div>

            <div className={styles.metaRow}>
              <span className={styles.metaText}>
                路由：<code className={styles.routeCode}>{detail.route}</code>
              </span>
              <span className={styles.metaText}>角色：{detail.user_role}</span>
              {detail.viewport && <span className={styles.metaText}>{detail.viewport}</span>}
              {detail.reopen_count > 0 && (
                <span
                  title={
                    detail.last_reopened_at
                      ? `最近重开：${new Date(detail.last_reopened_at).toLocaleString("zh-CN")}`
                      : undefined
                  }
                  className={styles.reopenPillLarge}
                >
                  曾重开 {detail.reopen_count} 次
                </span>
              )}
            </div>
            <div className={styles.section}>
              <MarkdownBlock>{detail.description}</MarkdownBlock>
            </div>

            {detail.attachments?.length > 0 && (
              <div className={styles.section}>
                <div className={styles.sectionTitle}>截图附件 ({detail.attachments.length})</div>
                <div className={styles.attachments}>
                  {detail.attachments.map((att) => (
                    <div key={att.storageKey}>
                      <button
                        type="button"
                        onClick={() => void downloads.download(att)}
                        disabled={downloads.pendingKeys.has(att.storageKey)}
                        className={styles.attachmentLink}
                      >
                        <Icon name="image" size={13} />
                        <span className={styles.attachmentName}>{att.fileName}</span>
                        <span className={styles.attachmentSize}>
                          {downloads.pendingKeys.has(att.storageKey)
                            ? "下载中…"
                            : `${Math.round(att.size / 1024)} KB`}
                        </span>
                      </button>
                      {downloads.errors[att.storageKey] && (
                        <div role="alert" className={styles.attachmentError}>
                          {downloads.errors[att.storageKey]}，可点击附件重试。
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {detail.resolution && (
              <div className={styles.resolution}>
                <span className={styles.mediumText}>处理结果：</span>
                {detail.resolution}
              </div>
            )}

            <SegmentedControl
              aria-label="问题状态"
              value={detail.status}
              onValueChange={(next) => {
                if (next && next !== detail.status) void updateStatus(detail.id, next);
              }}
              className="mb-3.5 flex-wrap"
            >
              {STATUS_OPTIONS.map((s) => (
                <SegmentedControlItem key={s} value={s} className="h-7">
                  {statusLabel[s]}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>

            <div className={styles.commentsSection}>
              <div className={styles.sectionTitle}>评论 ({detail.comments?.length ?? 0})</div>
              {(detail.comments?.length ?? 0) > 0 && (
                <VirtualListViewport
                  items={detail.comments ?? []}
                  getItemKey={(c) => c.id}
                  estimateSize={72}
                  ariaLabel="反馈评论"
                  className="max-h-96"
                >
                  {(c) => (
                    <div className={styles.comment}>
                      <div className={styles.commentMeta}>
                        <span className={styles.commentAuthor}>{c.author_name || "未知"}</span>
                        {c.author_role && <span className={styles.rolePill}>{c.author_role}</span>}
                        <span className={styles.commentTime}>
                          {new Date(c.created_at).toLocaleString("zh-CN")}
                        </span>
                      </div>
                      <MarkdownBlock compact>{c.body}</MarkdownBlock>
                    </div>
                  )}
                </VirtualListViewport>
              )}
            </div>
            <div className={styles.commentForm}>
              <div>
                <CompactMarkdownEditor
                  value={commentText}
                  onChange={setCommentText}
                  onSubmit={(next) => void addComment(next)}
                  placeholder="添加评论，支持 Markdown..."
                  documentId={`bug-comment-${detail.id}`}
                  label="反馈评论"
                  variant="compact"
                  disabled={postingComment}
                />
              </div>
              <button
                onClick={() => void addComment()}
                disabled={postingComment || !commentText.trim()}
                className={
                  commentText.trim()
                    ? styles.sendButton
                    : `${styles.sendButton} ${styles.sendButtonDisabled}`
                }
              >
                发送
              </button>
            </div>
          </ScrollArea>
        )}
      </div>
    </Page>
  );
}
