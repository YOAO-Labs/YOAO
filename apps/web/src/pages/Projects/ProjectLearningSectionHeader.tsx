import type { ReactNode } from "react";
import { InfoHintGroup, type InfoHintItem } from "@/components/ui/InfoHint";

export function ProjectLearningSectionHeader({
  id,
  title,
  description,
  hints,
  actions,
}: {
  id?: string;
  title: string;
  description?: ReactNode;
  hints?: readonly InfoHintItem[];
  actions?: ReactNode;
}) {
  return (
    <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <h2 id={id} className="text-sm font-semibold leading-normal">
            {title}
          </h2>
          <InfoHintGroup hints={hints} size="section" />
        </div>
        {description && (
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
