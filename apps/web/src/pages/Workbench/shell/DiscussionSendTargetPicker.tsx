import { useDeferredValue, useId, useMemo, useState } from "react";
import { Input } from "@/components/shadcn/ui/input";
import { Button } from "@/components/ui/Button";
import {
  discussionTargetKey,
  isPersistedAnnotationId,
  type DiscussionTarget,
} from "../state/discussionTypes";

type CommentDiscussionTarget = Extract<DiscussionTarget, { kind: "task" | "annotation" }>;
type AnnotationTarget = Extract<CommentDiscussionTarget, { kind: "annotation" }>;

interface Props {
  taskTarget: Extract<CommentDiscussionTarget, { kind: "task" }>;
  currentAnnotationTarget: AnnotationTarget | null;
  annotationClassById?: Record<string, string | undefined>;
  value: CommentDiscussionTarget;
  onChange: (target: CommentDiscussionTarget) => void;
}

const PAGE_SIZE = 40;
const EMPTY_IDS: readonly string[] = [];

export function DiscussionSendTargetPicker({
  taskTarget,
  currentAnnotationTarget,
  annotationClassById,
  value,
  onChange,
}: Props) {
  const selectId = useId();
  const searchId = useId();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const query = useDeferredValue(search.trim().toLowerCase());
  const knownIds = useMemo(
    () =>
      annotationClassById
        ? Object.keys(annotationClassById).filter(isPersistedAnnotationId)
        : EMPTY_IDS,
    [annotationClassById],
  );
  const searchable = knownIds.length > PAGE_SIZE;
  const matchingIds = useMemo(() => {
    if (!searchable || !query) return knownIds;
    return knownIds.filter(
      (id) =>
        id.toLowerCase().includes(query) ||
        annotationClassById?.[id]?.toLowerCase().includes(query),
    );
  }, [annotationClassById, knownIds, query, searchable]);
  const pageCount = Math.max(1, Math.ceil(matchingIds.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const options = new Map<string, CommentDiscussionTarget>([
    [discussionTargetKey(taskTarget), taskTarget],
  ]);
  const addAnnotation = (target: AnnotationTarget) =>
    options.set(discussionTargetKey(target), target);
  if (currentAnnotationTarget) addAnnotation(currentAnnotationTarget);
  const pageStart = currentPage * PAGE_SIZE;
  for (
    let index = pageStart;
    index < Math.min(matchingIds.length, pageStart + PAGE_SIZE);
    index++
  ) {
    addAnnotation({ ...taskTarget, kind: "annotation", annotationId: matchingIds[index] });
  }
  if (value.kind === "annotation") addAnnotation(value);

  return (
    <div className="grid gap-1.5">
      {searchable && (
        <div className="grid gap-1">
          <label htmlFor={searchId} className="text-xs text-muted-foreground">
            搜索发送目标
          </label>
          <Input
            id={searchId}
            type="search"
            placeholder="标注类别或 ID"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(0);
            }}
          />
        </div>
      )}
      <label htmlFor={selectId} className="text-xs text-muted-foreground">
        发送目标
      </label>
      <select
        id={selectId}
        value={discussionTargetKey(value)}
        onChange={(event) => {
          const next = options.get(event.target.value);
          if (next) onChange(next);
        }}
        className="h-(--sc-ctrl-h-md) min-w-0 cursor-pointer rounded border border-border bg-background px-(--sc-ctrl-px-md) text-sm leading-none text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {Array.from(options, ([key, target]) => {
          if (target.kind === "task") {
            return (
              <option key={key} value={key}>
                当前任务
              </option>
            );
          }
          const id = target.annotationId;
          const className = annotationClassById?.[id];
          const name = id === currentAnnotationTarget?.annotationId ? "当前标注" : "标注";
          return (
            <option key={key} value={key} title={id}>
              {`${name}${className ? ` · ${className}` : ""} · ${id.slice(0, 8)}`}
            </option>
          );
        })}
      </select>
      {searchable && (
        <div className="flex items-center justify-between gap-1.5">
          <span role="status" className="text-xs text-muted-foreground">
            {matchingIds.length === 0
              ? "没有匹配的标注"
              : `${matchingIds.length} 个标注 · 第 ${currentPage + 1} / ${pageCount} 页`}
          </span>
          {pageCount > 1 && (
            <div className="flex shrink-0 gap-1">
              <Button
                type="button"
                size="xs"
                aria-label="上一页发送目标"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                上一页
              </Button>
              <Button
                type="button"
                size="xs"
                aria-label="下一页发送目标"
                disabled={currentPage + 1 === pageCount}
                onClick={() => setPage(currentPage + 1)}
              >
                下一页
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
