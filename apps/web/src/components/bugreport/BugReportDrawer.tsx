import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  type ClipboardEvent,
} from "react";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from "@ui-sdk/react/drawer";
import { Icon } from "@/components/ui/Icon";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { useToastStore } from "@/components/ui/Toast";
import {
  bugReportsApi,
  uploadBugAttachment,
  type BugAttachment,
  type BugReportDetail,
} from "@/api/bug-reports";
import {
  getRecentApiCalls,
  getRecentConsoleErrors,
  sanitizeApiCalls,
  captureScreenshot,
} from "@/utils/bugReportCapture";
import {
  appendVideoWorkbenchDiagnostics,
  getVideoWorkbenchDiagnosticsSnapshot,
  taskIdFromVideoWorkbenchDiagnostics,
  videoWorkbenchDiagnosticsConsoleEntry,
} from "@/utils/videoWorkbenchDiagnostics";
import {
  appendRasterMaskComputeDiagnostics,
  getRasterMaskComputeDiagnosticsSnapshot,
  rasterMaskComputeDiagnosticsConsoleEntry,
} from "@/utils/rasterMaskComputeDiagnostics";
import {
  appendImageTileDiagnostics,
  getImageTileDiagnosticsSnapshot,
  imageTileDiagnosticsConsoleEntry,
} from "@/utils/imageTileDiagnostics";
import {
  appendRasterResourceDiagnostics,
  getRasterResourceDiagnosticsSnapshot,
  rasterResourceDiagnosticsConsoleEntry,
} from "@/utils/rasterResourceDiagnostics";
import {
  appendOriginalReadDiagnostics,
  getOriginalReadDiagnosticsSnapshot,
  originalReadDiagnosticsConsoleEntry,
} from "@/utils/originalReadDiagnostics";
import { readWorkbenchPerfSnapshot } from "@/pages/Workbench/stage/shared/useWorkbenchPerf";
import {
  captureBugReportOwner,
  isCurrentBugReportOwner,
  useBugAttachmentDownload,
} from "@/hooks/useBugAttachmentDownload";
import { useSessionGuard, useSessionRevision } from "@/hooks/useSessionGuard";
import { ScreenshotEditor } from "./ScreenshotEditor";
import { MarkdownBlock } from "./MarkdownBlock";
import type { MarkdownEditorProps } from "@/components/markdown/MarkdownEditor";
import { BUG_SEVERITY_HELP, BUG_SEVERITY_LABELS } from "@/constants/bugReports";
import {
  bugReportDrawerReducer,
  INITIAL_DRAWER_STATE,
  type PendingAttachment,
} from "./bugReportDrawerState";
import styles from "./BugReportDrawer.module.css";

interface Props {
  open: boolean;
  onClose: () => void;
  focusBugId?: string | null;
}

const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const ALLOWED_ATTACHMENT_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_DESCRIPTION_LENGTH = 20_000;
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
    <Suspense fallback={<div className={styles.field}>编辑器加载中…</div>}>
      <MarkdownEditor {...props} />
    </Suspense>
  );
}

const cx = (...classNames: Array<string | false | null | undefined>) =>
  classNames.filter(Boolean).join(" ");

const severityClassName: Record<string, string> = {
  low: styles.severityLow,
  medium: styles.severityMedium,
  high: styles.severityHigh,
  critical: styles.severityCritical,
};

