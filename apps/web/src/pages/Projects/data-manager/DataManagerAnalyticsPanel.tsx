import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import type {
  DataManagerEntityFacets,
  DataManagerEntityScope,
  DataManagerFilterField,
  DataManagerSummary,
} from "@/api/taskViews";
import { cn } from "@/lib/utils";
import { DataManagerCharts } from "./DataManagerCharts";
import { DataManagerAnalyticsContent } from "./DataManagerOverview";

export function DataManagerAnalyticsPanel({
  scope,
  summary,
  facets,
  fields,
  isLoading,
  onSelect,
}: {
  scope: DataManagerEntityScope;
  summary?: DataManagerSummary;
  facets?: DataManagerEntityFacets;
  fields?: DataManagerFilterField[];
  isLoading: boolean;
  onSelect?: (field: string, value: string) => void;
}) {
  return (
    <ScrollArea
      as="section"
      aria-label="当前视图统计"
      className={cn(
        "min-h-0 flex-1 overflow-auto pb-4",
        scope === "tasks" ? "border-t border-border pt-4" : "pt-2",
      )}
    >
      {scope === "tasks" ? (
        <DataManagerAnalyticsContent
          summary={summary}
          isLoading={isLoading}
          fields={fields}
          onSelect={onSelect}
        />
      ) : (
        <DataManagerCharts
          scope={scope}
          facets={facets}
          isLoading={isLoading}
          onSelect={onSelect}
        />
      )}
    </ScrollArea>
  );
}
