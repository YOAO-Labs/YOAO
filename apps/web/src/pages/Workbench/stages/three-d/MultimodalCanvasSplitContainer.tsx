import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { clsx } from "clsx";
import { useElementStyle } from "@/components/ui/useElementStyle";
import {
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  clampSplitRatio,
  getMultimodalActiveSurface,
  type MultimodalActiveSurface,
  type MultimodalCanvasView,
} from "../../state/useWorkbenchState";

export interface MultimodalCanvasSplitContainerProps {
  containerRef?: Ref<HTMLDivElement>;
  canvasView: MultimodalCanvasView;
  onSplitRatioChange: (ratio: number) => void;
  onFocusSurface: (surface: MultimodalActiveSurface) => void;
  threeDPane: ReactNode;
  camera2DPane: ReactNode | null;
  overlays?: ReactNode;
}

const KEYBOARD_STEP = 0.04;
const KEYBOARD_STEP_LARGE = 0.08;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

export function MultimodalCanvasSplitContainer({
  containerRef,
  canvasView,
  onSplitRatioChange,
  onFocusSurface,
  threeDPane,
  camera2DPane,
  overlays,
}: MultimodalCanvasSplitContainerProps) {
  const rootElRef = useRef<HTMLDivElement | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const setRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootElRef.current = node;
      assignRef(containerRef, node);
    },
    [containerRef],
  );

  const isSplit = canvasView.mode === "split";
  const isCamera2DMode = canvasView.mode === "camera-2d";
  const activeSurface = getMultimodalActiveSurface(canvasView);
  const splitRatio = isSplit ? clampSplitRatio(canvasView.splitRatio) : SPLIT_RATIO_DEFAULT;

  const threeDPaneStyle = useMemo<CSSProperties | undefined>(
    () => (isSplit ? { flexBasis: `${splitRatio * 100}%` } : undefined),
    [isSplit, splitRatio],
  );
  const threeDPaneRef = useElementStyle<HTMLDivElement>(threeDPaneStyle);

  const updateRatioFromClientX = useCallback(
    (clientX: number) => {
      if (!Number.isFinite(clientX)) return;
      const rect = rootElRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      onSplitRatioChange(clampSplitRatio((clientX - rect.left) / rect.width));
    },
    [onSplitRatioChange],
  );

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: globalThis.PointerEvent) => {
      if (
        dragPointerIdRef.current !== null &&
        typeof event.pointerId === "number" &&
        event.pointerId !== dragPointerIdRef.current
      ) {
        return;
      }
      updateRatioFromClientX(event.clientX);
    };
    const onEnd = (event: globalThis.PointerEvent) => {
      if (
        dragPointerIdRef.current !== null &&
        typeof event.pointerId === "number" &&
        event.pointerId !== dragPointerIdRef.current
      ) {
        return;
      }
      dragPointerIdRef.current = null;
      setDragging(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
  }, [dragging, updateRatioFromClientX]);

  useEffect(() => {
    if (!isSplit && dragging) {
      dragPointerIdRef.current = null;
      setDragging(false);
    }
  }, [dragging, isSplit]);

  const handleDividerPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (typeof event.button === "number" && event.button !== 0) return;
    event.preventDefault();
    dragPointerIdRef.current = typeof event.pointerId === "number" ? event.pointerId : null;
    setDragging(true);
    try {
      if (typeof event.pointerId === "number") {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }
    } catch {
      return;
    }
  }, []);

  const handleDividerPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!dragging) return;
      if (
        dragPointerIdRef.current !== null &&
        typeof event.pointerId === "number" &&
        event.pointerId !== dragPointerIdRef.current
      ) {
        return;
      }
      updateRatioFromClientX(event.clientX);
    },
    [dragging, updateRatioFromClientX],
  );

  const handleDividerPointerUp = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (
      dragPointerIdRef.current !== null &&
      typeof event.pointerId === "number" &&
      event.pointerId !== dragPointerIdRef.current
    ) {
      return;
    }
    dragPointerIdRef.current = null;
    setDragging(false);
    try {
      if (
        typeof event.pointerId === "number" &&
        event.currentTarget.hasPointerCapture?.(event.pointerId)
      ) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      return;
    }
  }, []);

  const handleDividerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? KEYBOARD_STEP_LARGE : KEYBOARD_STEP;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onSplitRatioChange(clampSplitRatio(splitRatio - step));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onSplitRatioChange(clampSplitRatio(splitRatio + step));
      } else if (event.key === "Home") {
        event.preventDefault();
        onSplitRatioChange(SPLIT_RATIO_MIN);
      } else if (event.key === "End") {
        event.preventDefault();
        onSplitRatioChange(SPLIT_RATIO_MAX);
      } else if (event.key === "Enter" || event.key === "0") {
        event.preventDefault();
        onSplitRatioChange(SPLIT_RATIO_DEFAULT);
      }
    },
    [onSplitRatioChange, splitRatio],
  );

  return (
    <div
      ref={setRootRef}
      data-testid="multimodal-canvas-split-container"
      data-canvas-mode={canvasView.mode}
      className={clsx(
        "relative flex-1 min-h-0 [--top-toolbar-height:48px]",
        isSplit && "flex flex-row overflow-hidden",
        dragging && "select-none",
      )}
    >
      <div
        key="pane-3d"
        ref={threeDPaneRef}
        data-testid="multimodal-split-pane-3d"
        data-surface-active={activeSurface === "3d" ? "true" : "false"}
        onPointerDownCapture={
          isSplit && activeSurface !== "3d" ? () => onFocusSurface("3d") : undefined
        }
        className={clsx(
          isSplit ? "relative h-full min-w-0 shrink-0 grow-0 overflow-hidden" : "absolute inset-0",
          isSplit &&
            (activeSurface === "3d"
              ? "border-t-2 border-t-primary"
              : "border-t-2 border-t-transparent"),
        )}
      >
        {threeDPane}
      </div>

      {isSplit && (
        <div
          key="divider"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整 3D 与 2D 分屏比例"
          aria-valuemin={Math.round(SPLIT_RATIO_MIN * 100)}
          aria-valuemax={Math.round(SPLIT_RATIO_MAX * 100)}
          aria-valuenow={Math.round(splitRatio * 100)}
          tabIndex={0}
          data-testid="multimodal-split-divider"
          title="拖拽调整分屏比例，双击重置"
          onPointerDown={handleDividerPointerDown}
          onPointerMove={handleDividerPointerMove}
          onPointerUp={handleDividerPointerUp}
          onPointerCancel={handleDividerPointerUp}
          onDoubleClick={() => onSplitRatioChange(SPLIT_RATIO_DEFAULT)}
          onKeyDown={handleDividerKeyDown}
          className={clsx(
            "group relative z-local-4 flex w-1.5 shrink-0 cursor-col-resize items-center justify-center bg-border transition-colors hover:bg-primary/60 focus-visible:bg-primary focus-visible:outline-none touch-none select-none",
            dragging && "bg-primary",
          )}
        >
          <span
            aria-hidden="true"
            className="h-8 w-0.5 rounded-full bg-muted-foreground/50 transition-colors group-hover:bg-primary-foreground"
          />
        </div>
      )}

      {camera2DPane !== null && (
        <div
          key="pane-2d"
          data-testid="multimodal-split-pane-2d"
          data-surface-active={activeSurface === "camera-2d" ? "true" : "false"}
          onPointerDownCapture={
            isSplit && activeSurface !== "camera-2d" ? () => onFocusSurface("camera-2d") : undefined
          }
          className={clsx(
            isSplit
              ? "relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background"
              : isCamera2DMode
                ? "absolute inset-0 z-local-2 flex flex-col bg-background"
                : "pointer-events-none invisible absolute inset-0 -z-10 flex flex-col bg-background",
            isSplit &&
              (activeSurface === "camera-2d"
                ? "border-t-2 border-t-primary"
                : "border-t-2 border-t-transparent"),
          )}
        >
          {camera2DPane}
        </div>
      )}

      {overlays}
    </div>
  );
}
