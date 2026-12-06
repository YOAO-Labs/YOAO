"use client";

import type { ComponentProps } from "react";
import { Checkbox as CheckboxRoot, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { CheckIcon, MinusIcon } from "lucide-react";

import { cn } from "@/lib/utils";

function Checkbox({
  className,
  ...props
}: Omit<ComponentProps<typeof CheckboxRoot>, "children" | "className"> & { className?: string }) {
  return (
    <CheckboxRoot
      className={cn(
        "sc-checkbox peer size-4 shrink-0 rounded-[4px] border border-input bg-card disabled:cursor-not-allowed disabled:opacity-50 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-indeterminate:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground aria-invalid:border-destructive",
        className,
      )}
      {...props}
    >
      <CheckboxIndicator
        aria-hidden="true"
        className="sc-checkbox-indicator grid place-content-center text-current"
      >
        {({ indeterminate }) =>
          indeterminate ? <MinusIcon className="size-3.5" /> : <CheckIcon className="size-3.5" />
        }
      </CheckboxIndicator>
    </CheckboxRoot>
  );
}

export { Checkbox };
