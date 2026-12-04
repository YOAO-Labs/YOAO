import { useMemo, useRef, useState, type RefObject } from "react";
import { Input } from "@/components/shadcn/ui/input";
import { Button } from "@/components/ui/Button";
import { ListPagination } from "@/components/ui/ListPagination";
import { Modal } from "@/components/ui/Modal";
import { LABEL_CLASS } from "./formClasses";
import type { ClassRefLite } from "./resolveClassVisual";

const INITIAL_PAGE_SIZE = 10;

export type ClassLinkTargetGroup = {
  unitId: string;
  unitLabel: string;
  classRows: readonly { name: string }[];
};

interface Props {
  rowName: string;
  value: ClassRefLite | null;
  targets: readonly ClassLinkTargetGroup[];
  onApply: (ref: ClassRefLite | null) => void;
  onClose: () => void;
  returnFocusRef: RefObject<HTMLElement | null>;
}

export function ClassInheritancePicker({
  rowName,
  value,
  targets,
  onApply,
  onClose,
  returnFocusRef,
}: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const [requestedPage, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(INITIAL_PAGE_SIZE);
  const query = search.trim().toLowerCase();
  const groups = useMemo(() => {
    if (!query) return targets;
    return targets.map((group) => {
      if (
        group.unitLabel.toLowerCase().includes(query) ||
        group.unitId.toLowerCase().includes(query)
      ) {
        return group;
      }
      return {
        ...group,
        classRows: group.classRows.filter(({ name }) => name.toLowerCase().includes(query)),
      };
    });
  }, [targets, query]);
  const total = groups.reduce((count, group) => count + group.classRows.length, 0);
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(total / pageSize) - 1));
  const start = page * pageSize;
  const currentUnit =
    value &&
    (targets.find((unit) => unit.unitId === value.tool_unit_id)?.unitLabel ?? value.tool_unit_id);
  let groupStart = 0;
  const options = groups.flatMap(({ unitId, unitLabel, classRows }) => {
    const from = Math.max(0, start - groupStart);
    const to = Math.max(0, start + pageSize - groupStart);
    groupStart += classRows.length;
    return classRows.slice(from, to).map(({ name }) => ({
      unitLabel,
      ref: { tool_unit_id: unitId, class_name: name },
    }));
  });

  return (
    <Modal
      open
      title={`为「${rowName}」选择继承来源`}
      onClose={onClose}
      initialFocusRef={input}
      returnFocusRef={returnFocusRef}
      footer={
        <div className="flex items-center justify-end gap-2">
          {value && (
            <Button type="button" className="mr-auto" onClick={() => onApply(null)}>
              解除继承
            </Button>
          )}
          <Button type="button" onClick={onClose}>
            取消
          </Button>
        </div>
      }
    >
      <p className="mb-1 break-words text-sm text-foreground">
        当前来源：{value ? `${currentUnit} / ${value.class_name}` : "不继承"}
      </p>
      <p className="mb-4 text-xs text-muted-foreground">选择来源类别，继承它的颜色和英文别名。</p>
      <label className="block">
        <span className={LABEL_CLASS}>搜索类别或工具</span>
        <Input
          ref={input}
          type="search"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && total === 1) {
              event.preventDefault();
              onApply(options[0].ref);
            }
          }}
        />
      </label>
      <ul aria-label="来源类别" className="mt-2 divide-y divide-border">
        {options.map(({ unitLabel, ref }) => {
          const current =
            value?.tool_unit_id === ref.tool_unit_id && value.class_name === ref.class_name;
          return (
            <li key={JSON.stringify([ref.tool_unit_id, ref.class_name])}>
              <button
                type="button"
                aria-current={current || undefined}
                onClick={() => onApply(ref)}
                className="flex w-full items-center justify-between gap-3 rounded-sm px-2 py-2 text-left text-sm text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <span className="min-w-0 break-all font-medium">{ref.class_name}</span>
                <span className="text-right text-xs text-muted-foreground">
                  {unitLabel}
                  {current && " · 当前来源"}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {total === 0 && (
        <p role="status" className="py-3 text-sm text-muted-foreground">
          {query ? "没有匹配的类别，请更换关键词。" : "其他工具暂无可继承的类别。"}
        </p>
      )}
      {total > INITIAL_PAGE_SIZE && (
        <ListPagination
          label="来源类别"
          page={page}
          pageSize={pageSize}
          total={total}
          onPageChange={setPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(0);
          }}
        />
      )}
    </Modal>
  );
}
