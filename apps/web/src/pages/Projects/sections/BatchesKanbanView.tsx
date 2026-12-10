import { useMemo, useState } from "react";
import { Ellipsis } from "lucide-react";
import {
  createTransfer,
  definePrimitive,
  type TransferDraft,
  type TransferLists,
} from "@ui-sdk/core";
import { createParts } from "@ui-sdk/react/primitive";
import type { BatchResponse } from "@/api/batches";
import { Button } from "@/components/shadcn/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { AssigneeAvatarStack } from "@/components/ui/AssigneeAvatarStack";
import { Badge } from "@/components/ui/Badge";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { useToastStore } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import { BATCH_STATUS_LIST } from "./batchWorkflow";

const COLUMN_ORDER = BATCH_STATUS_LIST.map((c) => c.id);
const COLUMN_LABELS = new Map<string, string>(BATCH_STATUS_LIST.map((c) => [c.id, c.label]));

const VALID_TRANSITIONS: Record<string, string[]> = {
  draft: ["active"],
  active: ["annotating", "pre_annotated", "archived"],
  pre_annotated: ["annotating", "active", "archived"],
  annotating: ["reviewing", "archived"],
  reviewing: ["approved", "rejected"],
  approved: ["archived", "reviewing"],
  rejected: ["active", "archived", "reviewing"],
  archived: ["active"],
};

const VALID_TRANSITION_SET: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(VALID_TRANSITIONS).map(([k, v]) => [k, new Set(v)]),
);

type KanbanOptions = {
  lists?: TransferLists;
  canMove?: boolean;
  statusById?: Record<string, string>;
  labelById?: Record<string, string>;
  onMoveCard?: (batchId: string, targetStatus: string) => void;
};

const kanbanPrimitive = definePrimitive({
  name: "batches-kanban",
  options: {
    lists: "value",
    canMove: "boolean",
    statusById: "value",
    labelById: "value",
    onMoveCard: "callback",
  },
  state: (options: KanbanOptions) => ({
    lists: options.lists ?? ({} as TransferLists),
    moving: null as TransferDraft | null,
  }),
  api: (context) => {
    const transfer = createTransfer(context, {
      key: "lists",
      draft: "moving",
      order: () => COLUMN_ORDER,
      disabled: () => !context.options().canMove,
      accepts: (key, list) => {
        const currentStatus = context.options().statusById?.[key];
        if (!currentStatus) return false;
        return currentStatus === list || Boolean(VALID_TRANSITION_SET[currentStatus]?.has(list));
      },
      label: (key) => context.options().labelById?.[key] ?? key,
      listLabel: (list) => COLUMN_LABELS.get(list) ?? list,
      set: (nextLists, details) => {
        if (details.from !== details.to) {
          context.options().onMoveCard?.(details.key, details.to);
        }
        context.store.set({ lists: nextLists });
        return true;
      },
    });
    return { transfer, canMove: () => Boolean(context.options().canMove) };
  },
  slots: (slot) => ({
    root: slot({ role: "region" }),
    column: slot<{ value: string }>({
      props: { value: "string" },
      bind: (el, { api, props }) => api.transfer.bindList(el, props.value),
    }),
    card: slot<{ value: string }>({
      props: { value: "string" },
      attrs: (state, { api, props }) => ({
        tabindex: api.canMove() ? "0" : undefined,
        "aria-grabbed": api.transfer.moving(state, props.value) ? "true" : undefined,
        "data-moving": api.transfer.moving(state, props.value) ? "" : undefined,
        "data-dragging": api.transfer.dragging(state, props.value) ? "" : undefined,
      }),
      on: {
        keydown: (event, { api, props }) => {
          api.transfer.keydown(event, props.value);
        },
        pointerdown: (event, { api, props }) => {
          if ((event.target as Element | null)?.closest("button, [role='menu']")) return;
          api.transfer.pointerdown(event, props.value);
        },
      },
      bind: (el, { api, props }) => api.transfer.bindItem(el, props.value),
    }),
  }),
  agent: { actions: [] },
});

const {
  Root: KanbanRoot,
  Column: KanbanColumn,
  Card: KanbanCardSlot,
} = createParts(kanbanPrimitive, {
  root: "div",
  column: "div",
  card: "div",
});

interface Props {
  batches: BatchResponse[];
  isOwner: boolean;
  onTransition: (batch: BatchResponse, target: string) => void;
}

