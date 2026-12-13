import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ComponentPropsWithRef } from "react";
import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { Icon } from "@/components/ui/Icon";
import { LazyModal } from "@/components/ui/LazyModal";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import {
  useClearReadNotifications,
  useDeleteNotification,
  useMarkAllRead,
  useMarkRead,
  useNotifications,
  useUnreadCount,
} from "@/hooks/useNotifications";
import type { NotificationItem } from "@/api/notifications";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import { useBugDrawerStore } from "@/stores/bugDrawerStore";
import { ApiError } from "@/api/client";
import { tasksApi } from "@/api/tasks";
import { batchesApi } from "@/api/batches";
import { projectsApi } from "@/api/projects";
import { cn } from "@/lib/utils";
import {
  buildReviewWorkbenchUrl,
  buildWorkbenchUrl,
  currentWorkbenchReturnTo,
  type GuardedNavigate,
} from "@/utils/workbenchNavigation";
import { settingsSectionPath } from "./navigation";
import { ShellPopover, SHELL_POPOVER_HEADER_CLASS } from "./ShellPopover";
import { RailUtilityTrigger, useRailUtility, type RailUtilityState } from "./RailUtilities";
import {
  DiscussionNotificationError,
  resolveDiscussionNotification,
} from "./NotificationsPopover.navigation";
import { notificationPayloadRecord, type NotificationFilter } from "./NotificationsPopover.helpers";
import {
  NotificationInboxTab,
  jobSnippet,
  type NotificationReadFilter,
} from "./NotificationInboxTab";
import { BackgroundJobsTab } from "./BackgroundJobsTab";
import { useBackgroundJobsFeed, useBackgroundJobsOwnerKey } from "./useBackgroundJobsFeed";

export { jobSnippet };

const AsyncJobDetailModal = lazy(() =>
  import("@/components/jobs/AsyncJobDetailModal").then((module) => ({
    default: module.AsyncJobDetailModal,
  })),
);

type NotificationCenterTab = "notifications" | "jobs";

type NotificationTargetState = {
  item: NotificationItem;
  error: string | null;
};

type SelectedJobState = {
  id: string;
  source: "notification" | "jobs";
};

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

type WorkMode = "annotate" | "review";

export function chooseWorkMode(capabilities: ReadonlySet<string>, status?: string): WorkMode {
  const canAnnotate = capabilities.has("annotation.write");
  const canReview = capabilities.has("review.write");
  if (status === "review") return canReview ? "review" : "annotate";
  if (canReview && !canAnnotate) return "review";
  return "annotate";
}

interface NotificationsBellTriggerProps extends Omit<ComponentPropsWithRef<"button">, "children"> {
  surface: "standalone" | "rail" | "drawer";
  compact: boolean;
  open: boolean;
  triggerLabel: string;
  badgeText: string | null;
  hasActiveJobs: boolean;
}

function NotificationsBellTrigger({
  surface,
  compact,
  open,
  triggerLabel,
  badgeText,
  hasActiveJobs,
  ...buttonProps
}: NotificationsBellTriggerProps) {
  const appMotion = useAppMotion();
  const iconSize = surface === "standalone" ? (compact ? 14 : 15) : 18;
  const bellIcon = appMotion ? (
    <appMotion.BellIcon size={iconSize} aria-hidden />
  ) : (
    <Icon name="bell" size={iconSize} />
  );

  const activityDot = hasActiveJobs ? (
    <span
      aria-hidden="true"
      className={cn(
        "block size-2 rounded-full bg-status-positive motion-safe:animate-pulse ring-2",
        surface === "standalone" ? "ring-card" : "ring-muted dark:ring-background",
      )}
    />
  ) : undefined;

  const triggerNode =
    surface === "standalone" ? (
      <button
        type="button"
        title={triggerLabel}
        aria-label={triggerLabel}
        data-shell-popover-trigger="notifications"
        data-testid="notifications-trigger"
        className={cn(
          "sc-press relative inline-flex cursor-pointer appearance-none items-center justify-center rounded-md border border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
          compact ? "size-7 workbench:size-(--sc-ctrl-h-xs)" : "size-8",
          open && "bg-selected text-foreground",
        )}
        {...buttonProps}
      >
        {bellIcon}
        {badgeText !== null && (
          <span
            data-testid="notifications-unread-badge"
            aria-hidden="true"
            className="pointer-events-none absolute -end-1 -top-1 inline-flex min-h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-center text-xs font-semibold leading-4 text-primary-foreground tabular-nums ring-2 ring-card workbench:top-0"
          >
            {badgeText}
          </span>
        )}
        {activityDot && (
          <span
            data-testid="jobs-activity-badge"
            aria-hidden="true"
            className="pointer-events-none absolute bottom-0.5 end-0.5 inline-flex items-center justify-center"
          >
            {activityDot}
          </span>
        )}
      </button>
    ) : (
      <RailUtilityTrigger
        utility="notifications"
        label={triggerLabel}
        shortLabel="通知"
        open={open}
        badge={badgeText ?? undefined}
        activityIndicator={activityDot}
        testId="notifications-trigger"
        {...buttonProps}
      >
        {bellIcon}
      </RailUtilityTrigger>
    );

  return appMotion ? (
    <appMotion.AnimateIcon animateOnHover asChild>
      {triggerNode}
    </appMotion.AnimateIcon>
  ) : (
    triggerNode
  );
}

