import type { ComponentProps } from "react";
import {
  switchThumbClass,
  switchTrackClass,
  type SwitchSize,
} from "@/components/shadcn/ui/switch-appearance";

type WorkbenchSwitchProps = Pick<ComponentProps<"button">, "id" | "aria-label" | "disabled"> & {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  size?: SwitchSize;
};

export function WorkbenchSwitch({
  checked,
  onCheckedChange,
  size = "default",
  ...props
}: WorkbenchSwitchProps) {
  return (
    <button
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      data-slot="switch"
      data-size={size}
      className={switchTrackClass}
    >
      <span data-slot="switch-thumb" className={switchThumbClass} />
    </button>
  );
}
