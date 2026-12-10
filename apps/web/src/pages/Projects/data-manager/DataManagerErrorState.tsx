import { AlertCircle, RefreshCw } from "lucide-react";

import { Button } from "@/components/shadcn/ui/button";
import { cn } from "@/lib/utils";

export interface DataManagerErrorStateProps {
  title: string;
  description?: string;
  onRetry?: () => void;
  retryLabel?: string;
  className?: string;
}

export function DataManagerErrorState({
  title,
  description,
  onRetry,
  retryLabel = "重试加载",
  className,
}: DataManagerErrorStateProps) {
  return (
    <section
      role="alert"
      className={cn(
        "rounded-md border border-status-danger/30 bg-status-danger-soft px-(--sc-pad-panel) py-(--sc-pad-panel)",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-danger" />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-status-danger">{title}</h2>
            {description && <p className="mt-1 text-xs text-status-danger">{description}</p>}
          </div>
        </div>
        {onRetry && (
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            <RefreshCw aria-hidden="true" className="size-3.5" />
            {retryLabel}
          </Button>
        )}
      </div>
    </section>
  );
}
