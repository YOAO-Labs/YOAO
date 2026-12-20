import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useMemo, useState } from "react";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@ui-sdk/react/combobox";

import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import type { ClassMatchEntry } from "./PreannotateClassMappingSummary";
import styles from "./ProjectDetailPanel.module.css";

const MAX_SUGGESTIONS = 8;

function cx(...names: Array<string | false | null | undefined>) {
  return names.filter(Boolean).join(" ");
}

interface Props {
  classes: { index: number; name: string }[] | undefined;
  selected: Set<number>;
  onChange: (next: Set<number>) => void;
  onWarm?: () => void;
  warming?: boolean;
  matchByIndex?: ReadonlyMap<number, ClassMatchEntry>;
  collapsible?: boolean;
}

export function ClassWhitelistRow({
  classes,
  selected,
  onChange,
  onWarm,
  warming,
  matchByIndex,
  collapsible = false,
}: Props) {
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
  const isExpanded = !collapsible ? true : (manualExpanded ?? selected.size > 0);

  const suggestions = useMemo(() => {
    const q = draft.trim().toLowerCase();
    if (!q) return [];
    return (classes ?? [])
      .filter((c) => {
        if (c.name.toLowerCase().includes(q)) return true;
        const matched = matchByIndex?.get(c.index)?.projectClassName;
        return Boolean(matched && matched.toLowerCase().includes(q));
      })
      .slice(0, MAX_SUGGESTIONS);
  }, [classes, draft, matchByIndex]);

  const pick = (idx: number) => {
    const next = new Set(selected);
    next.add(idx);
    onChange(next);
    setDraft("");
    setOpen(false);
  };
  const addByName = () => {
    if (suggestions.length > 0) pick(suggestions[0].index);
  };

  if (!classes || classes.length === 0) {
    return (
      <div className={styles.field}>
        <span className={styles.fieldLabel}>类别筛选</span>
        <div className={styles.presetRow}>
          <span className={styles.mutedText}>
            当前将检出全部类别。如需只标部分类别，先预热加载类别表。
          </span>
          {onWarm && (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={warming}
              onClick={onWarm}
              title="加载该模型的类别表，之后可勾选类别白名单"
            >
              {warming ? "预热中…（首次约 5–15s）" : "预热以加载类别"}
            </Button>
          )}
        </div>
      </div>
    );
  }

  const toggle = (idx: number) => {
    const next = new Set(selected);
    if (next.has(idx)) next.delete(idx);
    else next.add(idx);
    onChange(next);
  };

  if (collapsible && !isExpanded) {
    const selectedClasses = classes.filter((c) => selected.has(c.index));
    const previewClasses = selectedClasses.slice(0, 4);
    const overflowCount = Math.max(0, selected.size - previewClasses.length);
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={styles.fieldLabel}>类别筛选</span>
          {selected.size === 0 ? (
            <span className="text-xs text-foreground tabular-nums">
              默认检出全部 {classes.length} 类
            </span>
          ) : (
            <>
              <span className="text-xs font-medium text-foreground tabular-nums">
                已选 {selected.size} / {classes.length} 类
              </span>
              {previewClasses.map((c) => (
                <span
                  key={c.index}
                  className="inline-flex h-(--sc-ctrl-h-xs) items-center rounded-full border border-border bg-muted px-2 text-xs leading-none text-foreground"
                >
                  {c.name}
                </span>
              ))}
              {overflowCount > 0 && (
                <span className="inline-flex h-(--sc-ctrl-h-xs) items-center rounded-full border border-border bg-muted px-2 text-xs leading-none text-muted-foreground tabular-nums">
                  +{overflowCount}
                </span>
              )}
              <Button type="button" size="xs" variant="ghost" onClick={() => onChange(new Set())}>
                清空
              </Button>
            </>
          )}
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-expanded={false}
          onClick={() => setManualExpanded(true)}
        >
          {selected.size > 0 ? "调整筛选" : "按需筛选类别"}
          <Icon name="chevDown" size={12} />
        </Button>
      </div>
    );
  }

  return (
    <div className={styles.field}>
      {collapsible ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={styles.fieldLabel}>
            类别筛选（可选，留空=检出全部 {classes.length} 类
            {selected.size > 0 ? `；已选 ${selected.size}` : ""}）
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={true}
            onClick={() => setManualExpanded(false)}
          >
            收起
            <Icon name="chevUp" size={12} />
          </Button>
        </div>
      ) : (
        <span className={styles.fieldLabel}>
          类别筛选（可选，留空=检出全部 {classes.length} 类
          {selected.size > 0 ? `；已选 ${selected.size}` : ""}）
        </span>
      )}
      <div className={cx(styles.presetRow, collapsible && "max-w-md")}>
        <div className={styles.combo}>
          <Combobox
            filter={false}
            autoHighlight
            open={open && suggestions.length > 0}
            onOpenChange={(nextOpen) => setOpen(nextOpen)}
            query={draft}
            onQueryChange={(text) => {
              setDraft(text);
              setOpen(text.trim().length > 0);
            }}
            value={null}
            onValueChange={(val) => {
              if (val != null) pick(Number(val));
            }}
          >
            <ComboboxInput
              className={styles.textInput}
              aria-label="搜索类别名称"
              placeholder="输入类名快速勾选，如 person"
            />
            <ComboboxContent render={<ScrollArea />} className={styles.choicePopup} sideOffset={4}>
              <ComboboxList>
                {suggestions.map((c) => (
                  <ComboboxItem
                    key={c.index}
                    value={String(c.index)}
                    label={c.name}
                    className={styles.comboOption}
                    title={`勾选 [${c.index}] ${c.name}`}
                  >
                    <span>
                      {selected.has(c.index) ? "✓ " : ""}
                      {c.name}
                    </span>
                    <span className={styles.comboOptionIdx}>[{c.index}]</span>
                  </ComboboxItem>
                ))}
              </ComboboxList>
              <ComboboxEmpty className={styles.mutedText}>无匹配类别</ComboboxEmpty>
            </ComboboxContent>
          </Combobox>
        </div>
        <Button
          type="button"
          size="sm"
          variant="default"
          disabled={suggestions.length === 0}
          onClick={addByName}
          title="按类名勾选"
        >
          添加
        </Button>
      </div>
      <ScrollArea className={styles.aliasList} role="group" aria-label="类别白名单">
        {classes.map((c) => {
          const active = selected.has(c.index);
          const match = matchByIndex?.get(c.index);
          const matchHint =
            match?.kind === "exact"
              ? ` · 同名命中项目类「${match.projectClassName}」`
              : match?.kind === "alias"
                ? ` · 别名命中项目类「${match.projectClassName}」`
                : match?.kind === "unmatched"
                  ? " · 未匹配项目类别"
                  : "";
          return (
            <button
              key={c.index}
              type="button"
              aria-pressed={active}
              onClick={() => toggle(c.index)}
              className={cx(styles.aliasChip, active && styles.aliasChipActive)}
              title={`类别 [${c.index}] ${c.name}${matchHint}`}
            >
              {match && match.kind !== "unmatched" && (
                <span
                  aria-hidden="true"
                  className={
                    match.kind === "exact"
                      ? "size-1.5 rounded-full bg-status-positive"
                      : "size-1.5 rounded-full bg-status-info"
                  }
                />
              )}
              <span>
                {active ? "✓ " : ""}
                {c.name}
              </span>
              {match?.kind === "alias" && match.projectClassName && (
                <span className={styles.aliasName}>→{match.projectClassName}</span>
              )}
              <span className={styles.aliasName}>[{c.index}]</span>
            </button>
          );
        })}
        {selected.size > 0 && (
          <button
            type="button"
            onClick={() => onChange(new Set())}
            className={styles.refillButton}
            title="清空选择 (恢复检出全部类别)"
          >
            清空
          </button>
        )}
      </ScrollArea>
    </div>
  );
}
