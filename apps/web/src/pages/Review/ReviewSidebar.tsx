import { useMemo, useState } from "react";
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from "@ui-sdk/react/tree";
import { Icon } from "@/components/ui/Icon";
import { Badge } from "@/components/ui/Badge";
import type { ReviewingBatchItem } from "@/api/dashboard";

interface Props {
  batches: ReviewingBatchItem[];
  selectedBatchId: string;
  onSelect: (b: ReviewingBatchItem | null) => void;
}

interface Group {
  project_id: string;
  project_name: string;
  items: ReviewingBatchItem[];
  pending: number;
}

export function ReviewSidebar({ batches, selectedBatchId, onSelect }: Props) {
  const groups = useMemo<Group[]>(() => {
    const m = new Map<string, Group>();
    for (const b of batches) {
      const g = m.get(b.project_id) ?? {
        project_id: b.project_id,
        project_name: b.project_name,
        items: [],
        pending: 0,
      };
      g.items.push(b);
      g.pending += b.review_tasks;
      m.set(b.project_id, g);
    }
    const arr = [...m.values()];
    arr.sort((a, b) => b.pending - a.pending || a.project_name.localeCompare(b.project_name));
    for (const g of arr) {
      g.items.sort(
        (a, b) =>
          b.review_tasks - a.review_tasks || a.batch_display_id.localeCompare(b.batch_display_id),
      );
    }
    return arr;
  }, [batches]);

  const batchesById = useMemo(() => new Map(batches.map((b) => [b.batch_id, b])), [batches]);

  const selectedProjectId = useMemo(
    () => batches.find((b) => b.batch_id === selectedBatchId)?.project_id ?? null,
    [batches, selectedBatchId],
  );

  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const expanded = useMemo(
    () =>
      groups
        .filter((g) => !collapsed.has(g.project_id) || g.project_id === selectedProjectId)
        .map((g) => `project:${g.project_id}`),
    [groups, collapsed, selectedProjectId],
  );

  if (batches.length === 0) {
    return (
      <div className="px-4 py-8 text-center text-xs text-muted-foreground">
        <Icon name="check" size={32} className="mb-2 opacity-25" />
        <div>暂无可审核批次</div>
      </div>
    );
  }

  return (
    <div className="px-1 py-2">
      <button
        type="button"
        aria-pressed={selectedBatchId === ""}
        onClick={() => onSelect(null)}
        className={`mb-1.5 flex w-full cursor-pointer appearance-none items-center gap-1.5 rounded-md border border-border px-3 py-2 text-left text-sm text-foreground [font:inherit] ${
          selectedBatchId === ""
            ? "bg-selected shadow-[inset_2px_0_var(--sc-foreground)]"
            : "bg-transparent hover:bg-accent"
        }`}
      >
        <Icon name="layers" size={12} />
        <span>全部待审任务</span>
      </button>

      <Tree
        aria-label="审核项目与批次"
        mode="single"
        value={selectedBatchId || null}
        expanded={expanded}
        onExpandedChange={(nextExpanded) => {
          const nextSet = new Set(nextExpanded);
          setCollapsed(
            new Set(
              groups
                .filter((g) => !nextSet.has(`project:${g.project_id}`))
                .map((g) => g.project_id),
            ),
          );
        }}
        onValueChange={(nextValue, details) => {
          if (!nextValue || nextValue.startsWith("project:")) {
            details.cancel();
            return;
          }
          const found = batchesById.get(nextValue);
          if (found) onSelect(found);
        }}
      >
        {groups.map((g) => {
          const branchValue = `project:${g.project_id}`;
          const isCollapsed = !expanded.includes(branchValue);
          return (
            <TreeItem
              key={g.project_id}
              value={branchValue}
              label={g.project_name}
              className="mb-1"
            >
              <TreeItemLabel className="flex w-full cursor-pointer appearance-none items-center gap-1.5 border-0 bg-transparent px-2.5 py-1.5 text-left text-xs font-semibold text-muted-foreground [font:inherit]">
                <TreeItemIndicator>
                  <Icon name={isCollapsed ? "chevRight" : "chevDown"} size={11} />
                </TreeItemIndicator>
                <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                  {g.project_name}
                </span>
                {g.pending > 0 && <Badge variant="warning">{g.pending}</Badge>}
              </TreeItemLabel>

              <TreeGroup className="ml-3 border-l border-border">
                {g.items.map((b) => {
                  const active = b.batch_id === selectedBatchId;
                  const remaining = Math.max(0, b.total_tasks - b.completed_tasks - b.review_tasks);
                  return (
                    <TreeItem
                      key={b.batch_id}
                      value={b.batch_id}
                      label={`${b.batch_display_id} ${b.batch_name}`}
                    >
                      <TreeItemLabel
                        className={`my-0.5 block w-full cursor-pointer appearance-none rounded-sm border-0 px-2.5 py-2 text-left text-sm text-foreground [font:inherit] ${
                          active
                            ? "bg-selected shadow-[inset_2px_0_var(--sc-foreground)]"
                            : "bg-transparent hover:bg-accent"
                        }`}
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="mono text-xs font-semibold text-foreground">
                            {b.batch_display_id}
                          </span>
                          <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                            {b.batch_name}
                          </span>
                          {b.review_tasks > 0 && <Badge variant="warning">{b.review_tasks}</Badge>}
                        </div>
                        <div className="mt-0.5 text-2xs text-muted-foreground">
                          共 {b.total_tasks} 任务 · 完成 {b.completed_tasks}
                          {remaining > 0 && ` · 未交 ${remaining}`}
                        </div>
                      </TreeItemLabel>
                    </TreeItem>
                  );
                })}
              </TreeGroup>
            </TreeItem>
          );
        })}
      </Tree>
    </div>
  );
}
