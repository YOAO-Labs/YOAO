import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/react/popover";
import { Progress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";

import { Icon } from "@/components/ui/Icon";
import { useGlobalPreannotationJobs } from "@/hooks/useGlobalPreannotationJobs";

export function PreannotateJobsBadge() {
  const { runningJobs } = useGlobalPreannotationJobs();
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();

  const sorted = useMemo(
    () => [...runningJobs].sort((a, b) => b.receivedAt - a.receivedAt),
    [runningJobs],
  );

  if (runningJobs.length === 0) return null;

  const jumpToProject = (projectId: string) => {
    setOpen(false);
    navigate(`/ai-pre?project_id=${projectId}`);
  };

  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <PopoverTrigger
        title={`${runningJobs.length} 个预标作业进行中`}
        className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border bg-secondary px-2 py-1 text-xs font-semibold leading-[1.2] text-secondary-foreground hover:bg-accent"
      >
        <Icon name="sparkles" size={12} />
        <span>{runningJobs.length}</span>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        collisionPadding={12}
        className="z-notification flex w-[min(400px,calc(100vw-24px))] min-w-0 flex-col gap-1 rounded-md border border-border bg-popover p-2 shadow-lg outline-none"
      >
        <PopoverTitle className="border-b border-border px-2.5 pb-2 pt-1.5 text-xs font-semibold text-muted-foreground">
          预标进行中 ({runningJobs.length})
        </PopoverTitle>
        {sorted.map((j) => {
          const pct = j.total > 0 ? Math.round((j.current / j.total) * 100) : 0;
          const label = j.project_name ?? j.project_id.slice(0, 8);
          return (
            <button
              key={j.job_id}
              type="button"
              onClick={() => jumpToProject(j.project_id)}
              className="flex cursor-pointer appearance-none flex-col items-stretch gap-1 rounded-sm border-0 bg-transparent px-2.5 py-2 text-left text-foreground transition-colors duration-200 hover:bg-muted"
            >
              <div className="flex justify-between gap-3 text-xs font-medium">
                <span className="overflow-hidden text-ellipsis whitespace-nowrap">{label}</span>
                <span className="tabular-nums text-muted-foreground">
                  {j.current}/{j.total} · {pct}%
                </span>
              </div>
              <Progress value={pct} max={100} aria-label={`${label} 预标进度`}>
                <ProgressTrack className="h-[3px] overflow-hidden rounded-[2px] bg-border">
                  <ProgressIndicator className="h-full bg-status-positive transition-[width] duration-200 ease-out" />
                </ProgressTrack>
              </Progress>
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
