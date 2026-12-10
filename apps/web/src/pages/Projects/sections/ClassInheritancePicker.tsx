import { useId, useMemo, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { Modal } from "@/components/ui/Modal";
import { VirtualListViewport } from "@/components/ui/VirtualListViewport";
import { cn } from "@/lib/utils";
import { LABEL_CLASS } from "./formClasses";
import type { ClassRefLite } from "./resolveClassVisual";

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
  const searchId = useId();
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const options = useMemo(() => {
    const groups = !query
      ? targets
      : targets.map((group) => {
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
    return groups.flatMap(({ unitId, unitLabel, classRows }) =>
      classRows.map(({ name }) => ({
        unitLabel,
        ref: { tool_unit_id: unitId, class_name: name },
      })),
    );
  }, [targets, query]);
  const total = options.length;
  const currentUnit =
    value &&
    (targets.find((unit) => unit.unitId === value.tool_unit_id)?.unitLabel ?? value.tool_unit_id);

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
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="me-auto"
              onClick={() => onApply(null)}
            >
              解除继承
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            取消
          </Button>
        </div>
      }
    >
      <p className="mb-1 text-sm text-foreground wrap-anywhere">
        当前来源：{value ? `${currentUnit} / ${value.class_name}` : "不继承"}
      </p>
      <p className="mb-4 text-xs text-muted-foreground">选择来源类别，继承它的颜色和英文别名。</p>
      <div className="block">
        <label htmlFor={searchId} className={LABEL_CLASS}>
          搜索类别或工具
        </label>
        <Input
          ref={input}
          id={searchId}
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && total === 1) {
              event.preventDefault();
              onApply(options[0].ref);
            }
          }}
        />
      </div>
      {total > 0 ? (
        <VirtualListViewport
          items={options}
          getItemKey={({ ref }) => JSON.stringify([ref.tool_unit_id, ref.class_name])}
          estimateSize={40}
          pinnedKey={value ? JSON.stringify([value.tool_unit_id, value.class_name]) : undefined}
          ariaLabel="来源类别"
          className="mt-2 max-h-80 rounded-md border border-border bg-card"
          listClassName="divide-y divide-border"
        >
          {({ unitLabel, ref }) => {
            const current =
              value?.tool_unit_id === ref.tool_unit_id && value.class_name === ref.class_name;
            return (
              <button
                type="button"
                aria-current={current || undefined}
                onClick={() => onApply(ref)}
                className={cn(
                  "flex w-full items-center justify-between gap-3 px-3 py-2 text-start text-sm text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  current && "bg-selected",
                )}
              >
                <span className="min-w-0 font-medium break-all">{ref.class_name}</span>
                <span className="shrink-0 text-end text-xs text-muted-foreground">
                  {unitLabel}
                  {current && " · 当前来源"}
                </span>
              </button>
            );
          }}
        </VirtualListViewport>
      ) : (
        <p role="status" className="py-3 text-sm text-muted-foreground">
          {query ? "没有匹配的类别，请更换关键词。" : "其他工具暂无可继承的类别。"}
        </p>
      )}
    </Modal>
  );
}
