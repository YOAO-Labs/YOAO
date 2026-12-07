import {
  Children,
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { useAppMotion } from "@/components/motion/MotionRuntimeContext";
import { cn } from "@/lib/utils";

import { Button } from "./Button";

export type SelectionCheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  indeterminate?: boolean;
};

export const SelectionCheckbox = forwardRef<HTMLInputElement, SelectionCheckboxProps>(
  function SelectionCheckbox({ indeterminate = false, className, ...props }, forwardedRef) {
    const innerRef = useRef<HTMLInputElement | null>(null);

    const setRef = useCallback(
      (node: HTMLInputElement | null) => {
        innerRef.current = node;
        if (typeof forwardedRef === "function") {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef],
    );

    useLayoutEffect(() => {
      if (innerRef.current) {
        innerRef.current.indeterminate = Boolean(indeterminate);
      }
    }, [indeterminate]);

    return (
      <input
        ref={setRef}
        type="checkbox"
        className={cn(
          "size-3.5 shrink-0 cursor-pointer align-middle accent-primary disabled:cursor-not-allowed disabled:opacity-50",
          className,
        )}
        {...props}
      />
    );
  },
);

export type SelectionBarPlacement = "dock" | "floating" | "inline";

export type SelectionBarClearButtonProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "type" | "onClick" | "children" | "disabled" | "aria-label"
> & {
  [key: `data-${string}`]: string | undefined;
};

export interface SelectionBarProps {
  count: number;
  label: ReactNode;
  hint?: ReactNode;
  onClear?: () => void;
  clearLabel?: string;
  clearAriaLabel?: string;
  clearDisabled?: boolean;
  clearButtonProps?: SelectionBarClearButtonProps;
  placement?: SelectionBarPlacement;
  compact?: boolean;
  role?: "region" | "toolbar" | "group";
  ariaLabel?: string;
  children?: ReactNode;
  className?: string;
}

function getWrapperClassName(placement: SelectionBarPlacement, compact: boolean): string {
  switch (placement) {
    case "inline":
      return "shrink-0";
    case "dock":
      return compact
        ? "pointer-events-none absolute inset-x-2 bottom-2 z-local-overlay flex justify-center"
        : "pointer-events-none absolute inset-x-3 bottom-3 z-local-overlay flex justify-center";
    case "floating":
      return "pointer-events-none fixed inset-x-4 bottom-16 z-local-overlay flex justify-center sm:bottom-5";
    default: {
      const _exhaustive: never = placement;
      return _exhaustive;
    }
  }
}

export function SelectionBar({
  count,
  label,
  hint,
  onClear,
  clearLabel = "清除选择",
  clearAriaLabel,
  clearDisabled = false,
  clearButtonProps,
  placement = "dock",
  compact = false,
  role = "region",
  ariaLabel = "批量操作",
  children,
  className,
}: SelectionBarProps) {
  const appMotion = useAppMotion();
  const open = count > 0;

  if (!appMotion && !open) return null;

  const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";
  const hasActions = Boolean(children) && Children.toArray(children).length > 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented && onClear && !clearDisabled) {
      event.stopPropagation();
      onClear();
    }
  };

  const wrapperClassName = getWrapperClassName(placement, compact);
  const surfaceClassName = cn(
    "flex max-w-full flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3 py-1.5 text-xs text-foreground",
    placement === "inline"
      ? "border-b border-border sm:px-4"
      : cn(
          "pointer-events-auto rounded-lg border border-strong bg-popover/95 shadow-lg backdrop-blur-overlay",
          !appMotion &&
            "animate-in fade-in-0 slide-in-from-bottom-2 duration-150 motion-reduce:animate-none",
        ),
    compact && "gap-x-2 px-2.5 py-1",
    className,
  );

  const innerContent = (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <span className="font-sans font-medium tabular-nums text-foreground">{label}</span>
        {hasHint ? <span className="text-muted-foreground">{hint}</span> : null}
      </div>
      {hasActions ? (
        <>
          <span aria-hidden="true" className="hidden h-4 w-px shrink-0 bg-border sm:block" />
          <div className="flex flex-wrap items-center gap-1.5">{children}</div>
        </>
      ) : null}
      {onClear ? (
        <Button
          {...clearButtonProps}
          type="button"
          size={compact ? "xs" : "sm"}
          variant="ghost"
          disabled={clearDisabled}
          aria-label={clearAriaLabel}
          onClick={onClear}
        >
          {clearLabel}
        </Button>
      ) : null}
    </>
  );

  if (appMotion) {
    return (
      <appMotion.SelectionBarMotion
        open={open}
        wrapperClassName={wrapperClassName}
        placement={placement}
        role={role}
        ariaLabel={ariaLabel}
        className={surfaceClassName}
        onKeyDown={handleKeyDown}
      >
        {innerContent}
      </appMotion.SelectionBarMotion>
    );
  }

  return (
    <div className={wrapperClassName}>
      <div
        role={role}
        aria-label={ariaLabel}
        data-slot="selection-bar"
        data-placement={placement}
        onKeyDown={handleKeyDown}
        className={surfaceClassName}
      >
        {innerContent}
      </div>
    </div>
  );
}
