import type { ComponentProps, ReactNode } from "react";

import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/shadcn/ui/tooltip";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

export type InfoHintKind = "help" | "caution";
export type InfoHintSurface = "auto" | "tooltip" | "popover";
export type InfoHintSize = "heading" | "section";

interface InfoHintBase {
  kind: InfoHintKind;
  label: string;
  title?: string;
  surface?: InfoHintSurface;
}

export type InfoHintItem =
  | (InfoHintBase & { content: ReactNode; items?: readonly ReactNode[] })
  | (InfoHintBase & { content?: ReactNode; items: readonly [ReactNode, ...ReactNode[]] });

export type InfoHintProps = InfoHintItem & {
  size?: InfoHintSize;
  side?: ComponentProps<typeof PopoverContent>["side"];
  align?: ComponentProps<typeof PopoverContent>["align"];
  className?: string;
};

const TOOLTIP_MAX_LENGTH = 42;

const TRIGGER_BASE_CLASS =
  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

const KIND_TRIGGER_CLASS: Record<InfoHintKind, string> = {
  help: "text-muted-foreground hover:bg-accent hover:text-foreground data-[open]:bg-accent data-[open]:text-foreground",
  caution: "text-status-caution hover:bg-status-caution-soft data-[open]:bg-status-caution-soft",
};

const KIND_ICON_NAME = {
  help: "circleHelp",
  caution: "circleAlert",
} as const;

const KIND_DEFAULT_TITLE: Record<InfoHintKind, string> = {
  help: "说明",
  caution: "注意事项",
};

function shouldUsePopover({ surface = "auto", title, content, items }: InfoHintItem): boolean {
  if (surface === "popover") return true;
  if (surface === "tooltip") return false;
  if (title || (items && items.length > 0)) return true;
  if (typeof content !== "string") return true;
  return content.length > TOOLTIP_MAX_LENGTH || content.includes("\n");
}

export function InfoHint(props: InfoHintProps) {
  const {
    kind,
    label,
    title,
    content,
    items,
    size = "section",
    side = "bottom",
    align = "start",
    className,
  } = props;

  const iconName = KIND_ICON_NAME[kind];
  const iconSize = size === "heading" ? 16 : 14;
  const triggerClass = cn(TRIGGER_BASE_CLASS, KIND_TRIGGER_CLASS[kind], className);
  const triggerButton = (
    <button
      type="button"
      aria-label={label}
      data-slot="info-hint-trigger"
      data-hint-kind={kind}
      className={triggerClass}
    >
      <Icon name={iconName} size={iconSize} />
    </button>
  );

  if (!shouldUsePopover(props)) {
    return (
      <Tooltip toggleable delay={180} closeDelay={100}>
        <TooltipTrigger render={triggerButton} />
        <TooltipContent
          side={side}
          align={align}
          className="max-w-[min(22rem,var(--available-width))] text-pretty"
        >
          {content}
        </TooltipContent>
      </Tooltip>
    );
  }

  const headingText = title ?? (items && items.length > 0 ? KIND_DEFAULT_TITLE[kind] : undefined);

  return (
    <Popover openOnHover delay={220} closeDelay={160}>
      <PopoverTrigger render={triggerButton} />
      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        className="w-auto max-w-[min(22rem,var(--available-width,calc(100vw-2rem)))] space-y-1.5 text-start text-xs leading-relaxed text-body"
      >
        {headingText && (
          <PopoverTitle className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Icon
              name={iconName}
              size={14}
              className={kind === "caution" ? "text-status-caution" : "text-muted-foreground"}
            />
            <span>{headingText}</span>
          </PopoverTitle>
        )}
        {content && <p className="m-0 text-xs leading-relaxed text-body">{content}</p>}
        {items && items.length > 0 && (
          <ul className="m-0 list-disc space-y-1 pl-4 text-xs leading-relaxed text-body">
            {items.map((item, index) => (
              <li key={typeof item === "string" ? item : `hint-item-${index}`}>{item}</li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function InfoHintGroup({
  hints,
  size = "section",
  className,
}: {
  hints?: readonly InfoHintItem[];
  size?: InfoHintSize;
  className?: string;
}) {
  if (!hints || hints.length === 0) return null;
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-0.5", className)}>
      {hints.map((hint) => (
        <InfoHint key={`${hint.kind}:${hint.label}`} {...hint} size={size} />
      ))}
    </span>
  );
}