export function NotificationsPopover({
  navigate: navigateExternal,
  compact = false,
}: {
  navigate?: GuardedNavigate;
  compact?: boolean;
}) {
  const { ownerKey, userId, signedIn } = useBackgroundJobsOwnerKey();
  const utility = useRailUtility("notifications");
  const previousOwnerKey = useRef(ownerKey);
  const { setOpen } = utility;

  useEffect(() => {
    if (previousOwnerKey.current === ownerKey) return;
    previousOwnerKey.current = ownerKey;
    setOpen(false);
  }, [ownerKey, setOpen]);

  return (
    <OwnerNotificationsShell
      key={ownerKey}
      ownerKey={ownerKey}
      userId={userId}
      signedIn={signedIn}
      compact={compact}
      utility={utility}
      navigateExternal={navigateExternal}
    />
  );
}

function OwnerNotificationsShell({
  ownerKey,
  userId,
  signedIn,
  compact,
  utility: { mode: surface, open, setOpen, dismissNavigation },
  navigateExternal,
}: {
  ownerKey: string;
  userId: string | null;
  signedIn: boolean;
  compact: boolean;
  utility: RailUtilityState;
  navigateExternal?: GuardedNavigate;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const role = useAuthStore((s) => s.user?.role);
  const openBugDrawer = useBugDrawerStore((s) => s.openDrawer);
  const unreadQ = useUnreadCount();
  const unread = unreadQ.data?.unread ?? null;

  const [activeTab, setActiveTab] = useState<NotificationCenterTab>("notifications");
  const [readFilter, setReadFilter] = useState<NotificationReadFilter>("all");
  const [typeFilter, setTypeFilter] = useState<NotificationFilter>("all");
  const [selectedJob, setSelectedJob] = useState<SelectedJobState | null>(null);
  const [target, setTarget] = useState<NotificationTargetState | null>(null);
  const navigationRequest = useRef(0);
  const navigationAbort = useRef<AbortController | null>(null);

  const go = useCallback(
    (to: string) => (navigateExternal ? navigateExternal(to) : navigate(to)),
    [navigateExternal, navigate],
  );

  const cancelNavigation = useCallback(() => {
    navigationRequest.current += 1;
    navigationAbort.current?.abort();
    navigationAbort.current = null;
  }, []);

  useEffect(() => () => cancelNavigation(), [cancelNavigation]);

  const notificationsQ = useNotifications(open, 30, readFilter === "unread");
  const clearRead = useClearReadNotifications();
  const deleteNotification = useDeleteNotification();
  const markAllRead = useMarkAllRead();
  const markRead = useMarkRead();

  const notificationItems = useMemo(
    () => [
      ...new Map(
        notificationsQ.data?.pages.flatMap((page) => page.items).map((item) => [item.id, item]) ??
          [],
      ).values(),
    ],
    [notificationsQ.data],
  );
  const hasReadNotifications = useMemo(
    () => notificationItems.some((item) => item.read_at !== null),
    [notificationItems],
  );

  const jobsFeed = useBackgroundJobsFeed({
    ownerKey,
    userId,
    signedIn,
    open,
    trackInBackground: surface !== "standalone",
  });

  const openNotificationTarget = async (item: NotificationItem) => {
    const request = ++navigationRequest.current;
    navigationAbort.current?.abort();
    const controller = new AbortController();
    navigationAbort.current = controller;
    const owner = useAuthStore.getState().user?.id;
    const current = () =>
      request === navigationRequest.current &&
      !controller.signal.aborted &&
      !!owner &&
      isCurrentAuthOwner(owner);
    setTarget({ item, error: null });
    try {
      const returnTo = currentWorkbenchReturnTo(location);
      let projectId: string;
      let taskId: string | undefined;
      let batchId: string | undefined;
      let status: string | undefined;
      let discussion:
        | Awaited<ReturnType<typeof resolveDiscussionNotification>>["target"]
        | undefined;
      if (item.target_type === "feedback" || item.target_type === "annotation_comment") {
        const resolved = await resolveDiscussionNotification(item, controller.signal);
        if (!current()) return;
        projectId = resolved.projectId;
        taskId = resolved.task.id;
        batchId = resolved.task.batch_id ?? undefined;
        status = resolved.task.status;
        discussion = resolved.target;
      } else if (item.target_type === "task") {
        const task = await tasksApi.get(item.target_id, { signal: controller.signal });
        if (!current()) return;
        projectId = task.project_id;
        taskId = task.id;
        batchId = task.batch_id ?? undefined;
        status = task.status;
      } else {
        const payloadProjectId = stringValue(notificationPayloadRecord(item.payload).project_id);
        if (!payloadProjectId) throw new Error("通知缺少项目信息，请从任务列表查看该批次。");
        const batch = await batchesApi.get(payloadProjectId, item.target_id);
        if (!current()) return;
        projectId = batch.project_id;
        batchId = batch.id;
      }
      const access = await projectsApi.getAccess(projectId, { signal: controller.signal });
      if (!current()) return;
      const capabilities = new Set(access.capabilities ?? []);
      const mode = chooseWorkMode(capabilities, status);
      if (!capabilities.has(mode === "review" ? "review.write" : "annotation.write")) {
        throw new Error("你对该项目没有所需的工作权限，请联系项目负责人。");
      }
      const buildUrl = mode === "review" ? buildReviewWorkbenchUrl : buildWorkbenchUrl;
      const url =
        item.target_type === "feedback" || item.target_type === "annotation_comment"
          ? buildUrl(projectId, { taskId: taskId!, batchId, returnTo, discussion: discussion! })
          : item.target_type === "task"
            ? buildUrl(projectId, { taskId: taskId!, batchId, returnTo })
            : buildUrl(projectId, { batchId: batchId!, returnTo });
      if (!current()) return;
      const navigated = await go(url);
      if (!current()) return;
      if (navigated === false) {
        setTarget({ item, error: "跳转已取消，可重新打开或查看当前任务。" });
        return;
      }
      setTarget(null);
    } catch (error) {
      if (
        !current() ||
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        return;
      }
      const message =
        error instanceof DiscussionNotificationError
          ? error.message
          : error instanceof ApiError && [403, 404].includes(error.status)
            ? "任务已被删除、转派或访问权限已变更，请从当前任务列表查找或联系项目负责人。"
            : error instanceof ApiError
              ? "暂时无法打开该任务，请检查网络后重试。"
              : error instanceof Error
                ? error.message
                : "暂时无法打开该任务，请稍后重试。";
      setTarget({ item, error: message });
    } finally {
      if (navigationAbort.current === controller) navigationAbort.current = null;
    }
  };

  const handleNotificationItemClick = (item: NotificationItem) => {
    if (item.read_at === null) markRead.mutate(item.id);
    dismissNavigation();
    if (item.target_type === "bug_report") {
      if (role === "super_admin" || role === "project_admin") {
        void go("/bugs");
      } else {
        openBugDrawer(item.target_id);
      }
    } else if (
      item.target_type === "task" ||
      item.target_type === "batch" ||
      item.target_type === "feedback" ||
      item.target_type === "annotation_comment"
    ) {
      void openNotificationTarget(item);
    } else if (item.target_type === "export" || item.target_type === "async_job") {
      setSelectedJob({ id: item.target_id, source: "notification" });
    }
  };

  const handleOpenSettings = () => {
    dismissNavigation();
    void go(settingsSectionPath("notifications"));
  };

  const unreadNumber = unread ?? 0;
  const badgeText = unread === null || unread <= 0 ? null : unread > 99 ? "99+" : String(unread);
  const baseLabel = unread === null ? "通知，未读数暂不可用" : `通知，${unread} 条未读`;
  const triggerLabel = jobsFeed.hasActiveJobs
    ? `${baseLabel}，有 ${jobsFeed.activeJobsCount} 个后台任务进行中`
    : baseLabel;

  const headerActions = (
    <div className="flex shrink-0 items-center gap-1.5">
      {activeTab === "notifications" && unreadNumber > 0 && (
        <button
          type="button"
          onClick={() => markAllRead.mutate()}
          disabled={markAllRead.isPending}
          className="inline-flex h-(--sc-ctrl-h-xs) cursor-pointer appearance-none items-center rounded-sm border-0 bg-transparent px-1.5 text-xs font-medium leading-none text-secondary-foreground enabled:hover:bg-accent enabled:hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          全部已读
        </button>
      )}
      {activeTab === "notifications" && hasReadNotifications && (
        <button
          type="button"
          onClick={() => clearRead.mutate()}
          disabled={clearRead.isPending}
          className="inline-flex h-(--sc-ctrl-h-xs) cursor-pointer appearance-none items-center rounded-sm border-0 bg-transparent px-1.5 text-xs font-medium leading-none text-secondary-foreground enabled:hover:bg-accent enabled:hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          清空已读
        </button>
      )}
      <button
        type="button"
        onClick={handleOpenSettings}
        aria-label="通知偏好设置"
        title="通知偏好设置"
        className="inline-flex size-7 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <Icon name="settings" size={14} />
      </button>
    </div>
  );

  const showSelectedJobModal =
    selectedJob !== null && (selectedJob.source !== "jobs" || !jobsFeed.denied);

  return (
    <>
      <ShellPopover
        id="notifications"
        label="通知"
        open={open}
        onOpenChange={setOpen}
        trigger={
          <NotificationsBellTrigger
            surface={surface}
            compact={compact}
            open={open}
            triggerLabel={triggerLabel}
            badgeText={badgeText}
            hasActiveJobs={jobsFeed.hasActiveJobs}
          />
        }
      >
        {open && (
          <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
            {surface !== "drawer" && (
              <div className={`${SHELL_POPOVER_HEADER_CLASS} justify-between`}>
                <h2 className="m-0 text-sm font-semibold text-foreground">通知</h2>
                {headerActions}
              </div>
            )}

            <Tabs
              value={activeTab}
              onValueChange={setActiveTab}
              className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden"
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel)">
                <TabsList
                  aria-label="通知与任务视图"
                  className="gap-4 border-b-0 bg-transparent p-0"
                >
                  <TabsTrigger
                    value="notifications"
                    data-testid="notifications-tab-inbox"
                    className="h-9 px-0.5"
                  >
                    <span>通知</span>
                    {unreadNumber > 0 && (
                      <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1.5 text-xs leading-none font-medium text-foreground tabular-nums">
                        {unreadNumber > 99 ? "99+" : unreadNumber}
                      </span>
                    )}
                  </TabsTrigger>
                  <TabsTrigger
                    value="jobs"
                    data-testid="notifications-tab-jobs"
                    className="h-9 px-0.5"
                  >
                    {jobsFeed.hasActiveJobs && (
                      <span
                        aria-hidden="true"
                        className="size-1.5 rounded-full bg-status-positive motion-safe:animate-pulse"
                      />
                    )}
                    <span>后台任务</span>
                    {jobsFeed.activeJobsCount > 0 && (
                      <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-status-positive-soft px-1.5 text-xs leading-none font-medium text-status-positive tabular-nums">
                        {jobsFeed.activeJobsCount > 99 ? "99+" : jobsFeed.activeJobsCount}
                      </span>
                    )}
                  </TabsTrigger>
                </TabsList>
                {surface === "drawer" && headerActions}
              </div>

              <TabsContent
                value="notifications"
                className="flex min-h-0 flex-1 flex-col overflow-hidden"
              >
                <NotificationInboxTab
                  query={notificationsQ}
                  items={notificationItems}
                  readFilter={readFilter}
                  onReadFilterChange={setReadFilter}
                  typeFilter={typeFilter}
                  onTypeFilterChange={setTypeFilter}
                  onRowClick={handleNotificationItemClick}
                  onDelete={(id) => deleteNotification.mutate(id)}
                  deletePending={deleteNotification.isPending}
                />
              </TabsContent>

              <TabsContent value="jobs" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <BackgroundJobsTab
                  feed={jobsFeed}
                  onSelectJob={(jobId) => setSelectedJob({ id: jobId, source: "jobs" })}
                  onNavigate={dismissNavigation}
                />
              </TabsContent>
            </Tabs>
          </div>
        )}
      </ShellPopover>

      {showSelectedJobModal && (
        <Suspense fallback={null}>
          <AsyncJobDetailModal
            key={selectedJob.id}
            jobId={selectedJob.id}
            navigate={go}
            onClose={() => setSelectedJob(null)}
          />
        </Suspense>
      )}

      {target && (
        <LazyModal
          open
          title="打开通知目标"
          onClose={() => {
            cancelNavigation();
            setTarget(null);
          }}
        >
          {target.error ? (
            <div className="space-y-3 text-sm">
              <p role="alert">
                <CopyableError message={target.error} />
              </p>
              <div className="flex gap-2">
                <Button onClick={() => void openNotificationTarget(target.item)}>重新打开</Button>
                <Button
                  onClick={() => {
                    cancelNavigation();
                    setTarget(null);
                    void go("/dashboard");
                  }}
                >
                  查看当前任务
                </Button>
              </div>
            </div>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              正在核对任务和访问权限…
            </p>
          )}
        </LazyModal>
      )}
    </>
  );
}
