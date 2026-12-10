import type { ReactNode } from "react";

import { cn } from "@/lib/utils";
import type { DataManagerSection } from "./dataManagerUrlState";

const SECTIONS: Array<{ key: DataManagerSection; label: string }> = [
  { key: "overview", label: "项目概览" },
  { key: "data", label: "数据浏览" },
  { key: "members", label: "成员绩效" },
];

export function DataManagerFrame({
  projectName,
  projectDisplayId,
  section,
  onSectionChange,
  canViewMembers = false,
  headerAction,
  children,
}: {
  projectName: string;
  projectDisplayId: string;
  section: DataManagerSection;
  onSectionChange: (section: DataManagerSection) => void;
  canViewMembers?: boolean;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-2.5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <h1 className="min-w-0 truncate text-heading font-semibold" title={projectName}>
            {projectName}
          </h1>
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {projectDisplayId}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 max-md:w-full">
          <nav
            aria-label="Data Manager 项目区域"
            className="inline-flex h-(--sc-ctrl-h-sm) items-center gap-0.5 rounded-md border border-border bg-muted p-0.5 max-md:w-full"
          >
            {SECTIONS.filter((item) => item.key !== "members" || canViewMembers).map((item) => {
              const active = item.key === section;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex h-full items-center justify-center rounded-sm px-2.5 text-sm leading-none transition-colors max-md:flex-1",
                    active
                      ? "bg-card font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => onSectionChange(item.key)}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
          {headerAction}
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col pt-3">{children}</div>
    </>
  );
}
