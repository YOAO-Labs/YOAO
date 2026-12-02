import { useEffect, useRef, type CSSProperties } from "react";
import { byCell, createGridFocus, definePrimitive, selects, type GridCell } from "@ui-sdk/core";
import { createParts } from "@ui-sdk/react/primitive";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { TRACK_COLOR_PALETTE } from "./colors";

const COLS = 4;

type SwatchGridOptions = {
  rows?: number;
  cols?: number;
};

const swatchGridPrimitive = definePrimitive({
  name: "track-color-grid",
  options: {
    rows: "number",
    cols: "number",
  },
  state: (_options: SwatchGridOptions) => ({ active: null as GridCell | null }),
  api: (context) => ({
    grid: createGridFocus(context, {
      key: "active",
      rows: () => context.options().rows ?? 1,
      cols: () => context.options().cols ?? COLS,
    }),
  }),
  slots: (slot) => ({
    root: slot({
      role: "grid",
      keys: { none: "Focus stays on swatch buttons, whose keydown handles grid navigation." },
    }),
    cell: slot<{ id: string; row: number; col: number }>({
      props: { id: "string", row: "number", col: "number" },
      keys: ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"],
      selects: selects({ active: byCell }),
      attrs: (state, { props, api }) => ({
        tabindex: api.grid.tabIndex(state, props),
      }),
      on: {
        keydown: (event, { api }) => {
          api.grid.keydown(event);
        },
        pointerdown: (event, { api, props }) => {
          api.grid.focus(props, { reason: "item-press", event });
        },
      },
    }),
  }),
});

const { Root: SwatchGrid, Cell: SwatchCell } = createParts(swatchGridPrimitive, {
  root: "div",
  cell: "button",
});

export interface VideoTrackColorPickerProps {
  currentColor: string;
  hasOverride: boolean;
  onPick: (color: string) => void;
  onReset: () => void;
  onClose: () => void;
}

function SwatchButton({
  id,
  row,
  col,
  color,
  label,
  active,
  onPick,
}: {
  id: string;
  row: number;
  col: number;
  color: string;
  label: string;
  active: boolean;
  onPick: (color: string) => void;
}) {
  const ref = useElementStyle<HTMLButtonElement>({ backgroundColor: color } as CSSProperties);
  return (
    <SwatchCell
      ref={ref}
      id={id}
      row={row}
      col={col}
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={`h-[18px] w-[18px] cursor-pointer rounded border p-0 hover:border-foreground/20 ${active ? "border-foreground shadow-[0_0_0_1px_var(--sc-foreground)]" : "border-border"}`}
      onClick={(e) => {
        e.stopPropagation();
        onPick(color);
      }}
    />
  );
}

export default function VideoTrackColorPickerContent({
  currentColor,
  hasOverride,
  onPick,
  onReset,
  onClose,
}: VideoTrackColorPickerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const rows = Math.max(1, Math.ceil(TRACK_COLOR_PALETTE.length / COLS));

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  return (
    <div
      ref={rootRef}
      className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-1.5 shadow-lg"
      role="dialog"
      aria-label="选择轨迹颜色"
    >
      <SwatchGrid
        rows={rows}
        cols={COLS}
        aria-label="轨迹颜色色板"
        className="grid grid-cols-4 gap-1"
      >
        {TRACK_COLOR_PALETTE.map((entry, idx) => (
          <SwatchButton
            key={entry.value}
            id={entry.value}
            row={Math.floor(idx / COLS)}
            col={idx % COLS}
            color={entry.value}
            label={entry.label}
            active={entry.value === currentColor}
            onPick={onPick}
          />
        ))}
      </SwatchGrid>
      {hasOverride ? (
        <button
          type="button"
          className="cursor-pointer rounded border border-border bg-transparent px-1.5 py-0.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={(e) => {
            e.stopPropagation();
            onReset();
          }}
        >
          恢复默认
        </button>
      ) : null}
    </div>
  );
}
