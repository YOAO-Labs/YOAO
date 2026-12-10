import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Popover, PopoverContent, PopoverTitle } from "@ui-sdk/react/popover";
import { tasksApi } from "@/api/tasks";
import { useFrameNeighbors } from "@/hooks/useFrameNeighbors";
import { Button } from "@/components/ui/Button";
import { useCameraOriginalImage } from "./useCameraOriginalImage";
import { useNeighborFrameThumbs } from "./useNeighborFrameThumbs";
import type { FramePickerMode } from "./FramePicker";

const POPOVER =
  "z-workbench-modal flex w-[280px] max-w-[90vw] flex-col gap-2.5 rounded-lg border border-border bg-card p-3 text-sm text-foreground shadow-lg outline-none";
const TITLE = "text-sm font-semibold text-foreground";
const HINT = "text-xs text-muted-foreground";
const FILMSTRIP = "flex gap-1.5 overflow-x-auto pb-1";
const THUMB =
  "flex shrink-0 cursor-pointer flex-col items-center gap-0.5 rounded-md border border-border bg-background p-0.5 hover:border-foreground/20 hover:bg-muted";
const THUMB_ACTIVE = "border-strong! bg-selected! shadow-[inset_0_-2px_0_var(--sc-foreground)]";
const THUMB_CURRENT = "font-semibold text-foreground";
const THUMB_IMG = "block h-10 w-14 rounded object-cover";
const THUMB_PLACEHOLDER =
  "flex h-10 w-14 items-center justify-center rounded bg-muted text-muted-foreground";
const THUMB_NUM = "text-xs text-muted-foreground";
const STEPS = "flex gap-1.5";
const CHIP =
  "flex-1 cursor-pointer appearance-none rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground hover:border-foreground/20 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";
const LABEL = "flex items-center gap-2 text-sm text-muted-foreground";
const INPUT =
  "flex-1 appearance-none rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const FEEDBACK = "min-h-4 text-sm";
const OK = "text-status-positive";
const WARN = "text-status-caution";
const ACTIONS = "flex justify-end gap-2";

export interface FramePickerContentProps {
  taskId: string;
  frameIndex: number | null;
  sceneTotalFrames: number | null;
  mode: FramePickerMode;
  anchor: { left: number; top: number };
  onConfirm: (resolved: { targetTaskId: string; targetFrame: number }) => void;
  onCancel: () => void;
  pushToast: (t: { msg: string; kind?: "success" | "warning" | "error" | "" }) => void;
}

