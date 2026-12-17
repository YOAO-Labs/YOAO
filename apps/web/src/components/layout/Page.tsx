import type { ComponentProps, ReactNode, Ref } from "react";
import { InfoHintGroup, type InfoHintItem } from "@/components/ui/InfoHint";
import { cn } from "@/lib/utils";

export type PageLayout = "flow" | "fill";

const PAGE_WIDTHS = {
  form: "max-w-[1040px]",
  standard: "max-w-[1480px]",
  wide: "max-w-[1800px]",
  full: "max-w-none",
} as const;

export type PageWidth = keyof typeof PAGE_WIDTHS;

export interface PageProps extends ComponentProps<"div"> {
  layout?: PageLayout;
  width?: PageWidth;
}

export function Page({ layout = "flow", width = "standard", className, ...rest }: PageProps) {
  return (
    <div
      className={cn(
        "mx-auto w-full min-w-0 px-(--sc-pad-page-x) pb-6 pt-(--sc-pad-page-y) text-foreground max-[900px]:px-4 max-[900px]:pb-5 max-[900px]:pt-3",
        PAGE_WIDTHS[width],
        layout === "fill" && "flex h-full min-h-0 flex-col",
        className,
      )}
      {...rest}
    />
  );
}

export interface PageHeaderProps {
  title: string;
  headingId?: string;
  description?: ReactNode;
  hints?: readonly InfoHintItem[];
  meta?: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
}

export function PageHeader({
  title,
  headingId,
  description,
  hints,
  meta,
  actions,
  notice,
  headingRef,
}: PageHeaderProps) {
  return (
    <header
      data-slot="page-header"
      className="mb-3.5 flex shrink-0 flex-wrap items-end justify-between gap-3 max-[900px]:flex-col max-[900px]:items-start"
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h1
            id={headingId}
            ref={headingRef}
            tabIndex={headingRef ? -1 : undefined}
            className="text-heading font-semibold"
          >
            {title}
          </h1>
          <InfoHintGroup hints={hints} size="heading" />
          {meta}
        </div>
        {description && (
          <p data-slot="page-description" className="mt-1 text-sm text-muted-foreground">
            {description}
          </p>
        )}
        {notice}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
