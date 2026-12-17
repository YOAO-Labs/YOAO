import { useEffect, useMemo, useRef, useState } from "react";
import type { ClassesConfig } from "@/api/projects";
import { Icon } from "@/components/ui/Icon";
import { classColor } from "../stage/colors";

const RECENT_BUTTON_CLASS =
  "flex max-w-full cursor-pointer appearance-none items-center gap-1 rounded-full border border-border bg-background px-2 py-1 text-left text-sm leading-none text-foreground";
const CLASS_ROW_BASE =
  "flex min-h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-2 rounded-sm border border-transparent px-2 py-1 text-sm";
const SHORTCUT_CLASS =
  "inline-flex shrink-0 items-center rounded-[3px] border border-b-2 border-border bg-muted px-1.5 py-0.5 font-mono text-xs leading-none text-muted-foreground";

interface ClassPaletteProps {
  classes: string[];
  recent?: string[];
  activeClass?: string | null;
  classesConfig?: ClassesConfig;
  onPick?: (cls: string) => void;
  enableSearch?: boolean;
  highlightIndex?: number;
  dense?: boolean;
  readOnly?: boolean;
  isOwner?: boolean;
  onCreateClass?: (triggerEl?: HTMLButtonElement | null) => void;
  onFilteredChange?: (filtered: string[], query: string) => void;
}

export const CLASS_SHORTCUT_SLOTS = 10;

function cn(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(" ");
}

export function shortcutForIndex(idx: number): string {
  if (idx < 0 || idx >= CLASS_SHORTCUT_SLOTS) return "";
  return idx === 9 ? "0" : String(idx + 1);
}

export function ClassPalette({
  classes,
  recent = [],
  activeClass,
  classesConfig,
  onPick,
  enableSearch,
  highlightIndex,
  dense = false,
  readOnly = false,
  isOwner = false,
  onCreateClass,
  onFilteredChange,
}: ClassPaletteProps) {
  const handlePick = (c: string) => {
    if (readOnly) return;
    onPick?.(c);
  };
  const [query, setQuery] = useState("");
  const showSearch = enableSearch ?? classes.length > 9;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQuery("");
  }, [classes]);

  const filtered = useMemo(() => {
    if (!query.trim()) return classes;
    const q = query.toLowerCase();
    return classes.filter((c) => c.toLowerCase().includes(q));
  }, [classes, query]);

  useEffect(() => {
    onFilteredChange?.(filtered, query);
  }, [filtered, query, onFilteredChange]);

  useEffect(() => {
    if (typeof highlightIndex !== "number") return;
    const row = listRef.current?.children[highlightIndex] as HTMLElement | undefined;
    row?.scrollIntoView({ block: "nearest" });
  }, [highlightIndex]);

  const visibleRecent = useMemo(
    () => recent.filter((c) => classes.includes(c)).slice(0, 5),
    [recent, classes],
  );

  return (
    <div className={cn("flex flex-col", dense ? "gap-1.5" : "gap-2")}>
      {showSearch && (
        <input
          data-class-picker-search=""
          ref={inputRef}
          autoFocus={dense}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索类别..."
          className="h-(--sc-ctrl-h-sm) appearance-none rounded-sm border border-border bg-background px-2 py-0 text-sm leading-none text-foreground outline-none"
        />
      )}

      {visibleRecent.length > 0 && !query.trim() && (
        <div>
          <div className="flex h-(--sc-ctrl-h-sm) items-center text-sm tracking-[0.5px] text-muted-foreground">
            最近使用
          </div>
          <div className="flex flex-wrap gap-1">
            {visibleRecent.map((c) => (
              <button
                key={`recent-${c}`}
                type="button"
                onClick={readOnly ? undefined : () => handlePick(c)}
                disabled={readOnly}
                className={cn(RECENT_BUTTON_CLASS, readOnly && "cursor-default")}
              >
                <svg className="size-2 flex-[0_0_auto]" viewBox="0 0 8 8" aria-hidden="true">
                  <rect width="8" height="8" rx="2" fill={classColor(c, classesConfig)} />
                </svg>
                <span className="min-w-0 [overflow-wrap:anywhere]">{c}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-px" ref={listRef}>
        {filtered.map((c) => {
          const idx = classes.indexOf(c);
          const sk = shortcutForIndex(idx);
          const isActive = activeClass === c;
          const isHighlighted =
            typeof highlightIndex === "number" && filtered.indexOf(c) === highlightIndex;
          return (
            <div
              key={c}
              onClick={readOnly ? undefined : () => handlePick(c)}
              className={cn(
                CLASS_ROW_BASE,
                dense && "gap-1.5 py-1",
                readOnly && "cursor-default opacity-[0.92]",
                !readOnly && isActive && "bg-muted",
                isHighlighted &&
                  "border-strong bg-selected shadow-[inset_2px_0_0_var(--sc-foreground)]",
              )}
            >
              <svg className="size-2.5 flex-[0_0_auto]" viewBox="0 0 10 10" aria-hidden="true">
                <rect width="10" height="10" rx="2" fill={classColor(c, classesConfig)} />
              </svg>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{c}</span>
              {sk && <span className={SHORTCUT_CLASS}>{sk}</span>}
            </div>
          );
        })}
        {classes.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-1 py-2 text-center">
            <div className="text-sm text-muted-foreground">当前工具尚未配置类别</div>
            {isOwner && onCreateClass && (
              <button
                type="button"
                data-testid="class-palette-empty-create-btn"
                onClick={(e) => onCreateClass(e.currentTarget)}
                className="inline-flex h-(--sc-ctrl-h-xs) cursor-pointer appearance-none items-center gap-(--sc-ctrl-gap-xs) rounded-sm border border-border bg-background px-(--sc-ctrl-px-xs-icon) text-xs leading-none font-medium text-foreground transition-colors hover:border-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
              >
                <Icon name="plus" size={12} />
                新增类别
              </button>
            )}
          </div>
        )}
        {classes.length > 0 && filtered.length === 0 && (
          <div className="px-1 py-2 text-center text-sm text-muted-foreground">没有匹配的类别</div>
        )}
      </div>
    </div>
  );
}
