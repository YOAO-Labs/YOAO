import { CopyableError } from "@/components/ui/CopyableError";
import { useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useCreateFeedback } from "@/hooks/useFeedbacks";
import type { FeedbackSeverity, ListFeedbacksParams } from "@/api/feedbacks";
import type { IssuePinAnchor } from "../state/useIssuePins";
import { validIssueFrameRange } from "../state/videoIssueContext";
import { issueObjectLabel } from "../stage/issuePinVisuals";

const FIELD_BASE =
  "appearance-none rounded border border-border bg-muted px-2 py-1.5 text-xs text-foreground [font:inherit] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

const SEVERITY_TEXT: Record<FeedbackSeverity, string> = {
  info: "text-status-info-alt",
  warn: "text-status-caution",
  blocker: "text-status-danger",
};

function cn(...xs: Array<string | false | null | undefined>): string {
  return xs.filter(Boolean).join(" ");
}

export interface IssueCreateDialogProps {
  open: boolean;
  projectId: string;
  taskId: string;
  listParams: ListFeedbacksParams;
  prefilledAnchor?: IssuePinAnchor | null;
  anchorMode?: "pixel" | "task";
  onClose: () => void;
}

function locationSummary(anchor: IssuePinAnchor): string {
  const position = `画布位置 x ${anchor.x.toFixed(3)} · y ${anchor.y.toFixed(3)}`;
  const frame = typeof anchor.frame === "number" ? ` · 源帧 F ${anchor.frame}` : "";
  const object = anchor.annotationId
    ? ` · 对象 ${issueObjectLabel(anchor.annotationId, anchor.annotationLabel)}`
    : "";
  return `${position}${frame}${object}`;
}

function clearObjectAssociation(anchor: IssuePinAnchor): IssuePinAnchor {
  const cleared = { ...anchor };
  delete cleared.annotationId;
  delete cleared.annotationLabel;
  if (cleared.videoContext) {
    const context = { ...cleared.videoContext };
    delete context.track_id;
    delete context.annotation_version;
    cleared.videoContext = context;
  }
  return cleared;
}

