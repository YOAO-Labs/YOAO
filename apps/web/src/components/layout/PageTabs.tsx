import type { ComponentProps, ReactNode } from "react";
import { Link } from "react-router-dom";
import { TabsList, TabsTab } from "@ui-sdk/react/tabs";
import { Icon, type IconName } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

const PAGE_TABS_LIST_CLASS =
  "mb-5 flex w-full shrink-0 items-center justify-start gap-5 overflow-x-auto border-b border-border";

const PAGE_TAB_CLASS =
  "relative inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent bg-transparent px-1 pb-2.5 pt-1 text-sm font-medium text-muted-foreground no-underline transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-selected:border-foreground aria-selected:text-foreground aria-[current=page]:border-foreground aria-[current=page]:text-foreground";

export function PageTabsList({ className, ...rest }: ComponentProps<typeof TabsList>) {
  return (
    <TabsList data-page-tabs="true" className={cn(PAGE_TABS_LIST_CLASS, className)} {...rest} />
  );
}

export type PageTabProps = Omit<ComponentProps<typeof TabsTab>, "children"> & {
  icon?: IconName;
  children: ReactNode;
};

export function PageTab({ icon, className, children, ...rest }: PageTabProps) {
  return (
    <TabsTab className={cn(PAGE_TAB_CLASS, className)} {...rest}>
      {icon && <Icon name={icon} size={14} />}
      {children}
    </TabsTab>
  );
}

export interface PageNavTabItem {
  to: string;
  label: string;
  icon?: IconName;
  active?: boolean;
}

export function PageNavTabs({ label, items }: { label: string; items: PageNavTabItem[] }) {
  return (
    <nav data-page-tabs="true" aria-label={label} className={PAGE_TABS_LIST_CLASS}>
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          aria-current={item.active ? "page" : undefined}
          className={PAGE_TAB_CLASS}
        >
          {item.icon && <Icon name={item.icon} size={14} />}
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
