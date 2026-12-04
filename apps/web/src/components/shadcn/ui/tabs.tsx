import type { ComponentProps } from "react";
import { Tabs as TabsRoot, TabsList as List, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { ScrollArea } from "./scroll-area";

import { cn } from "@/lib/utils";

type StyledProps<P> = Omit<P, "className"> & { className?: string };

function Tabs<T extends string>({
  className,
  onValueChange,
  ...props
}: StyledProps<Omit<ComponentProps<typeof TabsRoot<T>>, "onValueChange">> & {
  onValueChange?: (value: T) => void;
}) {
  return (
    <TabsRoot<T>
      onValueChange={(next) => {
        if (next !== null) onValueChange?.(next);
      }}
      className={cn("group/tabs flex gap-2 data-[orientation=horizontal]:flex-col", className)}
      {...props}
    />
  );
}

function TabsList(props: ComponentProps<typeof List>) {
  return <List render={<ScrollArea />} {...props} />;
}

function TabsTrigger({ className, ...props }: StyledProps<ComponentProps<typeof TabsTab>>) {
  return (
    <TabsTab
      className={cn(
        "group-data-[orientation=vertical]/tabs:justify-start [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: StyledProps<ComponentProps<typeof TabsPanel>>) {
  return <TabsPanel className={cn("flex-1 outline-none", className)} {...props} />;
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
