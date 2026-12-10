import { useMemo, useState } from "react";
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from "@ui-sdk/react/tree";
import { Icon } from "@/components/ui/Icon";
import { Badge } from "@/components/ui/Badge";
import type { ReviewingBatchItem } from "@/api/dashboard";
import styles from "@/pages/shared/BatchQueueSidebar.module.css";

interface Props {
  batches: ReviewingBatchItem[];
  selectedProjectId?: string;
  selectedBatchId: string;
  onSelect: (b: ReviewingBatchItem | null) => void;
}

interface Group {
  project_id: string;
  project_name: string;
  items: ReviewingBatchItem[];
  pending: number;
}

export function ReviewSidebar({ batches, selectedProjectId, selectedBatchId, onSelect }: Props) {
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

  const allBatches = !selectedProjectId && !selectedBatchId;

  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const expanded = useMemo(
    () =>
      groups
        .filter((g) => !collapsed.has(g.project_id) || g.project_id === selectedProjectId)
        .map((g) => `project:${g.project_id}`),
    [groups, collapsed, selectedProjectId],
  );

  return (
    <div className={styles.root}>
      <button
        type="button"
        aria-pressed={allBatches}
        onClick={() => onSelect(null)}
        className={`${styles.allButton} ${allBatches ? styles.allButtonActive : ""}`}
      >
        <Icon name="layers" size={12} />
        <span>全部批次</span>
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
              className={styles.projectGroup}
            >
              <TreeItemLabel className={styles.projectButton}>
                <TreeItemIndicator>
                  <Icon
                    name={isCollapsed ? "chevRight" : "chevDown"}
                    className={isCollapsed ? "rtl:-scale-x-100" : undefined}
                    size={12}
                  />
                </TreeItemIndicator>
                <span className={styles.projectName} title={g.project_name}>
                  {g.project_name}
                </span>
                {g.pending > 0 && <Badge variant="warning">{g.pending}</Badge>}
              </TreeItemLabel>

              <TreeGroup className={styles.batchList}>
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
                        className={`${styles.batchButton} ${active ? styles.batchButtonActive : ""}`}
                      >
                        <div
                          className={styles.batchTitleRow}
                          title={`${b.batch_name} (${b.batch_display_id})`}
                        >
                          <span className={styles.batchName}>{b.batch_name}</span>
                          <span className={styles.batchId}>{b.batch_display_id}</span>
                          {b.review_tasks > 0 && <Badge variant="warning">{b.review_tasks}</Badge>}
                        </div>
                        <div className={styles.batchMeta}>
                          共 {b.total_tasks} 个任务 · 完成 {b.completed_tasks}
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