export function BatchesKanbanView({ batches, isOwner, onTransition }: Props) {
  const pushToast = useToastStore((s) => s.push);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [hoverColumn, setHoverColumn] = useState<string | null>(null);

  const batchById = useMemo(() => new Map(batches.map((b) => [b.id, b])), [batches]);
  const lists = useMemo<TransferLists>(() => {
    const acc: TransferLists = {};
    for (const col of BATCH_STATUS_LIST) {
      acc[col.id] = batches.filter((b) => b.status === col.id).map((b) => b.id);
    }
    return acc;
  }, [batches]);
  const statusById = useMemo(
    () => Object.fromEntries(batches.map((b) => [b.id, b.status])),
    [batches],
  );
  const labelById = useMemo(
    () => Object.fromEntries(batches.map((b) => [b.id, `${b.display_id} ${b.name}`])),
    [batches],
  );

  const draggingBatch = draggingId ? (batchById.get(draggingId) ?? null) : null;

  const commitTransition = (batch: BatchResponse, targetStatus: string) => {
    if (batch.status === targetStatus) return;
    const allowed = VALID_TRANSITION_SET[batch.status];
    if (!allowed?.has(targetStatus)) {
      pushToast({
        msg: "不合法的状态迁移",
        sub: `不能从「${COLUMN_LABELS.get(batch.status) ?? batch.status}」转到「${COLUMN_LABELS.get(targetStatus) ?? targetStatus}」`,
        kind: "warning",
      });
      return;
    }
    onTransition(batch, targetStatus);
  };

  const handleDrop = (targetStatus: string) => {
    if (!draggingBatch) return;
    commitTransition(draggingBatch, targetStatus);
    setDraggingId(null);
    setHoverColumn(null);
  };

  return (
    <KanbanRoot
      aria-label="批次状态看板"
      lists={lists}
      canMove={isOwner}
      statusById={statusById}
      labelById={labelById}
      onMoveCard={(batchId, targetStatus) => {
        const targetBatch = batchById.get(batchId);
        if (targetBatch) commitTransition(targetBatch, targetStatus);
      }}
      className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] items-start gap-2.5 p-2.5"
    >
      {BATCH_STATUS_LIST.map((col) => {
        const ids = lists[col.id] ?? [];
        const items = ids
          .map((id) => batchById.get(id))
          .filter((b): b is BatchResponse => b !== undefined);
        const canDrop =
          isOwner &&
          draggingBatch !== null &&
          draggingBatch.status !== col.id &&
          VALID_TRANSITION_SET[draggingBatch.status]?.has(col.id);
        return (
          <KanbanColumn
            key={col.id}
            value={col.id}
            aria-label={col.label}
            onDragOver={(e) => {
              if (!isOwner || !draggingBatch) return;
              e.preventDefault();
              setHoverColumn(col.id);
            }}
            onDragLeave={() => {
              if (hoverColumn === col.id) setHoverColumn(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              handleDrop(col.id);
            }}
            className={cn(
              "flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-muted/30 p-2",
              canDrop && "outline-1 -outline-offset-1 outline-dashed outline-foreground",
              hoverColumn === col.id && canDrop && "bg-selected",
            )}
          >
            <div className="flex min-w-0 items-center justify-between gap-1.5 px-1 py-0.5">
              <Badge variant={col.variant} dot>
                {col.label}
              </Badge>
              <span className="text-xs text-muted-foreground tabular-nums">{items.length}</span>
            </div>
            {items.length === 0 && (
              <div className="py-4 text-center text-xs text-muted-foreground">—</div>
            )}
            {items.map((b) => (
              <KanbanCard
                key={b.id}
                batch={b}
                isOwner={isOwner}
                isDragging={draggingId === b.id}
                onDragStart={() => setDraggingId(b.id)}
                onDragEnd={() => {
                  setDraggingId(null);
                  setHoverColumn(null);
                }}
                onTransition={(target) => commitTransition(b, target)}
              />
            ))}
          </KanbanColumn>
        );
      })}
    </KanbanRoot>
  );
}

function KanbanCard({
  batch,
  isOwner,
  isDragging,
  onDragStart,
  onDragEnd,
  onTransition,
}: {
  batch: BatchResponse;
  isOwner: boolean;
  isDragging: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onTransition: (target: string) => void;
}) {
  const stackUsers = [batch.annotator, batch.reviewer].filter(
    (u): u is NonNullable<typeof u> => u !== null,
  );
  const targets = VALID_TRANSITIONS[batch.status] ?? [];

  return (
    <KanbanCardSlot
      value={batch.id}
      draggable={isOwner}
      onDragStart={() => onDragStart()}
      onDragEnd={() => onDragEnd()}
      aria-label={`${batch.display_id} ${batch.name}`}
      className={cn(
        "flex cursor-default flex-col gap-1.5 rounded-md border border-border bg-card px-2.5 py-2 focus-visible:outline-2 focus-visible:outline-ring data-moving:border-foreground data-moving:bg-selected",
        isOwner && "cursor-grab",
        isDragging && "opacity-50",
      )}
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="font-mono text-xs text-muted-foreground">{batch.display_id}</span>
        <div className="flex items-center gap-1">
          <AssigneeAvatarStack users={stackUsers} size="sm" max={2} />
          {isOwner && targets.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`流转批次 ${batch.display_id}`}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <Ellipsis aria-hidden="true" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                {targets.map((nextStatus) => (
                  <DropdownMenuItem
                    key={nextStatus}
                    className={nextStatus === "rejected" ? "text-status-danger" : undefined}
                    onClick={() => onTransition(nextStatus)}
                  >
                    移至「{COLUMN_LABELS.get(nextStatus) ?? nextStatus}」
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      <div className="line-clamp-2 text-sm font-medium text-foreground wrap-anywhere">
        {batch.name}
      </div>
      <ProgressBar value={batch.progress_pct ?? 0} />
      <div className="text-xs text-muted-foreground tabular-nums">
        {batch.completed_tasks}/{batch.total_tasks} 个任务
      </div>
    </KanbanCardSlot>
  );
}
