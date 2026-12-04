import type { ReactNode } from "react";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { listStyles } from "@/components/ui/listStyles";
import { cn } from "@/lib/utils";

export const projectListLayout = {
  toolbar: "flex flex-wrap items-center gap-2 py-3.5",
  toolbarActions: "ms-auto flex max-w-full justify-end gap-2 *:min-w-0",
} as const;

const PROJECT_COLUMNS: readonly { label: string; className?: string; hiddenLabel?: boolean }[] = [
  { label: "项目" },
  { label: "负责人" },
  { label: "进度", className: "min-w-[220px]" },
  { label: "AI 模型" },
  { label: "状态" },
  { label: "截止 / 更新" },
  { label: "操作", className: "w-px", hiddenLabel: true },
];

export function ProjectTable({ loading, rows }: { loading: boolean; rows: ReactNode[] }) {
  return (
    <ScrollArea
      as="section"
      aria-label="项目表格"
      tabIndex={0}
      className="min-w-0 overflow-x-auto overscroll-x-contain"
    >
      <table
        className={cn(
          listStyles.table,
          "min-w-[1040px] text-start [&_tr>:first-child]:ps-4 [&_tr>:last-child]:pe-4",
        )}
      >
        <thead>
          <tr>
            {PROJECT_COLUMNS.map(({ label, className, hiddenLabel }) => (
              <th
                key={label}
                scope="col"
                className={cn("text-start", className)}
                aria-label={hiddenLabel ? label : undefined}
              >
                {!hiddenLabel && label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading || rows.length === 0 ? (
            <tr>
              <td colSpan={PROJECT_COLUMNS.length} className={listStyles.empty}>
                {loading ? "加载中..." : "没有匹配的项目"}
              </td>
            </tr>
          ) : (
            rows
          )}
        </tbody>
      </table>
    </ScrollArea>
  );
}
