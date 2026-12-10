import { useId, useState, type KeyboardEvent } from "react";
import { Check, List, Tag, X } from "lucide-react";
import type { AttributeFieldOption } from "@/api/projects";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { cn } from "@/lib/utils";

export function parseOptionToken(raw: string): AttributeFieldOption | null {
  const s = raw.trim();
  if (!s) return null;
  const at = s.indexOf(":");
  if (at < 0) return { value: s, label: s };
  const value = s.slice(0, at).trim();
  const label = s.slice(at + 1).trim();
  if (!value) return null;
  return { value, label: label || value };
}

const isOption = (o: AttributeFieldOption | null): o is AttributeFieldOption => o !== null;

function dedupeByValue(options: AttributeFieldOption[]): AttributeFieldOption[] {
  const seen = new Set<string>();
  return options.filter((o) => {
    if (seen.has(o.value)) return false;
    seen.add(o.value);
    return true;
  });
}

export function parseOptionLines(text: string): AttributeFieldOption[] {
  return dedupeByValue(text.split("\n").map(parseOptionToken).filter(isOption));
}

export function parseOptionTokens(text: string): AttributeFieldOption[] {
  return dedupeByValue(text.split(/[\n,]/).map(parseOptionToken).filter(isOption));
}

export function serializeOptionLines(options: AttributeFieldOption[]): string {
  return options.map((o) => (o.value === o.label ? o.value : `${o.value}:${o.label}`)).join("\n");
}

function duplicateValues(options: AttributeFieldOption[]): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const o of options) {
    if (seen.has(o.value)) dup.add(o.value);
    seen.add(o.value);
  }
  return dup;
}

interface Props {
  value: AttributeFieldOption[];
  onChange: (next: AttributeFieldOption[]) => void;
}

export function AttributeOptionsEditor({ value, onChange }: Props) {
  const idPrefix = useId();
  const [bulkText, setBulkText] = useState<string | null>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [addText, setAddText] = useState("");

  const dup = duplicateValues(value);

  const removeAt = (i: number) => {
    setEditingIndex(null);
    onChange(value.filter((_, idx) => idx !== i));
  };

  const commitAdd = () => {
    const parsed = parseOptionTokens(addText);
    if (parsed.length === 0) return;
    const existing = new Set(value.map((o) => o.value));
    const fresh = parsed.filter((o) => !existing.has(o.value));
    if (fresh.length > 0) onChange([...value, ...fresh]);
    setAddText("");
  };

  if (bulkText !== null) {
    const parsed = parseOptionLines(bulkText);
    const nonEmpty = bulkText.split("\n").filter((l) => l.trim());
    const invalid = nonEmpty.filter((l) => !parseOptionToken(l)).length;
    const dropped = nonEmpty.length - invalid - parsed.length;

    return (
      <div>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <label htmlFor={`${idPrefix}-bulk`} className="text-xs font-medium text-muted-foreground">
            选项列表（每行一项，格式：值:显示名）
          </label>
          <Button type="button" size="xs" variant="ghost" onClick={() => setBulkText(null)}>
            <Tag aria-hidden="true" />
            返回标签视图
          </Button>
        </div>
        <Textarea
          id={`${idPrefix}-bulk`}
          value={bulkText}
          onChange={(e) => {
            setBulkText(e.target.value);
            onChange(parseOptionLines(e.target.value));
          }}
          rows={Math.min(Math.max(parsed.length + 1, 3), 12)}
          placeholder={"car:小车\ntruck:卡车"}
          className="font-mono text-xs"
        />
        <div className="mt-1.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">
          <span>共 {parsed.length} 个有效选项</span>
          {invalid > 0 && (
            <span className="text-status-danger">{invalid} 行缺少选项值，已忽略</span>
          )}
          {dropped > 0 && (
            <span className="text-status-danger">{dropped} 行选项值重复，已忽略</span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor={`${idPrefix}-add`} className="text-xs font-medium text-muted-foreground">
          枚举选项（{value.length}）
        </label>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            setEditingIndex(null);
            setBulkText(serializeOptionLines(value));
          }}
        >
          <List aria-hidden="true" />
          批量编辑
        </Button>
      </div>

      {value.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {value.map((o, i) =>
            editingIndex === i ? (
              <InlineOptionEdit
                key={`${o.value}-${i}`}
                option={o}
                onCancel={() => setEditingIndex(null)}
                onCommit={(next) => {
                  setEditingIndex(null);
                  onChange(value.map((x, idx) => (idx === i ? next : x)));
                }}
              />
            ) : (
              <OptionChip
                key={`${o.value}-${i}`}
                option={o}
                duplicate={dup.has(o.value)}
                onEdit={() => setEditingIndex(i)}
                onRemove={() => removeAt(i)}
              />
            ),
          )}
        </div>
      )}

      <div className="flex items-center gap-2">
        <Input
          id={`${idPrefix}-add`}
          value={addText}
          onChange={(e) => setAddText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              commitAdd();
            } else if (e.key === "Backspace" && addText === "" && value.length > 0) {
              e.preventDefault();
              removeAt(value.length - 1);
            }
          }}
          onBlur={commitAdd}
          placeholder="输入 值:显示名（如 car:小车），回车添加，支持逗号分隔"
          className="h-(--sc-ctrl-h-sm) flex-1"
        />
        <Button type="button" size="sm" variant="outline" onClick={commitAdd}>
          添加
        </Button>
      </div>

      {dup.size > 0 && (
        <p role="alert" className="mt-1.5 text-xs text-status-danger">
          选项值重复：{[...dup].join("、")}
        </p>
      )}
    </div>
  );
}

