import { useId, type ReactNode } from "react";
import { InfoHintGroup, type InfoHintItem } from "@/components/ui/InfoHint";
import { cn } from "@/lib/utils";

export interface PageSectionProps {
  title: string;
  description?: ReactNode;
  hints?: readonly InfoHintItem[];
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function PageSection({
  title,
  description,
  hints,
  badge,
  actions,
  children,
  className,
}: PageSectionProps) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={cn("min-w-0", className)}>
      <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 id={headingId} className="text-sm font-semibold">
              {title}
            </h2>
            <InfoHintGroup hints={hints} size="section" />
            {badge}
          </div>
          {description && <p className="mt-1 text-xs text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
