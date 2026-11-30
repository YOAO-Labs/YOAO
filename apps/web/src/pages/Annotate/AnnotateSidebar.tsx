import { useMemo, useState } from "react";
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from "@ui-sdk/react/tree";
import { Icon } from "@/components/ui/Icon";
import { Badge } from "@/components/ui/Badge";
import type { MyBatchItem } from "@/api/dashboard";
import styles from "./AnnotateSidebar.module.css";

interface Props {
  batches: MyBatchItem[];
  selectedBatchId: string;
  onSelect: (b: MyBatchItem | null) => void;
}

interface Group {
  project_id: string;
  project_name: string;
  items: MyBatchItem[];
  remaining: number;
}

const STATUS_COLOR: Record<string, "accent" | "warning" | "danger" | "outline"> = {
  active: "outline",
  annotating: "accent",
  reviewing: "warning",
  rejected: "danger",
};

export function AnnotateSidebar({ batches, selectedBatchId, onSelect }: Props) {
  const groups = useMemo<Group[]>(() => {
    const m = new Map<string, Group>();
    for (const b of batches) {
      const remaining = Math.max(0, b.total_tasks - b.completed_tasks);
      const g = m.get(b.project_id) ?? {
        project_id: b.project_id,
        project_name: b.project_name,
        items: [],
        remaining: 0,
      };
      g.items.push(b);
      g.remaining += remaining;
      m.set(b.project_id, g);
    }
    const arr = [...m.values()];
    arr.sort((a, b) => b.remaining - a.remaining || a.project_name.localeCompare(b.project_name));
    const STATUS_ORDER: Record<string, number> = {
      annotating: 0,
      rejected: 1,
      active: 2,
      reviewing: 3,
    };
    for (const g of arr) {
      g.items.sort((a, b) => {
        const ra = STATUS_ORDER[a.status] ?? 9;
        const rb = STATUS_ORDER[b.status] ?? 9;
        if (ra !== rb) return ra - rb;
        return a.batch_display_id.localeCompare(b.batch_display_id);
      });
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
      <div className={styles.emptyState}>
        <Icon name="inbox" size={32} className={styles.emptyIcon} />
        <div>暂无分派批次</div>
        <div className={styles.emptyHint}>请联系项目管理员将你加入批次</div>
      </div>
    );
  }

  return (
    <div className={styles.root}>
      <button
        type="button"
        aria-pressed={selectedBatchId === ""}
        onClick={() => onSelect(null)}
        className={`${styles.allButton} ${selectedBatchId === "" ? styles.allButtonActive : ""}`}
      >
        <Icon name="layers" size={12} />
        <span>全部待标任务</span>
      </button>

      <Tree
        aria-label="标注项目与批次"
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
                  <Icon name={isCollapsed ? "chevRight" : "chevDown"} size={11} />
                </TreeItemIndicator>
                <span className={styles.ellipsis}>{g.project_name}</span>
                {g.remaining > 0 && (
                  <span className={styles.countBadge}>
                    <Badge variant="accent">{g.remaining}</Badge>
                  </span>
                )}
              </TreeItemLabel>

              <TreeGroup className={styles.batchList}>
                {g.items.map((b) => {
                  const active = b.batch_id === selectedBatchId;
                  const remaining = Math.max(0, b.total_tasks - b.completed_tasks);
                  const variant = STATUS_COLOR[b.status] ?? "outline";
                  return (
                    <TreeItem
                      key={b.batch_id}
                      value={b.batch_id}
                      label={`${b.batch_display_id} ${b.batch_name}`}
                    >
                      <TreeItemLabel
                        className={`${styles.batchButton} ${active ? styles.batchButtonActive : ""}`}
                      >
                        <div className={styles.batchTitleRow}>
                          <span className={`mono ${styles.batchId}`}>{b.batch_display_id}</span>
                          <span className={styles.batchName}>{b.batch_name}</span>
                          <span className={styles.statusBadge}>
                            <Badge variant={variant}>
                              {b.status === "annotating"
                                ? "进行"
                                : b.status === "rejected"
                                  ? "驳回"
                                  : b.status === "reviewing"
                                    ? "送审"
                                    : "未启"}
                            </Badge>
                          </span>
                        </div>
                        <div className={styles.batchMeta}>
                          共 {b.total_tasks} · 完成 {b.completed_tasks}
                          {remaining > 0 && ` · 待标 ${remaining}`}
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