function OptionChip({
  option,
  duplicate,
  onEdit,
  onRemove,
}: {
  option: AttributeFieldOption;
  duplicate: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border ps-2 pe-1 text-xs",
        duplicate
          ? "border-destructive/60 bg-status-danger-soft text-status-danger"
          : "border-border bg-card text-foreground",
      )}
    >
      <button
        type="button"
        onClick={onEdit}
        aria-label={`编辑选项 ${option.label}`}
        className="inline-flex items-center gap-1.5 rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span>{option.label}</span>
        {option.value !== option.label && (
          <code className="font-mono text-xs text-muted-foreground">{option.value}</code>
        )}
      </button>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`删除选项 ${option.label}`}
        className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:text-status-danger focus-visible:outline-2 focus-visible:outline-ring"
      >
        <X aria-hidden="true" className="size-3" />
      </button>
    </span>
  );
}

function InlineOptionEdit({
  option,
  onCommit,
  onCancel,
}: {
  option: AttributeFieldOption;
  onCommit: (next: AttributeFieldOption) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(option);
  const valid = draft.value.trim().length > 0;

  const commit = () => {
    if (!valid) return onCancel();
    onCommit({ value: draft.value.trim(), label: draft.label.trim() || draft.value.trim() });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") commit();
    if (e.key === "Escape") onCancel();
  };

  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-foreground bg-card p-1">
      <Input
        autoFocus
        value={draft.value}
        onChange={(e) => setDraft({ ...draft, value: e.target.value })}
        onKeyDown={onKeyDown}
        placeholder="选项值"
        aria-label="选项值"
        className="h-6 w-24 px-1.5 font-mono text-xs"
      />
      <Input
        value={draft.label}
        onChange={(e) => setDraft({ ...draft, label: e.target.value })}
        onKeyDown={onKeyDown}
        placeholder="显示名"
        aria-label="选项显示名"
        className="h-6 w-24 px-1.5 text-xs"
      />
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        onClick={commit}
        disabled={!valid}
        aria-label="确认选项"
      >
        <Check aria-hidden="true" />
      </Button>
    </span>
  );
}
