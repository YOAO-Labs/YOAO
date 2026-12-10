interface DecisionCommentPresetsProps {
  presets: readonly string[];
  value: string;
  onChange: (value: string) => void;
}

export function DecisionCommentPresets({ presets, value, onChange }: DecisionCommentPresetsProps) {
  return (
    <div className="grid gap-1.5" data-testid="decision-dialog-presets">
      <span className="text-xs font-medium text-muted-foreground">快捷说明</span>
      <div className="flex flex-wrap gap-1.5">
        {presets.map((preset) => (
          <button
            key={preset}
            type="button"
            className="sc-press inline-flex h-(--sc-ctrl-h-xs) cursor-pointer items-center rounded-md border border-border bg-muted/50 px-(--sc-ctrl-px-xs) text-xs leading-none text-muted-foreground hover:border-strong hover:bg-accent hover:text-foreground"
            onClick={() => {
              const text = value.trim();
              if (!text.includes(preset)) onChange(text ? `${text}；${preset}` : preset);
            }}
          >
            + {preset}
          </button>
        ))}
      </div>
    </div>
  );
}