export default function IssueCreateDialogContent({
  open,
  projectId,
  taskId,
  listParams,
  prefilledAnchor,
  anchorMode,
  onClose,
}: IssueCreateDialogProps) {
  const [snapshot] = useState(() => {
    const mode = anchorMode ?? (prefilledAnchor ? "pixel" : "task");
    return {
      projectId,
      taskId,
      listParams: { ...listParams },
      anchor: mode === "pixel" && prefilledAnchor ? structuredClone(prefilledAnchor) : null,
      anchorMode: mode,
    } as const;
  });
  const [objectCleared, setObjectCleared] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [severity, setSeverity] = useState<FeedbackSeverity>("warn");
  const [rangeEnabled, setRangeEnabled] = useState(false);
  const [rangeFrom, setRangeFrom] = useState(() => String(snapshot.anchor?.frame ?? 0));
  const [rangeTo, setRangeTo] = useState(() => String(snapshot.anchor?.frame ?? 0));
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const createMut = useCreateFeedback(snapshot.listParams);
  const mountedRef = useRef(true);
  const closedRef = useRef(false);
  const requestRef = useRef<object | null>(null);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current = null;
    };
  }, []);

  const pixelMode = snapshot.anchorMode === "pixel";
  const anchor =
    snapshot.anchor && objectCleared ? clearObjectAssociation(snapshot.anchor) : snapshot.anchor;
  const hasValidPixel =
    !!anchor &&
    Number.isFinite(anchor.x) &&
    Number.isFinite(anchor.y) &&
    anchor.x >= 0 &&
    anchor.x <= 1 &&
    anchor.y >= 0 &&
    anchor.y <= 1;
  const pixelInvalid = pixelMode && !hasValidPixel;
  const frame = anchor?.frame;
  const videoContext = anchor?.videoContext;
  const rangeInvalid =
    pixelMode &&
    !!videoContext &&
    rangeEnabled &&
    (frame === undefined || !validIssueFrameRange(rangeFrom, rangeTo, frame, anchor?.maxFrame));

  const canSubmit =
    body.trim().length > 0 && !pixelInvalid && !rangeInvalid && !submitting && !createMut.isPending;

  const handleClose = () => {
    closedRef.current = true;
    requestRef.current = null;
    onClose();
  };

  const handleSubmit = () => {
    if (!canSubmit || closedRef.current || requestRef.current) return;
    const request = {};
    requestRef.current = request;
    setSubmitting(true);
    setSubmitError(null);
    createMut.mutate(
      {
        kind: "issue",
        anchor_type: pixelMode ? "pixel" : "task",
        project_id: snapshot.projectId,
        task_id: snapshot.taskId,
        ...(pixelMode && anchor?.annotationId ? { annotation_id: anchor.annotationId } : {}),
        anchor_position: pixelMode
          ? {
              x: anchor!.x,
              y: anchor!.y,
              ...(frame !== undefined ? { frame } : {}),
              ...(videoContext && frame !== undefined
                ? {
                    video_context: {
                      ...videoContext,
                      ...(rangeEnabled
                        ? {
                            frame_range: {
                              from_frame: Number(rangeFrom),
                              to_frame: Number(rangeTo),
                            },
                          }
                        : {}),
                    },
                  }
                : {}),
            }
          : null,
        severity,
        title: title.trim() || null,
        body: body.trim(),
      },
      {
        onSuccess: () => {
          if (!mountedRef.current || closedRef.current || requestRef.current !== request) return;
          requestRef.current = null;
          setSubmitting(false);
          setTitle("");
          setBody("");
          handleClose();
        },
        onError: (error) => {
          if (!mountedRef.current || closedRef.current || requestRef.current !== request) return;
          requestRef.current = null;
          setSubmitting(false);
          setSubmitError(error instanceof Error ? error.message : "创建失败，请重试");
        },
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        const ev = details.event as KeyboardEvent | undefined;
        if (details.reason === "escape-key" && ev?.isComposing) {
          details.cancel();
          return;
        }
        handleClose();
      }}
    >
      <DialogBackdrop className="fixed inset-0 z-workbench-modal bg-black/40" />
      <DialogContent
        aria-label="标记问题"
        data-workbench-issue-create
        data-state="open"
        className="fixed left-1/2 top-1/2 z-workbench-modal flex max-h-[88vh] w-[min(480px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-auto rounded-lg border border-border bg-card p-4 shadow-xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-border pb-2">
          <DialogTitle className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Icon name="flag" size={14} /> 标记问题
            <span aria-hidden="true">(Issue)</span>
          </DialogTitle>
          <DialogClose
            render={(props) => (
              <Button {...props} variant="ghost" size="sm" title="关闭" aria-label="关闭">
                <Icon name="x" size={12} />
              </Button>
            )}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-xs text-muted-foreground">标题（可选）</label>
          <input
            aria-label="问题标题"
            className={FIELD_BASE}
            value={title}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setTitle(e.target.value)}
            placeholder="一句话概括"
            maxLength={500}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">严重度</span>
          <SegmentedControl
            aria-label="严重度"
            value={severity}
            onValueChange={(next) => {
              if (next) setSeverity(next as FeedbackSeverity);
            }}
            className="flex gap-1.5"
          >
            {(["info", "warn", "blocker"] as const).map((s) => (
              <SegmentedControlItem
                key={s}
                value={s}
                className={cn(
                  "cursor-pointer appearance-none rounded-xl border px-2.5 py-1 text-xs [font:inherit]",
                  severity === s
                    ? "border-strong bg-selected text-foreground shadow-[inset_0_-2px_0_var(--sc-foreground)]"
                    : cn("border-border bg-muted", SEVERITY_TEXT[s]),
                )}
                data-severity={s}
              >
                {s === "info" ? "提示" : s === "warn" ? "警告" : "阻断"}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-xs text-muted-foreground">
            详情 <span className="text-status-danger">*</span>
          </label>
          <textarea
            aria-label="问题详情"
            className={cn(FIELD_BASE, "min-h-[60px] resize-y")}
            value={body}
            onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setBody(e.target.value)}
            placeholder="描述问题位置 / 现象 / 期望行为"
            rows={4}
          />
        </div>

        {pixelMode ? (
          <div className="flex flex-col gap-1.5" data-testid="issue-create-pixel-scope">
            <span className="text-xs text-muted-foreground">已确认的画布位置（不可编辑）</span>
            {anchor ? (
              <>
                <span
                  className="rounded border border-border bg-muted px-2 py-1.5 text-xs text-foreground"
                  data-testid="issue-create-location-summary"
                >
                  {locationSummary(anchor)}
                </span>
                {anchor.annotationId && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setObjectCleared(true)}
                    data-testid="issue-clear-object"
                    aria-label="清除对象关联"
                  >
                    清除对象关联
                  </Button>
                )}
              </>
            ) : (
              <span className="text-xs text-status-danger" role="alert">
                尚未确认画布点，请关闭后使用「在画布选点」。
              </span>
            )}
            {pixelInvalid && anchor && (
              <span className="text-xs text-status-danger" role="alert">
                画布位置无效，请重新在画布确认一个点。
              </span>
            )}
            {pixelMode && frame !== undefined && (
              <span className="text-xs text-muted-foreground" data-testid="issue-create-frame">
                源帧 F {frame}
              </span>
            )}
          </div>
        ) : (
          <p className="m-0 text-xs text-muted-foreground" data-testid="issue-create-task-scope">
            任务问题不绑定画布位置；需要定位具体点时，请关闭表单后选择「在画布选点」。
          </p>
        )}

        {pixelMode && videoContext && frame !== undefined && (
          <div className="flex flex-col gap-2 text-xs">
            <span data-testid="issue-context-object" className="text-muted-foreground">
              {anchor?.annotationId
                ? `对象：${issueObjectLabel(anchor.annotationId, anchor.annotationLabel)}${videoContext.annotation_version ? ` · 版本 ${videoContext.annotation_version}` : ""}`
                : "未关联对象"}{" "}
              · 已记录画布视图和时间窗
            </span>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={rangeEnabled}
                data-testid="issue-frame-range-enabled"
                onChange={(event) => setRangeEnabled(event.target.checked)}
              />
              记录源帧范围
            </label>
            {rangeEnabled && (
              <div className="flex items-center gap-2">
                <input
                  className={cn(FIELD_BASE, "min-w-0 flex-1")}
                  type="number"
                  step="1"
                  min="0"
                  max={anchor?.maxFrame}
                  aria-label="起始源帧"
                  data-testid="issue-frame-range-from"
                  value={rangeFrom}
                  onChange={(event) => setRangeFrom(event.target.value)}
                />
                <span>至</span>
                <input
                  className={cn(FIELD_BASE, "min-w-0 flex-1")}
                  type="number"
                  step="1"
                  min="0"
                  max={anchor?.maxFrame}
                  aria-label="结束源帧"
                  data-testid="issue-frame-range-to"
                  value={rangeTo}
                  onChange={(event) => setRangeTo(event.target.value)}
                />
              </div>
            )}
            {rangeInvalid && (
              <span className="text-status-danger" role="alert">
                范围须为视频内的源帧整数闭区间，且包含 F {frame}。
              </span>
            )}
          </div>
        )}

        {submitError && (
          <p className="m-0 text-xs text-status-danger" role="alert">
            <CopyableError message={submitError} />
          </p>
        )}

        <div className="flex justify-end gap-2 border-t border-border pt-2.5">
          <DialogClose
            render={(props) => (
              <Button {...props} variant="ghost" size="sm">
                取消
              </Button>
            )}
          />
          <Button size="sm" disabled={!canSubmit} onClick={handleSubmit}>
            {submitting || createMut.isPending ? "提交中…" : "提交"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
