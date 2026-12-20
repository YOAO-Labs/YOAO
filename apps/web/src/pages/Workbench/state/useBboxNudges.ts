import { useLayoutEffect, useRef, useState } from "react";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { isOfflineMutationQueued, type useUpdateAnnotation } from "@/hooks/useTasks";
import type { AnnotationResponse, BboxGeometry } from "@/types";
import { supportsBBoxNudge } from "../stage/shared/geometry/geometryEditPolicy";
import { bboxGeom } from "./transforms";
import type { useAnnotationHistory } from "./useAnnotationHistory";

interface Options {
  taskId?: string;
  ownerKey: string | null;
  canWrite: boolean;
  expiresAt?: string;
  annotationsRef: { current: AnnotationResponse[] };
  selectedIds: string[];
  stageGeom: { imgW: number; imgH: number };
  update: ReturnType<typeof useUpdateAnnotation>["mutateAsync"];
  history: ReturnType<typeof useAnnotationHistory>;
  warn: (message: string) => void;
}

type Move = { before: BboxGeometry; after: BboxGeometry };
type Draft = {
  moves: Map<string, Move>;
  saving?: Promise<boolean>;
  failed: boolean;
  released?: boolean;
};

function same(a: BboxGeometry, b: BboxGeometry) {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export function useBboxNudges(options: Options) {
  const { taskId, ownerKey } = options;
  const latest = useRef(options);
  const current = useRef<Draft | null>(null);
  const [preview, setPreview] = useState(new Map<string, BboxGeometry>());
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => {
    latest.current = options;
  });
  useLayoutEffect(() => {
    setPreview(new Map());
    setFailed(false);
    return () => {
      current.current = null;
    };
  }, [taskId, ownerKey]);

  function editable(id: string) {
    const o = latest.current;
    if (
      !o.canWrite ||
      !ownerKey ||
      !taskId ||
      o.taskId !== taskId ||
      o.ownerKey !== ownerKey ||
      !o.expiresAt ||
      !(Date.parse(o.expiresAt) > Date.now()) ||
      !o.selectedIds.includes(id)
    )
      return;
    const annotation = o.annotationsRef.current.find((a) => a.id === id && a.task_id === taskId);
    if (annotation && !annotation.is_locked && supportsBBoxNudge(annotation.geometry))
      return annotation.geometry;
  }

  function publish(draft: Draft) {
    current.current = draft.moves.size ? draft : null;
    setPreview(new Map(Array.from(draft.moves, ([id, move]) => [id, move.after])));
    setFailed(draft.failed);
  }

  function apply(dx: number, dy: number) {
    const draft: Draft = current.current ?? { moves: new Map(), failed: false };
    if (draft.failed) return;
    draft.released = false;
    const { imgW, imgH } = latest.current.stageGeom;
    if (imgW <= 0 || imgH <= 0) return;
    for (const id of latest.current.selectedIds) {
      const original = editable(id);
      if (!original) continue;
      const move = draft.moves.get(id);
      const before = move?.before ?? original;
      const box = move?.after ?? original;
      const after = bboxGeom({
        ...box,
        x: Math.max(0, Math.min(1 - box.w, box.x + dx / imgW)),
        y: Math.max(0, Math.min(1 - box.h, box.y + dy / imgH)),
      });
      if (!draft.saving && same(before, after)) draft.moves.delete(id);
      else draft.moves.set(id, { before, after });
    }
    publish(draft);
  }

  async function save(draft: Draft, batch: Map<string, Move>): Promise<boolean> {
    let failed = false;
    const commands: Parameters<Options["history"]["pushBatch"]>[0] = [];
    for (const [id, { before, after }] of batch) {
      if (current.current !== draft) return false;
      const live = editable(id);
      if (!live || !same(before, live)) {
        failed = true;
        continue;
      }
      try {
        await latest.current.update({ annotationId: id, payload: { geometry: after } });
      } catch (error) {
        if (!isOfflineMutationQueued(error)) {
          failed = true;
          continue;
        }
      }
      if (current.current !== draft) return false;
      const next = draft.moves.get(id);
      if (next && !same(after, next.after))
        draft.moves.set(id, { before: after, after: next.after });
      else draft.moves.delete(id);
      commands.push({
        kind: "update",
        annotationId: id,
        before: { geometry: before },
        after: { geometry: after },
      });
    }
    if (current.current !== draft) return false;
    if (commands.length) latest.current.history.pushBatch(commands);
    for (const [id, move] of draft.moves) {
      if (same(move.before, move.after)) draft.moves.delete(id);
    }
    draft.failed = failed && draft.moves.size > 0;
    draft.saving = undefined;
    publish(draft);
    if (draft.failed)
      latest.current.warn("微调未保存。请检查锁和选中对象，切题时可重试或放弃微调。");
    if (draft.released && draft.moves.size && !draft.failed) return flush();
    return !draft.failed && !draft.moves.size;
  }

  function flush(retry = false): Promise<boolean> {
    const draft = current.current;
    if (!draft) return Promise.resolve(true);
    if (draft.failed && !retry) return Promise.resolve(false);
    draft.released = true;
    if (draft.saving) return draft.saving;
    const batch = new Map(draft.moves);
    return (draft.saving = Promise.resolve().then(() => save(draft, batch)));
  }

  async function beforeLeave() {
    const draft = current.current;
    if (!draft) return true;
    const retry = draft.failed;
    if (await flush(true)) return current.current === null;
    if (!retry || current.current !== draft) return false;
    const discard = await confirmDialog({
      title: "微调仍未保存",
      description: "放弃后将丢失尚未保存的框位置，已保存的标注不受影响。",
      confirmLabel: "放弃未保存的微调",
      cancelLabel: "继续编辑",
      tone: "danger",
      defaultFocus: "cancel",
    });
    if (!discard || current.current !== draft || draft.saving) return false;
    draft.moves.clear();
    draft.failed = false;
    publish(draft);
    return true;
  }

  const history = {
    ...options.history,
    canUndo: preview.size === 0 && options.history.canUndo,
    canRedo: preview.size === 0 && options.history.canRedo,
    async undo() {
      if (!current.current) await options.history.undo();
    },
    async redo() {
      if (!current.current) await options.history.redo();
    },
  };
  return { preview, failed, apply, flush, beforeLeave, history };
}
