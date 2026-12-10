import { useId, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Label } from "@/components/shadcn/ui/label";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { DecisionCommentPresets } from "@/components/ui/DecisionCommentPresets";
import type { DecisionFormProps } from "@/components/ui/decisionDialog";
import {
  REJECT_REASON_TYPE_LABELS,
  REJECT_REASON_TYPE_ORDER,
  type RejectPayload,
  type RejectReasonOptions,
  type RejectReasonType,
} from "../rejectReasonTypes";

const PRESETS = [
  "边缘漏标",
  "重叠遮挡未拆分",
  "目标类别错误",
  "位置与边界不准",
  "背景噪点误检",
  "截断漏标",
];

type RejectReasonDialogProps = DecisionFormProps<RejectPayload> & RejectReasonOptions;

export default function RejectReasonDialog({
  count,
  skipReasonHint,
  open,
  onDecide,
  onClosed,
}: RejectReasonDialogProps) {
  const [reasonType, setReasonType] = useState<RejectReasonType | null>(null);
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);
  const [note, setNote] = useState(skipReasonHint ? `标注员跳过：${skipReasonHint}` : "");
  const group = useRef<HTMLFieldSetElement>(null);
  const composing = useRef(false);
  const groupName = useId();
  const errorId = useId();
  const noteId = useId();

  const reasonMissing = attemptedSubmit && !reasonType;
  const isComposing = (event?: Event | null) =>
    composing.current ||
    (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229));

  const submit = (keepOpen?: () => void) => {
    if (!reasonType) {
      keepOpen?.();
      setAttemptedSubmit(true);
      group.current?.querySelector("input")?.focus();
      return;
    }
    onDecide({ reason_type: reasonType, reason: note.trim() || undefined });
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "escape-key") {
          details.event?.stopPropagation();
          if (isComposing(details.event)) {
            details.cancel();
            return;
          }
        }
        if (details.returnValue === "confirm") submit(details.cancel);
        else onDecide(null);
      }}
      onDismissAttempt={({ reason }) => {
        if (reason === "outside-press") onDecide(null);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
    >
      <AlertDialogContent
        initialFocus='input[type="radio"]'
        className="border-border bg-card"
        onKeyDownCapture={(event) => {
          if (!open || event.defaultPrevented) return;
          if (event.key === "Escape") {
            event.stopPropagation();
            if (!isComposing(event.nativeEvent)) {
              event.preventDefault();
              onDecide(null);
            }
            return;
          }
          if (isComposing(event.nativeEvent) || event.altKey || event.shiftKey) return;
          if (event.ctrlKey || event.metaKey) {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) submit();
            }
            return;
          }
          if (event.target instanceof HTMLTextAreaElement || !/^[1-4]$/.test(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          const radio = group.current?.querySelector<HTMLInputElement>(
            `input[aria-keyshortcuts="${event.key}"]`,
          );
          radio?.focus();
          radio?.click();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>退回原因（{count} 个任务）</AlertDialogTitle>
          <AlertDialogDescription>
            {skipReasonHint
              ? `标注员跳过：${skipReasonHint}。退回后会重新派给其他标注员；如果确实没有可标注目标，建议选择「通过」。`
              : "选择退回原因，让标注员知道需要修改什么。"}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <fieldset ref={group} aria-describedby={reasonMissing ? errorId : undefined}>
          <legend className="mb-2 text-sm font-medium">原因类型</legend>
          <div className="flex flex-wrap gap-2">
            {REJECT_REASON_TYPE_ORDER.map((type, index) => (
              <label
                key={type}
                className="sc-press inline-flex h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-(--sc-ctrl-gap-sm) rounded-full border border-border px-(--sc-ctrl-px-sm) text-sm leading-none has-checked:border-strong has-checked:bg-selected has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring"
              >
                <input
                  type="radio"
                  name={groupName}
                  value={type}
                  required
                  checked={reasonType === type}
                  aria-invalid={reasonMissing || undefined}
                  aria-keyshortcuts={String(index + 1)}
                  className="m-0 size-3.5 shrink-0 accent-primary"
                  onChange={() => setReasonType(type)}
                />
                {REJECT_REASON_TYPE_LABELS[type]}
                <kbd
                  aria-hidden="true"
                  className="font-sans text-xs leading-none tabular-nums text-muted-foreground"
                >
                  {index + 1}
                </kbd>
              </label>
            ))}
          </div>
          {reasonMissing && (
            <p id={errorId} role="alert" className="mt-1 text-xs text-status-danger">
              请选择退回原因
            </p>
          )}
        </fieldset>
        <div className="grid gap-2">
          <Label htmlFor={noteId}>补充说明（可选）</Label>
          <Textarea
            id={noteId}
            value={note}
            placeholder="例如：第 12 帧右侧的车辆漏标"
            onChange={(event) => setNote(event.target.value)}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
          />
          <DecisionCommentPresets presets={PRESETS} value={note} onChange={setNote} />
        </div>
        <p className="text-xs text-muted-foreground">
          在说明框外按 1–4 选原因，按 Ctrl/⌘ + Enter 确认退回。
        </p>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            variant="outline"
            className="border-status-danger/30 text-status-danger enabled:hover:bg-status-danger-soft"
            data-agent-confirm={`退回 ${count} 个任务`}
            aria-keyshortcuts="Control+Enter Meta+Enter"
          >
            确认退回
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
