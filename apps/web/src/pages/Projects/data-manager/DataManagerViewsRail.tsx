import { Ellipsis, PanelLeft, PanelLeftClose, Trash2 } from "lucide-react";

import { Button } from "@/components/shadcn/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Badge } from "@/components/ui/Badge";
import { cn } from "@/lib/utils";
import { EMPTY_VALUE } from "./dataManagerLabels";

export interface DataManagerRailViewItem {
  key: string;
  name: string;
  count: number | null;
  invalid: boolean;
  editable: boolean;
}

export interface DataManagerRailGroup {
  key: string;
  label: string;
  items: DataManagerRailViewItem[];
}

export function DataManagerViewsRail({
  open,
  onToggleOpen,
  groups,
  selectedKey,
  onSelect,
  onRequestDelete,
  deleteDisabled = false,
}: {
  open: boolean;
  onToggleOpen: () => void;
  groups: DataManagerRailGroup[];
  selectedKey: string;
  onSelect: (key: string) => void;
  onRequestDelete: (key: string) => void;
  deleteDisabled?: boolean;
}) {
  return (
    <aside
      aria-label="已保存的数据视图"
      className={cn(
        "flex min-h-0 shrink-0 flex-col border-e border-border pe-3 max-lg:hidden",
        open ? "w-[210px]" : "w-12 items-center pe-2",
      )}
    >
      <div className={cn("flex shrink-0 items-center gap-1.5 pb-2", !open && "justify-center")}>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={open ? "折叠视图栏" : "展开视图栏"}
          aria-expanded={open}
          onClick={onToggleOpen}
        >
          {open ? (
            <PanelLeftClose aria-hidden="true" className="size-3.5" />
          ) : (
            <PanelLeft aria-hidden="true" className="size-3.5" />
          )}
        </Button>
        {open && <span className="text-xs font-semibold text-muted-foreground">数据视图</span>}
      </div>

      {open && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pe-0.5">
          {groups.map((group) => (
            <div key={group.key}>
              <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">
                {group.label}
              </div>
              <div className="flex flex-col gap-0.5">
                {group.items.map((view) => {
                  const active = view.key === selectedKey;
                  return (
                    <div
                      key={view.key}
                      className={cn(
                        "group flex min-h-8 items-center gap-1 rounded-md px-2 transition-colors",
                        active
                          ? "bg-selected text-foreground"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <button
                        type="button"
                        aria-current={active ? "true" : undefined}
                        className="flex min-w-0 flex-1 items-center justify-between gap-2 py-1 text-start text-sm"
                        title={view.name}
                        onClick={() => onSelect(view.key)}
                      >
                        <span className="min-w-0 truncate">{view.name}</span>
                        {view.invalid ? (
                          <Badge variant="warning">失效</Badge>
                        ) : (
                          <span className="shrink-0 font-sans text-xs tabular-nums text-muted-foreground">
                            {view.count === null ? EMPTY_VALUE : view.count.toLocaleString()}
                          </span>
                        )}
                      </button>
                      {view.editable && (
                        <DropdownMenu>
                          <DropdownMenuTrigger
                            render={
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={`视图「${view.name}」更多操作`}
                                disabled={deleteDisabled}
                                className="sc-row-reveal-action shrink-0"
                              >
                                <Ellipsis aria-hidden="true" className="size-3.5" />
                              </Button>
                            }
                          />
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              className="text-status-danger focus:text-status-danger"
                              disabled={deleteDisabled}
                              onSelect={() => onRequestDelete(view.key)}
                            >
                              <Trash2 aria-hidden="true" className="me-1.5 size-3.5" />
                              删除视图
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