export function BugReportDrawer({ open, onClose, focusBugId = null }: Props) {
  const [state, dispatch] = useReducer(bugReportDrawerReducer, INITIAL_DRAWER_STATE);

  const detailRequestRef = useRef(0);
  const activeDetailIdRef = useRef<string | null>(null);
  const commentRequestRef = useRef(0);
  const lastAutoFocusRef = useRef<string | null>(null);

  const revision = useSessionRevision();
  const captureSession = useSessionGuard();
  const drawerGeneration = useRef(0);
  const submitPending = useRef(false);
  const deletePending = useRef(false);
  const commentPending = useRef(false);
  const uploadReceipts = useRef(new Map<string, BugAttachment>());
  const previousRevision = useRef(revision);

  const activeDetailId = open && state.view === "detail" ? (state.detail?.id ?? null) : null;
  const downloads = useBugAttachmentDownload(activeDetailId, focusBugId);

  const pushToast = useToastStore((s) => s.push);

  useLayoutEffect(() => {
    const receipts = uploadReceipts.current;
    drawerGeneration.current += 1;
    submitPending.current = false;
    deletePending.current = false;
    commentPending.current = false;
    uploadReceipts.current.clear();
    if (!open) {
      lastAutoFocusRef.current = null;
    }
    if (previousRevision.current !== revision) {
      previousRevision.current = revision;
      lastAutoFocusRef.current = null;
      detailRequestRef.current += 1;
      commentRequestRef.current += 1;
      activeDetailIdRef.current = null;
      dispatch({ type: "RESET_FOR_SESSION" });
    } else {
      dispatch({ type: "RESET_TRANSIENT_FLAGS" });
    }
    return () => {
      drawerGeneration.current += 1;
      submitPending.current = false;
      deletePending.current = false;
      commentPending.current = false;
      receipts.clear();
    };
  }, [open, focusBugId, revision]);

  const loadMine = async () => {
    const owner = captureBugReportOwner();
    const generation = drawerGeneration.current;
    const current = () => generation === drawerGeneration.current && isCurrentBugReportOwner(owner);
    if (!current()) return;
    dispatch({ type: "LIST_LOAD_START" });
    try {
      const data = await bugReportsApi.listMine({ limit: 20 });
      if (!current()) return;
      dispatch({ type: "LIST_LOAD_SUCCESS", reports: data.items });
    } catch {
      if (current()) dispatch({ type: "LIST_LOAD_END" });
    }
  };

  const invalidateDetailScope = () => {
    drawerGeneration.current += 1;
    submitPending.current = false;
    deletePending.current = false;
    commentPending.current = false;
    uploadReceipts.current.clear();
    downloads.invalidate();
    detailRequestRef.current += 1;
    commentRequestRef.current += 1;
    activeDetailIdRef.current = null;
    dispatch({ type: "RESET_TRANSIENT_FLAGS" });
  };

  const loadDetail = async (id: string) => {
    const owner = captureBugReportOwner();
    if (!isCurrentBugReportOwner(owner)) return;
    invalidateDetailScope();
    const generation = drawerGeneration.current;
    const current = () => generation === drawerGeneration.current && isCurrentBugReportOwner(owner);
    const requestId = ++detailRequestRef.current;
    commentRequestRef.current += 1;
    activeDetailIdRef.current = id;
    dispatch({ type: "DETAIL_LOAD_START", bugId: id });
    try {
      const data = await bugReportsApi.get(id);
      if (!current() || requestId !== detailRequestRef.current || activeDetailIdRef.current !== id)
        return;
      dispatch({ type: "DETAIL_LOAD_SUCCESS", detail: data });
    } catch {
      if (current() && requestId === detailRequestRef.current && activeDetailIdRef.current === id) {
        pushToast({ msg: "加载失败", kind: "error" });
        dispatch({ type: "DETAIL_LOAD_ERROR", bugId: id, error: "加载失败，请重试" });
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    if (focusBugId && lastAutoFocusRef.current !== focusBugId) {
      lastAutoFocusRef.current = focusBugId;
      void loadDetail(focusBugId);
      return;
    }
    if (state.view === "list") {
      void loadMine();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, focusBugId, state.view, revision]);

  const addPendingAttachment = (blob: Blob, fileName: string) => {
    if (state.view !== "create") return false;
    const mimeType = blob.type || "image/png";
    if (!ALLOWED_ATTACHMENT_TYPES.has(mimeType)) {
      pushToast({ msg: "仅支持 PNG / JPEG / WebP 截图", kind: "error" });
      return false;
    }
    if (blob.size > MAX_ATTACHMENT_SIZE) {
      pushToast({ msg: "截图超过 10MB", kind: "error" });
      return false;
    }
    if (state.pendingAttachments.length >= MAX_ATTACHMENTS) {
      pushToast({ msg: `最多上传 ${MAX_ATTACHMENTS} 张截图`, kind: "error" });
      return false;
    }
    dispatch({
      type: "CREATE_ADD_ATTACHMENTS",
      attachments: [
        {
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          blob,
          fileName,
          mimeType,
        },
      ],
    });
    return true;
  };

  const handlePasteImage = (e: ClipboardEvent) => {
    if (state.view !== "create") return;
    const files = Array.from(e.clipboardData.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const nextAttachments: PendingAttachment[] = [];
    let nextCount = state.pendingAttachments.length;
    for (const file of files) {
      const mimeType = file.type || "image/png";
      if (!ALLOWED_ATTACHMENT_TYPES.has(mimeType)) {
        pushToast({ msg: "仅支持 PNG / JPEG / WebP 截图", kind: "error" });
        continue;
      }
      if (file.size > MAX_ATTACHMENT_SIZE) {
        pushToast({ msg: "截图超过 10MB", kind: "error" });
        continue;
      }
      if (nextCount >= MAX_ATTACHMENTS) {
        pushToast({ msg: `最多上传 ${MAX_ATTACHMENTS} 张截图`, kind: "error" });
        break;
      }
      const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : "png";
      nextAttachments.push({
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        blob: file,
        fileName: file.name || `clipboard-${Date.now()}-${nextAttachments.length + 1}.${ext}`,
        mimeType,
      });
      nextCount += 1;
    }
    if (nextAttachments.length > 0) {
      dispatch({ type: "CREATE_ADD_ATTACHMENTS", attachments: nextAttachments });
      pushToast({ msg: `已添加 ${nextAttachments.length} 张截图`, kind: "success" });
    }
  };

  const handleSubmit = async (skipScreenshot = false) => {
    if (state.view !== "create") return;
    const owner = captureBugReportOwner();
    if (!open || submitPending.current || !isCurrentBugReportOwner(owner)) return;
    const sessionCurrent = captureSession();
    const generation = drawerGeneration.current;
    const current = () =>
      generation === drawerGeneration.current && sessionCurrent() && isCurrentBugReportOwner(owner);
    const trimmedTitle = state.title.trim();
    const trimmedDescription = state.desc.trim();
    const severityValue = state.severity;
    const attachmentsSnapshot = state.pendingAttachments;
    if (!trimmedTitle || !trimmedDescription) return;

    const videoDiagnostics = getVideoWorkbenchDiagnosticsSnapshot();
    const videoDiagnosticsEntry = videoWorkbenchDiagnosticsConsoleEntry(videoDiagnostics);
    const rasterMaskDiagnostics = getRasterMaskComputeDiagnosticsSnapshot();
    const rasterMaskDiagnosticsEntry =
      rasterMaskComputeDiagnosticsConsoleEntry(rasterMaskDiagnostics);
    const imageTileDiagnostics = getImageTileDiagnosticsSnapshot();
    const imageTileDiagnosticsEntry = imageTileDiagnosticsConsoleEntry(imageTileDiagnostics);
    const rasterResourceDiagnostics = getRasterResourceDiagnosticsSnapshot();
    const rasterResourceDiagnosticsEntry =
      rasterResourceDiagnosticsConsoleEntry(rasterResourceDiagnostics);
    const originalReadDiagnostics = getOriginalReadDiagnosticsSnapshot();
    const originalReadDiagnosticsEntry =
      originalReadDiagnosticsConsoleEntry(originalReadDiagnostics);
    const description = appendOriginalReadDiagnostics(
      appendRasterResourceDiagnostics(
        appendImageTileDiagnostics(
          appendRasterMaskComputeDiagnostics(
            appendVideoWorkbenchDiagnostics(trimmedDescription, videoDiagnostics),
            rasterMaskDiagnostics,
          ),
          imageTileDiagnostics,
        ),
        rasterResourceDiagnostics,
      ),
      originalReadDiagnostics,
    );
    if (codePointLength(description) > MAX_DESCRIPTION_LENGTH) {
      pushToast({
        msg: `描述（含自动诊断）不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符`,
        kind: "error",
      });
      return;
    }

    submitPending.current = true;
    dispatch({ type: "CREATE_SUBMIT_START" });
    try {
      const uploadedAttachments: BugAttachment[] = [];
      if (!skipScreenshot && attachmentsSnapshot.length > 0) {
        try {
          for (const item of attachmentsSnapshot) {
            let receipt = uploadReceipts.current.get(item.id);
            if (!receipt) {
              receipt = await uploadBugAttachment(item.blob, item.fileName);
              if (!current()) return;
              uploadReceipts.current.set(item.id, receipt);
            }
            uploadedAttachments.push(receipt);
          }
          if (!current()) return;
          dispatch({ type: "CREATE_SET_UPLOAD_FAIL", message: null });
        } catch (e) {
          if (!current()) return;
          console.error("Bug screenshot upload failed", e);
          dispatch({
            type: "CREATE_SET_UPLOAD_FAIL",
            message: "请稍后重试，或跳过截图继续提交。",
          });
          return;
        }
      }
      const recentConsoleErrors = getRecentConsoleErrors().map((e) => ({
        msg: e.msg,
        stack: e.stack || "",
      }));
      if (videoDiagnosticsEntry) recentConsoleErrors.unshift(videoDiagnosticsEntry);
      if (rasterMaskDiagnosticsEntry) recentConsoleErrors.unshift(rasterMaskDiagnosticsEntry);
      if (imageTileDiagnosticsEntry) recentConsoleErrors.unshift(imageTileDiagnosticsEntry);
      if (rasterResourceDiagnosticsEntry) {
        recentConsoleErrors.unshift(rasterResourceDiagnosticsEntry);
      }
      if (originalReadDiagnosticsEntry) {
        recentConsoleErrors.unshift(originalReadDiagnosticsEntry);
      }
      const perf = readWorkbenchPerfSnapshot();
      if (perf.longTaskCount > 0) {
        recentConsoleErrors.unshift({
          msg: "[workbench-perf]",
          stack: JSON.stringify(perf, null, 2),
        });
      }
      if (!current()) return;
      await bugReportsApi.create({
        title: trimmedTitle,
        description,
        severity: severityValue as "low" | "medium" | "high" | "critical",
        route: location.pathname + location.search,
        browser_ua: navigator.userAgent.slice(0, 200),
        viewport: `${window.innerWidth}x${window.innerHeight}`,
        task_id: taskIdFromVideoWorkbenchDiagnostics(videoDiagnostics),
        recent_api_calls: sanitizeApiCalls(getRecentApiCalls()),
        recent_console_errors: recentConsoleErrors,
        screenshot_url: uploadedAttachments[0]?.storageKey ?? null,
        attachments: uploadedAttachments,
      });
      if (!current()) return;
      pushToast({ msg: "反馈已提交", kind: "success" });
      uploadReceipts.current.clear();
      dispatch({ type: "OPEN_LIST" });
    } catch {
      if (current()) pushToast({ msg: "提交失败，请稍后重试", kind: "error" });
    } finally {
      if (current()) {
        submitPending.current = false;
        dispatch({ type: "CREATE_SUBMIT_END" });
      }
    }
  };

  const handleCaptureScreenshot = async () => {
    const owner = captureBugReportOwner();
    const generation = drawerGeneration.current;
    const current = () => generation === drawerGeneration.current && isCurrentBugReportOwner(owner);
    if (!current()) return;
    pushToast({ msg: "正在截图…" });
    try {
      const blob = await captureScreenshot();
      if (!current()) return;
      dispatch({ type: "CREATE_SET_SCREENSHOT_EDITOR", blob, editing: true });
    } catch (e) {
      if (!current()) return;
      pushToast({
        msg: "截图失败",
        sub: e instanceof Error ? e.message : String(e),
        kind: "error",
      });
    }
  };

  const startEdit = (r: BugReportDetail) => {
    invalidateDetailScope();
    dispatch({ type: "OPEN_EDIT", report: r });
  };

  const handleUpdate = async () => {
    if (state.view !== "edit") return;
    const owner = captureBugReportOwner();
    if (!open || submitPending.current || !isCurrentBugReportOwner(owner)) return;
    const sessionCurrent = captureSession();
    const generation = drawerGeneration.current;
    const current = () =>
      generation === drawerGeneration.current && sessionCurrent() && isCurrentBugReportOwner(owner);
    const trimmedTitle = state.title.trim();
    const description = state.desc.trim();
    const targetId = state.editId;
    const severityValue = state.severity;
    if (!targetId || !trimmedTitle || !description) return;
    if (codePointLength(description) > MAX_DESCRIPTION_LENGTH) {
      pushToast({ msg: `描述不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符`, kind: "error" });
      return;
    }
    submitPending.current = true;
    dispatch({ type: "EDIT_SUBMIT_START" });
    try {
      await bugReportsApi.update(targetId, {
        title: trimmedTitle,
        description,
        severity: severityValue,
      });
      if (!current()) return;
      pushToast({ msg: "反馈已更新", kind: "success" });
      dispatch({ type: "OPEN_LIST" });
    } catch {
      if (current()) pushToast({ msg: "更新失败", kind: "error" });
    } finally {
      if (current()) {
        submitPending.current = false;
        dispatch({ type: "EDIT_SUBMIT_END" });
      }
    }
  };

  const handlePostComment = async (submittedBody?: string) => {
    if (state.view !== "detail" || !state.detail) return;
    const rawBody = submittedBody ?? state.commentBody;
    const owner = captureBugReportOwner();
    if (!open || !rawBody.trim() || commentPending.current || !isCurrentBugReportOwner(owner)) {
      return;
    }
    const sessionCurrent = captureSession();
    const generation = drawerGeneration.current;
    const reportId = state.detail.id;
    const detailScope = detailRequestRef.current;
    const requestId = ++commentRequestRef.current;
    const body = rawBody.trim();
    if (codePointLength(body) > MAX_COMMENT_LENGTH) {
      pushToast({ msg: `评论不能超过 ${MAX_COMMENT_LENGTH} 个字符`, kind: "error" });
      return;
    }
    const isCurrentComment = () =>
      generation === drawerGeneration.current &&
      sessionCurrent() &&
      isCurrentBugReportOwner(owner) &&
      requestId === commentRequestRef.current &&
      detailScope === detailRequestRef.current &&
      activeDetailIdRef.current === reportId;

    const willReopen = ["fixed", "wont_fix", "duplicate"].includes(state.detail.status);
    commentPending.current = true;
    dispatch({ type: "DETAIL_POST_COMMENT_START" });
    try {
      await bugReportsApi.addComment(reportId, body);
      if (!isCurrentComment()) return;
      dispatch({ type: "DETAIL_POST_COMMENT_SENT" });
      pushToast({
        msg: willReopen ? "评论已发送，反馈已重新打开" : "评论已发送",
        kind: "success",
      });
      const fresh = await bugReportsApi.get(reportId);
      if (!isCurrentComment()) return;
      dispatch({ type: "DETAIL_REFRESH_SUCCESS", detail: fresh });
    } catch {
      if (isCurrentComment()) {
        pushToast({ msg: "评论发送失败", kind: "error" });
      }
    } finally {
      if (generation === drawerGeneration.current && requestId === commentRequestRef.current) {
        commentPending.current = false;
        dispatch({ type: "DETAIL_POST_COMMENT_END" });
      }
    }
  };

  const handleDelete = async (id: string) => {
    const owner = captureBugReportOwner();
    if (!open || deletePending.current || !isCurrentBugReportOwner(owner)) return;
    const sessionCurrent = captureSession();
    const generation = drawerGeneration.current;
    const current = () =>
      generation === drawerGeneration.current && sessionCurrent() && isCurrentBugReportOwner(owner);
    deletePending.current = true;
    try {
      const confirmed = await confirmDialog({
        tone: "danger",
        title: "删除反馈",
        description: "反馈删除后不可恢复。",
        confirmLabel: "删除",
      });
      if (!confirmed || !current()) return;
      dispatch({ type: "DETAIL_DELETE_START" });
      await bugReportsApi.delete(id);
      if (!current()) return;
      pushToast({ msg: "反馈已删除", kind: "success" });
      dispatch({ type: "OPEN_LIST" });
    } catch {
      if (current()) pushToast({ msg: "删除失败", kind: "error" });
    } finally {
      if (current()) {
        deletePending.current = false;
        dispatch({ type: "DETAIL_DELETE_END" });
      }
    }
  };

  const statusLabel: Record<string, string> = {
    new: "新提交",
    triaged: "已确认",
    in_progress: "处理中",
    fixed: "已修复",
    wont_fix: "不修复",
    duplicate: "重复",
  };

  const handleClose = () => {
    invalidateDetailScope();
    onClose();
  };

  const drawerTitle =
    state.view === "list"
      ? "我的反馈"
      : state.view === "create"
        ? "提交反馈"
        : state.view === "edit"
          ? "编辑反馈"
          : (state.detail?.display_id ?? "详情");

  return (
    <Drawer
      open={open}
      side="right"
      modal="trap-focus"
      onOpenChange={(next, details) => {
        if (next) return;
        if (
          (details.reason === "escape-key" || details.reason === "outside-press") &&
          document.querySelector('[role="alertdialog"]')
        ) {
          details.cancel();
          return;
        }
        handleClose();
      }}
    >
      <DrawerBackdrop data-bug-drawer className={styles.overlay} />
      <DrawerContent data-bug-drawer className={styles.drawer}>
        <div className={styles.header}>
          <DrawerTitle className={styles.title}>{drawerTitle}</DrawerTitle>
          <div className={styles.headerActions}>
            {state.view !== "list" && (
              <button
                type="button"
                onClick={() => {
                  invalidateDetailScope();
                  dispatch({ type: "OPEN_LIST" });
                }}
                className={cx(styles.button, styles.secondaryButton)}
              >
                返回
              </button>
            )}
            <DrawerClose aria-label="关闭反馈" className={styles.closeButton}>
              <Icon name="x" size={16} />
            </DrawerClose>
          </div>
        </div>

        <ScrollArea className={styles.content}>
          {state.view === "list" && (
            <div>
              <button
                type="button"
                onClick={() => dispatch({ type: "OPEN_CREATE" })}
                className={styles.primaryButton}
              >
                <Icon name="plus" size={13} className={styles.plusIcon} />
                提交新反馈
              </button>
              {state.loading && <div className={styles.loadingState}>加载中...</div>}
              {!state.loading && state.reports.length === 0 && (
                <div className={styles.emptyState}>暂无反馈</div>
              )}
              {state.reports.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => void loadDetail(r.id)}
                  className={cx(styles.reportRow, "w-full text-left")}
                >
                  <div className={styles.reportTitle}>
                    {r.display_id}: {r.title}
                  </div>
                  <div className={styles.reportMeta}>
                    <span className={cx(styles.severity, severityClassName[r.severity])}>
                      {BUG_SEVERITY_LABELS[r.severity] ?? r.severity}
                    </span>
                    {" · "}
                    <span>{statusLabel[r.status] ?? r.status}</span>
                    {" · "}
                    <span>{new Date(r.created_at).toLocaleDateString("zh-CN")}</span>
                  </div>
                </button>
              ))}
            </div>
          )}

          {state.view === "create" && (
            <form
              onPasteCapture={handlePasteImage}
              onSubmit={(e) => {
                e.preventDefault();
                void handleSubmit();
              }}
            >
              <label className={styles.label}>标题 *</label>
              <input
                required
                value={state.title}
                onChange={(e) => dispatch({ type: "SET_TITLE", title: e.target.value })}
                maxLength={500}
                placeholder="发生了什么问题？"
                className={styles.field}
              />

              <label className={styles.label}>描述 *</label>
              <CompactMarkdownEditor
                value={state.desc}
                onChange={(next) => dispatch({ type: "SET_DESC", desc: next })}
                placeholder="详细描述问题..."
                documentId="bug-create"
                label="反馈描述"
                variant="compact"
                disabled={state.submitting}
              />

              <label className={styles.label} htmlFor="bug-create-severity">
                严重程度
              </label>
              <select
                id="bug-create-severity"
                aria-describedby="bug-create-severity-help"
                value={state.severity}
                onChange={(e) => dispatch({ type: "SET_SEVERITY", severity: e.target.value })}
                className={styles.field}
              >
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
                <option value="critical">严重</option>
              </select>
              <p
                id="bug-create-severity-help"
                className="mt-1 text-xs leading-relaxed text-muted-foreground"
              >
                {BUG_SEVERITY_HELP}
              </p>

              <div className={styles.screenshotSection}>
                <label className={styles.strongLabel}>截图（可选）</label>
                {state.screenshotEditing && state.screenshotBlob ? (
                  <ScreenshotEditor
                    imageBlob={state.screenshotBlob}
                    onConfirm={(blob) => {
                      addPendingAttachment(blob, `screenshot-${Date.now()}.png`);
                      dispatch({
                        type: "CREATE_SET_SCREENSHOT_EDITOR",
                        blob: null,
                        editing: false,
                      });
                    }}
                    onCancel={() => {
                      dispatch({
                        type: "CREATE_SET_SCREENSHOT_EDITOR",
                        blob: null,
                        editing: false,
                      });
                    }}
                  />
                ) : (
                  <>
                    <div className={styles.captureRow}>
                      <button
                        type="button"
                        onClick={() => void handleCaptureScreenshot()}
                        disabled={state.pendingAttachments.length >= MAX_ATTACHMENTS}
                        className={styles.captureButton}
                      >
                        <Icon name="image" size={12} /> 截取当前画面
                      </button>
                      <span className={styles.hint}>
                        可直接粘贴剪贴板截图，最多 {MAX_ATTACHMENTS} 张
                      </span>
                    </div>
                    {state.pendingAttachments.length > 0 && (
                      <div className={styles.attachmentList}>
                        {state.pendingAttachments.map((att, index) => (
                          <div
                            key={att.id}
                            className={cx(styles.attachmentItem, styles.pendingAttachmentItem)}
                          >
                            <Icon name="image" size={12} />
                            <span className={styles.truncate}>
                              图 {index + 1} · {att.fileName} · {Math.round(att.blob.size / 1024)}{" "}
                              KB
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                dispatch({ type: "CREATE_REMOVE_ATTACHMENT", id: att.id })
                              }
                              className={styles.removeButton}
                            >
                              移除
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>

              {state.screenshotUploadFail && (
                <div className={styles.uploadError}>
                  <div className={styles.uploadErrorText}>
                    截图上传失败：{state.screenshotUploadFail}
                  </div>
                  <div className={styles.inlineActions}>
                    <button
                      type="button"
                      onClick={() => {
                        dispatch({ type: "CREATE_SET_UPLOAD_FAIL", message: null });
                        void handleSubmit(false);
                      }}
                      className={styles.smallPrimaryButton}
                    >
                      重试上传
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        dispatch({ type: "CREATE_SET_UPLOAD_FAIL", message: null });
                        void handleSubmit(true);
                      }}
                      className={styles.smallGhostButton}
                    >
                      跳过截图提交
                    </button>
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={state.submitting || !state.title.trim() || !state.desc.trim()}
                className={cx(styles.primaryButton, styles.submitButton)}
              >
                {state.submitting ? "提交中..." : "提交反馈"}
              </button>
            </form>
          )}

          {state.view === "edit" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleUpdate();
              }}
            >
              <label className={styles.label}>标题 *</label>
              <input
                required
                value={state.title}
                onChange={(e) => dispatch({ type: "SET_TITLE", title: e.target.value })}
                maxLength={500}
                className={styles.field}
              />
              <label className={styles.label}>描述 *</label>
              <CompactMarkdownEditor
                value={state.desc}
                onChange={(next) => dispatch({ type: "SET_DESC", desc: next })}
                documentId={`bug-edit-${state.editId}`}
                label="反馈描述"
                variant="compact"
                disabled={state.submitting}
              />
              <label className={styles.label} htmlFor="bug-edit-severity">
                严重程度
              </label>
              <select
                id="bug-edit-severity"
                aria-describedby="bug-edit-severity-help"
                value={state.severity}
                onChange={(e) => dispatch({ type: "SET_SEVERITY", severity: e.target.value })}
                className={styles.field}
              >
                <option value="low">低</option>
                <option value="medium">中</option>
                <option value="high">高</option>
                <option value="critical">严重</option>
              </select>
              <p
                id="bug-edit-severity-help"
                className="mt-1 text-xs leading-relaxed text-muted-foreground"
              >
                {BUG_SEVERITY_HELP}
              </p>
              <button
                type="submit"
                disabled={state.submitting || !state.title.trim() || !state.desc.trim()}
                className={cx(styles.primaryButton, styles.submitButton)}
              >
                {state.submitting ? "保存中..." : "保存修改"}
              </button>
            </form>
          )}

          {state.view === "detail" && state.loading && (
            <div className={styles.loadingState}>加载中...</div>
          )}

          {state.view === "detail" && !state.loading && state.loadError && (
            <div role="alert" className={styles.uploadError}>
              <div className={styles.uploadErrorText}>{state.loadError}</div>
              <div className={styles.inlineActions}>
                <button
                  type="button"
                  onClick={() => void loadDetail(state.bugId)}
                  className={styles.smallPrimaryButton}
                >
                  重试
                </button>
              </div>
            </div>
          )}

          {state.view === "detail" && state.detail && (
            <div className={styles.detail}>
              <div className={styles.detailHeader}>
                <span className={styles.detailTitle}>{state.detail.title}</span>
                <div className={styles.detailActions}>
                  <button
                    type="button"
                    disabled={state.deleting}
                    onClick={() => startEdit(state.detail!)}
                    className={styles.detailButton}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    disabled={state.deleting}
                    onClick={() => void handleDelete(state.detail!.id)}
                    className={cx(styles.detailButton, styles.dangerButton)}
                  >
                    {state.deleting ? "删除中..." : "删除"}
                  </button>
                </div>
              </div>
              <div className={styles.detailMeta}>
                <span className={cx(styles.severity, severityClassName[state.detail.severity])}>
                  {BUG_SEVERITY_LABELS[state.detail.severity] ?? state.detail.severity}
                </span>
                <span className={styles.badge}>
                  {statusLabel[state.detail.status] ?? state.detail.status}
                </span>
                {state.detail.reopen_count > 0 && (
                  <span
                    title={
                      state.detail.last_reopened_at
                        ? `最近重开：${new Date(state.detail.last_reopened_at).toLocaleString("zh-CN")}`
                        : undefined
                    }
                    className={cx(styles.badge, styles.reopenBadge)}
                  >
                    曾重开 {state.detail.reopen_count} 次
                  </span>
                )}
                <span className={styles.muted}>
                  {new Date(state.detail.created_at).toLocaleString("zh-CN")}
                </span>
              </div>
              <div className={styles.routeLine}>
                路由：<code className={styles.routeCode}>{state.detail.route}</code>
              </div>
              <div className={styles.sectionBlock}>
                <MarkdownBlock compact>{state.detail.description}</MarkdownBlock>
              </div>
              {state.detail.attachments?.length > 0 && (
                <div className={styles.sectionBlock}>
                  <div className={styles.sectionTitle}>
                    截图附件 ({state.detail.attachments.length})
                  </div>
                  <div className={styles.attachmentGrid}>
                    {state.detail.attachments.map((att) => (
                      <div key={att.storageKey}>
                        <button
                          type="button"
                          onClick={() => void downloads.download(att)}
                          disabled={downloads.pendingKeys.has(att.storageKey)}
                          className={cx(styles.attachmentItem, styles.attachmentDownload)}
                        >
                          <Icon name="image" size={12} />
                          <span className={styles.truncate}>{att.fileName}</span>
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
              {state.detail.resolution && (
                <div className={styles.resolution}>
                  <span className={styles.resolutionLabel}>处理结果：</span>
                  {state.detail.resolution}
                </div>
              )}
              <div className={styles.comments}>
                <div className={styles.sectionTitle}>评论 ({state.detail.comments.length})</div>
                {state.detail.comments.map((c) => (
                  <div key={c.id} className={styles.comment}>
                    <div className={styles.commentMeta}>
                      <span className={styles.commentAuthor}>{c.author_name || "未知"}</span>
                      {c.author_role && <span className={styles.roleBadge}>{c.author_role}</span>}
                      <span className={styles.commentTime}>
                        {new Date(c.created_at).toLocaleString("zh-CN")}
                      </span>
                    </div>
                    <MarkdownBlock compact>{c.body}</MarkdownBlock>
                  </div>
                ))}
                {state.detail.comments.length === 0 && (
                  <div className={styles.emptyComments}>暂无评论</div>
                )}

                <div className={styles.commentComposer}>
                  {["fixed", "wont_fix", "duplicate"].includes(state.detail.status) && (
                    <div className={styles.reopenNotice}>
                      ⚠ 当前状态为「{statusLabel[state.detail.status] ?? state.detail.status}
                      」，发送评论将自动重新打开此反馈
                    </div>
                  )}
                  <div>
                    <CompactMarkdownEditor
                      value={state.commentBody}
                      onChange={(next) => dispatch({ type: "DETAIL_SET_COMMENT_BODY", body: next })}
                      onSubmit={(next) => void handlePostComment(next)}
                      placeholder="写下你的回复 / 补充信息..."
                      documentId={`bug-comment-${state.detail.id}`}
                      label="反馈评论"
                      variant="compact"
                      disabled={state.postingComment}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void handlePostComment()}
                    disabled={state.postingComment || !state.commentBody.trim()}
                    className={styles.sendButton}
                  >
                    {state.postingComment ? "发送中..." : "发送"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </ScrollArea>
      </DrawerContent>
    </Drawer>
  );
}
