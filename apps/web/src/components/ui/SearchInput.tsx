import type { CSSProperties, KeyboardEventHandler } from "react";
import { Icon } from "./Icon";
import { cn } from "@/lib/utils";
import { useElementStyle } from "./useElementStyle";

interface SearchInputProps {
  placeholder?: string;
  value?: string;
  onChange?: (value: string) => void;
  width?: CSSProperties["width"];
  kbd?: string;
  onClick?: () => void;
  readOnly?: boolean;
  ariaLabel?: string;
  type?: "text" | "search";
  maxLength?: number;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  className?: string;
}

export function SearchInput({
  placeholder = "搜索...",
  value,
  onChange,
  width = 240,
  kbd,
  onClick,
  readOnly,
  ariaLabel,
  type = "text",
  maxLength,
  onKeyDown,
  className,
}: SearchInputProps) {
  const rootRef = useElementStyle<HTMLDivElement>({ width });

  return (
    <div
      ref={rootRef}
      onClick={onClick}
      className={cn(
        "surface-shadow-sm inline-flex h-(--sc-ctrl-h-sm) items-center gap-(--sc-ctrl-gap-sm) rounded-md border border-input bg-card px-(--sc-ctrl-px-sm) py-0 leading-none transition-colors duration-200 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-ring",
        onClick && "hover:border-strong hover:bg-accent",
        onClick && "cursor-pointer",
        className,
      )}
    >
      <Icon name="search" size={14} className="text-muted-foreground" />
      <input
        type={type}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange?.(e.target.value)}
        onKeyDown={onKeyDown}
        maxLength={maxLength}
        readOnly={readOnly}
        className={cn(
          "min-w-0 flex-1 border-0 bg-transparent text-sm leading-none text-foreground outline-none focus-visible:outline-none! placeholder:text-muted-foreground",
          onClick && "cursor-pointer",
        )}
      />
      {kbd && (
        <span className="inline-flex h-5 items-center rounded border border-b-2 border-border bg-muted px-1.5 font-mono text-xs leading-none text-muted-foreground">
          {kbd}
        </span>
      )}
    </div>
  );
}
