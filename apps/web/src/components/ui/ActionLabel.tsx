import { Icon } from "./Icon";
import type { DropdownItem } from "./DropdownMenu";

export function ActionLabel({ item }: { item: DropdownItem }) {
  return (
    <>
      {item.icon && <Icon name={item.icon} size={13} />}
      <span className="flex-1">{item.label}</span>
      {item.kbd ? (
        <kbd className="mono rounded border border-b-2 border-border bg-muted px-1.5 py-px text-2xs text-muted-foreground workbench:text-xs">
          {item.kbd}
        </kbd>
      ) : (
        item.active && !item.disabled && <Icon name="check" size={12} />
      )}
    </>
  );
}
