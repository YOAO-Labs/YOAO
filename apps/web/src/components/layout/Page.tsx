import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

export type PageLayout = "flow" | "fill";

export interface PageProps extends ComponentProps<"div"> {
  layout?: PageLayout;
}

export function Page({ layout = "flow", className, ...rest }: PageProps) {
  return (
    <div
      className={cn(
        "w-full min-w-0 px-7 pb-10 pt-5 text-foreground max-[900px]:px-4 max-[900px]:pb-6 max-[900px]:pt-4",
        layout === "fill" ? "flex h-full flex-col" : "mx-auto max-w-[1480px]",
        className,
      )}
      {...rest}
    />
  );
}

export interface PageHeaderProps {
  title: string;
  description: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
}

export function PageHeader({ title, description, meta, actions, notice }: PageHeaderProps) {
  return (
    <header
      data-slot="page-header"
      className="mb-5 flex flex-wrap items-end justify-between gap-3 max-[900px]:flex-col max-[900px]:items-start"
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-heading font-semibold">{title}</h1>
          {meta}
        </div>
        <p data-slot="page-description" className="mt-1 text-sm text-muted-foreground">
          {description}
        </p>
        {notice}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
