import { useEffect, useState } from "react";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";

import { Button } from "@/components/ui/Button";
import type { VideoPropagateDirection } from "../state/videoTrackCommands";
import { readDialogMemory, writeDialogMemory } from "../state/videoDialogMemory";
import type { VideoKeyframesPropagateSubmit } from "./VideoKeyframesPropagateDialog";

const COUNT_PRESETS = [1, 5, 10, 30] as const;

function cn(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
}

function validateKeyframesMemory(value: unknown): VideoKeyframesPropagateSubmit | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<VideoKeyframesPropagateSubmit>;
  const direction =
    raw.direction === "forward" || raw.direction === "backward" ? raw.direction : null;
  const count =
    typeof raw.count === "number" && Number.isFinite(raw.count) && raw.count > 0
      ? Math.floor(raw.count)
      : null;
  if (!direction || !count || typeof raw.overwrite !== "boolean") return null;
  return { direction, count, overwrite: raw.overwrite };
}

export interface VideoKeyframesPropagateDialogContentProps {
  open: boolean;
  frameIndex: number;
  userId?: string | null;
  samplingStep?: number;
  overwriteOverride?: boolean | null;
  onCancel: () => void;
  onSubmit: (payload: VideoKeyframesPropagateSubmit) => void;
}

export default function VideoKeyframesPropagateDialogContent({
  open,
  frameIndex,
  userId,
  samplingStep = 1,
  overwriteOverride = null,
  onCancel,
  onSubmit,
}: VideoKeyframesPropagateDialogContentProps) {
  const [direction, setDirection] = useState<VideoPropagateDirection>("forward");
  const [count, setCount] = useState<number>(10);
  const [overwrite, setOverwrite] = useState<boolean>(false);

  useEffect(() => {
    if (open) {
      const remembered = readDialogMemory(userId, "kfPropagate", validateKeyframesMemory);
      setDirection(remembered?.direction ?? "forward");
      setCount(remembered?.count ?? 10);
      setOverwrite(overwriteOverride ?? remembered?.overwrite ?? false);
    }
  }, [open, overwriteOverride, userId]);

  const grid = Math.max(1, Math.round(samplingStep));
  const dir = direction === "backward" ? -1 : 1;
  const sourceCount = count * grid;
  const target = Math.max(0, frameIndex + dir * sourceCount);
  const overwriteLocked = overwriteOverride !== null && overwriteOverride !== undefined;
  const effectiveOverwrite = overwriteLocked ? overwriteOverride === true : overwrite;

  const handleSubmit = () => {
    if (count <= 0) return;
    onSubmit({ direction, count: sourceCount, overwrite: effectiveOverwrite });
    if (!overwriteLocked) {
      writeDialogMemory(userId, "kfPropagate", { direction, count, overwrite });
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogBackdrop className="fixed inset-0 z-workbench-modal bg-black/40" />
      <DialogContent
        aria-label="复制到后续帧"
        data-testid="video-keyframes-propagate-dialog"
        className="fixed left-1/2 top-1/2 z-workbench-modal grid w-[340px] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-[10px] border border-border bg-card p-4 shadow-lg outline-none"
      >
        <div className="flex items-center justify-between">
          <DialogTitle className="text-sm font-semibold">复制框到后续帧</DialogTitle>
          <DialogClose
            aria-label="关闭"
            className="cursor-pointer border-0 bg-transparent text-sm text-muted-foreground"
          >
            ✕
          </DialogClose>
        </div>

        <div className="grid gap-1 text-xs text-muted-foreground">
          <span>方向</span>
          <SegmentedControl
            aria-label="复制方向"
            value={direction}
            onValueChange={(next) => {
              if (next) setDirection(next as VideoPropagateDirection);
            }}
            className="grid auto-cols-fr grid-flow-col gap-1"
          >
            {(["forward", "backward"] as VideoPropagateDirection[]).map((d) => (
              <SegmentedControlItem
                key={d}
                value={d}
                data-testid={`keyframes-direction-${d}`}
                title={
                  d === "forward"
                    ? "向后: 复制框到更晚 (时间轴更右) 的帧"
                    : "向前: 复制框到更早 (时间轴更左) 的帧"
                }
                className={cn(
                  "cursor-pointer whitespace-nowrap rounded-md border py-1.5 text-xs text-foreground",
                  direction === d
                    ? "border-strong bg-selected shadow-[inset_0_-2px_0_var(--sc-foreground)]"
                    : "border-border bg-background",
                )}
              >
                {d === "forward" ? "更晚帧 →" : "← 更早帧"}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>

        <label className="grid gap-1 text-xs text-muted-foreground">
          {grid > 1 ? "格数" : "帧数"}
          <div className="grid auto-cols-fr grid-flow-col gap-1">
            {COUNT_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                aria-pressed={count === preset}
                onClick={() => setCount(preset)}
                className={cn(
                  "cursor-pointer rounded-md border py-1.5 text-xs text-foreground",
                  count === preset
                    ? "border-strong bg-selected shadow-[inset_0_-2px_0_var(--sc-foreground)]"
                    : "border-border bg-background",
                )}
              >
                {preset}
              </button>
            ))}
          </div>
          <input
            type="number"
            min={1}
            value={count}
            onChange={(e) => setCount(Math.max(1, Math.floor(Number(e.target.value) || 0)))}
            className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
          />
          <span className={cn("mono", "text-xs text-muted-foreground")}>
            {grid > 1 ? (
              <>
                G{Math.round(frameIndex / grid)} → G{Math.round(target / grid)} (F
                {frameIndex} → F{target})
              </>
            ) : (
              <>
                F{frameIndex} → F{target}
              </>
            )}
          </span>
        </label>

        <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
          <input
            type="checkbox"
            checked={effectiveOverwrite}
            disabled={overwriteLocked}
            onChange={(e) => setOverwrite(e.target.checked)}
          />
          {overwriteLocked ? "覆盖目标帧已有关键帧（项目锁定）" : "覆盖目标帧已有关键帧"}
        </label>

        <div className="flex justify-end gap-2">
          <DialogClose
            render={(props) => (
              <Button {...props} variant="ghost" size="sm">
                取消
              </Button>
            )}
          />
          <Button size="sm" onClick={handleSubmit} disabled={count <= 0}>
            复制
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