export default function FramePickerContent({
  taskId,
  frameIndex,
  sceneTotalFrames,
  mode,
  anchor,
  onConfirm,
  onCancel,
  pushToast,
}: FramePickerContentProps) {
  const { data: neighbors } = useFrameNeighbors(taskId, 20);
  const taskByFrame = useMemo(() => {
    const m = new Map<number, string>();
    for (const n of [...(neighbors?.prev ?? []), ...(neighbors?.next ?? [])])
      m.set(n.frame_index, n.task_id);
    return m;
  }, [neighbors]);

  const thumbs = useNeighborFrameThumbs(taskId, frameIndex, 5, true);

  const maxFrame = sceneTotalFrames != null ? sceneTotalFrames - 1 : null;
  const suggested = frameIndex != null ? Math.min(frameIndex + 5, maxFrame ?? frameIndex + 5) : 0;
  const [raw, setRaw] = useState(String(suggested));
  const target = raw === "" ? null : Number(raw);
  const targetValid =
    target != null &&
    Number.isInteger(target) &&
    target >= 0 &&
    (maxFrame == null || target <= maxFrame);
  const localTaskId = targetValid ? (taskByFrame.get(target) ?? null) : null;
  const needsRemoteLookup = targetValid && target !== frameIndex && localTaskId === null;
  const remoteFrameQuery = useQuery({
    queryKey: ["frame-picker-resolve", taskId, target],
    queryFn: ({ signal }) => tasksApi.getSceneTimeline(taskId, target!, target!, null, { signal }),
    enabled: needsRemoteLookup,
    staleTime: 60_000,
  });
  const resolvedTaskId = useMemo(() => {
    if (localTaskId) return localTaskId;
    if (!needsRemoteLookup || !remoteFrameQuery.data?.frames) return null;
    const match = remoteFrameQuery.data.frames.find(
      (frame) => frame.frame_index === target && frame.state === "available" && frame.task_id,
    );
    return match?.task_id ?? null;
  }, [localTaskId, needsRemoteLookup, remoteFrameQuery.data?.frames, target]);
  const reachable = targetValid && target !== frameIndex && resolvedTaskId !== null;

  const pointAnchor = useMemo(() => ({ x: anchor.left, y: anchor.top }), [anchor.left, anchor.top]);

  const stepTo = (frame: number) => {
    const clamped = maxFrame != null ? Math.min(maxFrame, Math.max(0, frame)) : Math.max(0, frame);
    setRaw(String(clamped));
  };

  const confirm = () => {
    if (target == null || !Number.isInteger(target)) {
      pushToast({ msg: "请填写目标帧号", kind: "" });
      return;
    }
    if (target === frameIndex) {
      pushToast({ msg: "目标帧不能是当前帧", kind: "" });
      return;
    }
    if (target < 0 || (maxFrame != null && target > maxFrame)) {
      pushToast({ msg: `目标帧超出范围 (0–${maxFrame ?? "?"})`, kind: "" });
      return;
    }
    if (needsRemoteLookup && remoteFrameQuery.isFetching) {
      pushToast({ msg: "正在定位目标帧，请稍候…", kind: "" });
      return;
    }
    if (!resolvedTaskId) {
      pushToast({ msg: `第 ${target} 帧缺失或不可访问`, kind: "warning" });
      return;
    }
    onConfirm({ targetTaskId: resolvedTaskId, targetFrame: target });
  };

  return (
    <Popover
      open
      modal={false}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <PopoverContent
        anchor={pointAnchor}
        align="start"
        side="bottom"
        collisionPadding={8}
        className={POPOVER}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <PopoverTitle className={TITLE}>
          {mode === "propagate" ? "延续到指定帧" : "插值填充到指定帧"}
        </PopoverTitle>
        <div className={HINT}>
          当前 第 {frameIndex ?? "?"} / {sceneTotalFrames ?? "?"} 帧
        </div>
        {thumbs.some((t) => t.imageUrl) && (
          <ScrollArea className={FILMSTRIP}>
            {thumbs.map((t) => (
              <button
                key={t.frameIndex}
                type="button"
                className={[
                  THUMB,
                  t.frameIndex === target ? THUMB_ACTIVE : "",
                  t.isCurrent ? THUMB_CURRENT : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                title={`第 ${t.frameIndex} 帧${t.isCurrent ? " · 当前" : ""}`}
                onClick={() => setRaw(String(t.frameIndex))}
              >
                {t.imageUrl ? (
                  <CameraThumbnail source={t.imageUrl} frameIndex={t.frameIndex} />
                ) : (
                  <span className={THUMB_PLACEHOLDER}>—</span>
                )}
                <span className={THUMB_NUM}>{t.frameIndex}</span>
              </button>
            ))}
          </ScrollArea>
        )}
        <div className={STEPS}>
          <button
            type="button"
            className={CHIP}
            disabled={frameIndex == null}
            onClick={() => stepTo(0)}
          >
            首帧
          </button>
          <button
            type="button"
            className={CHIP}
            disabled={frameIndex == null}
            onClick={() => frameIndex != null && stepTo(frameIndex - 10)}
          >
            -10
          </button>
          <button
            type="button"
            className={CHIP}
            disabled={frameIndex == null}
            onClick={() => frameIndex != null && stepTo(frameIndex + 5)}
          >
            +5
          </button>
          <button
            type="button"
            className={CHIP}
            disabled={frameIndex == null}
            onClick={() => frameIndex != null && stepTo(frameIndex + 10)}
          >
            +10
          </button>
          <button
            type="button"
            className={CHIP}
            disabled={maxFrame == null}
            onClick={() => maxFrame != null && stepTo(maxFrame)}
          >
            末帧
          </button>
        </div>
        <label className={LABEL}>
          目标帧
          <input
            type="number"
            className={INPUT}
            min={0}
            max={maxFrame ?? undefined}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") confirm();
            }}
          />
        </label>
        <div className={FEEDBACK}>
          {target == null || !Number.isInteger(target) ? (
            <span className={HINT}>输入或步进选择场景内任意目标帧</span>
          ) : target === frameIndex ? (
            <span className={WARN}>目标帧不能与当前帧相同</span>
          ) : !targetValid ? (
            <span className={WARN}>目标帧超出场景范围 (0–{maxFrame ?? "?"})</span>
          ) : needsRemoteLookup && remoteFrameQuery.isFetching ? (
            <span className={HINT}>正在定位第 {target} 帧…</span>
          ) : reachable ? (
            <span className={OK}>
              → 第 {target} / {sceneTotalFrames} 帧 · 可达
            </span>
          ) : (
            <span className={WARN}>第 {target} 帧缺失或不可访问</span>
          )}
        </div>
        <div className={ACTIONS}>
          <Button variant="ghost" size="sm" onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" size="sm" disabled={!reachable} onClick={confirm}>
            {mode === "propagate" ? "延续到此帧" : "插值填充"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function CameraThumbnail({ source, frameIndex }: { source: string; frameIndex: number }) {
  const { url } = useCameraOriginalImage(source);
  return url ? (
    <img src={url} alt={`第 ${frameIndex} 帧`} className={THUMB_IMG} loading="lazy" />
  ) : (
    <span className={THUMB_PLACEHOLDER}>—</span>
  );
}
