import type { ComponentProps } from "react";
import type { AttributeField } from "@/api/projects";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/shadcn/ui/popover";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";
import type { CapabilityWarning } from "../state/useCapabilityValidation";

export interface CapabilityWarningsPopoverProps {
  warnings: readonly CapabilityWarning[];
  onFillAttribute?: (field: AttributeField) => void;
  testId?: string;
  side?: ComponentProps<typeof PopoverContent>["side"];
  align?: ComponentProps<typeof PopoverContent>["align"];
  className?: string;
}

export function CapabilityWarningsPopover({
  warnings,
  onFillAttribute,
  testId,
  side = "bottom",
  align = "end",
  className,
}: CapabilityWarningsPopoverProps) {
  if (warnings.length === 0) return null;

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid={testId}
            aria-label={`查看 ${warnings.length} 条模型能力提示`}
            title={`模型能力提示（${warnings.length}）`}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              "inline-flex size-(--sc-ctrl-h-xs) shrink-0 cursor-pointer items-center justify-center rounded-sm border border-transparent text-status-caution transition-colors hover:bg-status-caution-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-[open]:border-border data-[open]:bg-status-caution-soft",
              className,
            )}
          >
            <Icon name="warning" size={14} />
          </button>
        }
      />
      <PopoverContent
        side={side}
        align={align}
        sideOffset={6}
        data-modal=""
        data-testid={testId ? `${testId}-content` : undefined}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        className="z-workbench-modal w-80 max-w-[min(22rem,var(--available-width,calc(100vw-2rem)))] space-y-2 p-(--sc-pad-box-x) text-start text-sm text-foreground"
      >
        <PopoverTitle className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Icon name="warning" size={14} className="shrink-0 text-status-caution" />
          <span>模型能力提示（{warnings.length}）</span>
        </PopoverTitle>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {warnings.map((warning) => (
            <li
              key={warning.key}
              className="flex flex-col items-start gap-1.5 border-t border-border/60 pt-2 text-xs leading-relaxed text-foreground first:border-t-0 first:pt-0"
            >
              <span className="min-w-0 break-words">{warning.message}</span>
              {warning.fillable && onFillAttribute && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onFillAttribute(warning.fillable!)}
                  title="把该属性字段补进项目所有启用工具单位"
                >
                  一键补全
                </Button>
              )}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
