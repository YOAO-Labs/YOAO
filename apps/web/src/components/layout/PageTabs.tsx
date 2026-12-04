import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import type { ComponentProps, ReactNode } from "react";
import { Link } from "react-router-dom";
import { TabsTab } from "@ui-sdk/react/tabs";
import { TabsList } from "@/components/shadcn/ui/tabs";
import { Icon, type IconName } from "@/components/ui/Icon";
import { cn } from "@/lib/utils";

const PAGE_TABS_LAYOUT = "mb-5 w-full gap-5";

export function PageTabsList({ className, ...rest }: ComponentProps<typeof TabsList>) {
  return <TabsList data-page-tabs="true" className={cn(PAGE_TABS_LAYOUT, className)} {...rest} />;
}

export type PageTabProps = Omit<ComponentProps<typeof TabsTab>, "children"> & {
  icon?: IconName;
  children: ReactNode;
};

export function PageTab({ icon, children, ...rest }: PageTabProps) {
  return (
    <TabsTab {...rest}>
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
    <ScrollArea
      as="nav"
      data-page-tabs="true"
      aria-label={label}
      className={cn("tab-list", PAGE_TABS_LAYOUT)}
    >
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          aria-current={item.active ? "page" : undefined}
          className="tab-trigger"
        >
          {item.icon && <Icon name={item.icon} size={14} />}
          {item.label}
        </Link>
      ))}
    </ScrollArea>
  );
}
