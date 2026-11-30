import { useEffect, useState } from "react";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio";

import { Button } from "@/components/ui/Button";
import type { VideoTrackGapMode } from "./VideoTrackComposeDialog";

function cn(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
}

const GAP_MODE_OPTIONS: { value: VideoTrackGapMode; label: string; hint: string }[] = [
  {
    value: "interpolate",
    label: "插值过渡",
    hint: "两段之间靠现有线性插值平滑过渡（gap 区视为可见）。",
  },
  {
    value: "outside",
    label: "标记消失",
    hint: "把两段之间的 gap 区标为消失（outside）后再合并。",
  },
];

export interface VideoTrackComposeDialogContentProps {
  open: boolean;
  onCancel: () => void;
  onSubmit: (gapMode: VideoTrackGapMode) => void;
}

export default function VideoTrackComposeDialogContent({
  open,
  onCancel,
  onSubmit,
}: VideoTrackComposeDialogContentProps) {
  const [gapMode, setGapMode] = useState<VideoTrackGapMode>("interpolate");

  useEffect(() => {
    if (open) setGapMode("interpolate");
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogBackdrop className="fixed inset-0 z-workbench-modal bg-black/40" />
      <DialogContent
        aria-label="跳连轨迹"
        data-testid="video-track-compose-dialog"
        className="fixed left-1/2 top-1/2 z-workbench-modal grid w-[360px] -translate-x-1/2 -translate-y-1/2 gap-3 rounded-[10px] border border-border bg-card p-4 shadow-lg outline-none"
      >
        <div className="flex items-center justify-between">
          <DialogTitle className="text-sm font-semibold">跳连两条轨迹</DialogTitle>
          <DialogClose
            aria-label="关闭"
            className="cursor-pointer border-0 bg-transparent text-sm text-muted-foreground"
          >
            ✕
          </DialogClose>
        </div>

        <fieldset className="m-0 border-0 p-0">
          <legend className="mb-2 p-0 text-xs text-muted-foreground">gap 填充模式</legend>
          <RadioGroup
            aria-label="gap 填充模式"
            value={gapMode}
            onValueChange={(next) => {
              if (next) setGapMode(next as VideoTrackGapMode);
            }}
            className="grid gap-2"
          >
            {GAP_MODE_OPTIONS.map((option) => (
              <Radio
                key={option.value}
                value={option.value}
                className={cn(
                  "flex cursor-pointer items-start gap-2 rounded-lg border bg-background px-2.5 py-2 text-left",
                  gapMode === option.value
                    ? "border-status-positive bg-status-positive-soft"
                    : "border-border",
                )}
              >
                <span className="mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-full border border-border data-checked:border-brand">
                  <RadioIndicator className="size-2 rounded-full bg-brand" />
                </span>
                <span className="grid gap-0.5">
                  <b className="text-sm text-foreground">{option.label}</b>
                  <span className="text-xs leading-[1.4] text-muted-foreground">{option.hint}</span>
                </span>
              </Radio>
            ))}
          </RadioGroup>
        </fieldset>

        <div className="flex justify-end gap-2">
          <DialogClose
            render={(props) => (
              <Button {...props} variant="ghost" size="sm">
                取消
              </Button>
            )}
          />
          <Button size="sm" onClick={() => onSubmit(gapMode)}>
            跳连
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
