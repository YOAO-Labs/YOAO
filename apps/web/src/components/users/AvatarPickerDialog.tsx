import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { byCell, createGridFocus, definePrimitive, selects, type GridCell } from "@ui-sdk/core";
import { createParts } from "@ui-sdk/react/primitive";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";
import { useAvatarPresets } from "@/hooks/useAvatarPresets";
import { presetAvatarUrl } from "@/utils/avatar";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/shadcn/ui/dialog";

type AvatarGridOptions = {
  rows?: number;
  cols?: number;
};

const avatarGridPrimitive = definePrimitive({
  name: "avatar-grid",
  options: {
    rows: "number",
    cols: "number",
  },
  state: (_options: AvatarGridOptions) => ({ active: null as GridCell | null }),
  api: (context) => ({
    grid: createGridFocus(context, {
      key: "active",
      rows: () => context.options().rows ?? 1,
      cols: () => context.options().cols ?? 8,
    }),
  }),
  slots: (slot) => ({
    root: slot({
      role: "grid",
      keys: { none: "Focus stays on cell buttons, whose keydown handles grid navigation." },
    }),
    cell: slot<{ id: string; row: number; col: number }>({
      props: { id: "string", row: "number", col: "number" },
      keys: [
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
        "mod+Home",
        "mod+End",
        "PageUp",
        "PageDown",
      ],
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
      bind: (el, { api, props }) => api.grid.bind(el, props),
    }),
  }),
  agent: { actions: [] },
});

const { Root: AvatarGridRoot, Cell: AvatarGridCell } = createParts(avatarGridPrimitive, {
  root: "div",
  cell: "button",
});

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentRef: string | null | undefined;
  pending?: boolean;
  onSelect: (ref: string) => void;
  onClear: () => void;
}

export function AvatarPickerDialog({
  open,
  onOpenChange,
  currentRef,
  pending,
  onSelect,
  onClear,
}: Props) {
  const presets = useAvatarPresets();
  const narrow = useMediaQuery("(max-width: 760px)");
  const cols = narrow ? 6 : 8;
  const items = presets.data?.items ?? [];
  const rows = Math.max(1, Math.ceil(items.length / cols));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle>选择内置头像</DialogTitle>
          <DialogDescription>
            像素小人素材来自 DiceBear Pixel Art（CC0 1.0，可自由使用）。选中后立即生效，可随时换回。
          </DialogDescription>
        </DialogHeader>

        {presets.isLoading && (
          <p className="py-6 text-center text-xs text-muted-foreground">头像目录加载中…</p>
        )}

        {presets.isError && (
          <p
            role="alert"
            className="rounded-md border border-status-danger/40 bg-status-danger-soft px-3 py-2 text-xs"
          >
            头像目录加载失败，请刷新后重试。
          </p>
        )}

        {presets.data && (
          <AvatarGridRoot
            render={<ScrollArea />}
            aria-label="内置头像列表"
            rows={rows}
            cols={cols}
            className="grid max-h-[46vh] grid-cols-8 gap-2 overflow-y-auto py-1 max-[760px]:grid-cols-6"
          >
            {items.map((item, index) => {
              const ref = `preset:${item.id}`;
              const selected = currentRef === ref;
              const row = Math.floor(index / cols);
              const col = index % cols;
              return (
                <AvatarGridCell
                  key={item.id}
                  id={item.id}
                  row={row}
                  col={col}
                  type="button"
                  title={item.label}
                  aria-label={item.label}
                  aria-pressed={selected}
                  disabled={pending}
                  onClick={() => onSelect(ref)}
                  className={cn(
                    "cursor-pointer rounded-full border border-border bg-muted p-0.5 transition-[box-shadow,border-color] duration-150",
                    "enabled:hover:border-strong",
                    selected && !pending && "border-foreground ring-2 ring-foreground",
                    pending && "cursor-not-allowed opacity-60",
                  )}
                >
                  <img
                    src={presetAvatarUrl(item.id)}
                    alt=""
                    aria-hidden="true"
                    width={48}
                    height={48}
                    loading="lazy"
                    className="size-full rounded-full"
                  />
                </AvatarGridCell>
              );
            })}
          </AvatarGridRoot>
        )}

        <DialogFooter>
          <button
            type="button"
            className="inline-flex h-(--sc-ctrl-h-md) w-auto cursor-pointer items-center rounded-md border border-border bg-card px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground disabled:cursor-not-allowed"
            disabled={pending || !currentRef}
            onClick={onClear}
          >
            恢复默认
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
