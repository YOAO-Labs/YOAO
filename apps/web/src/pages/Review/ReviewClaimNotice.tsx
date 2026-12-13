import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";

export function ReviewClaimNotice({
  message,
  retry,
}: {
  message: string | null;
  retry?: () => void;
}) {
  if (!message) return null;
  return (
    <div className="flex min-h-(--sc-ctrl-h-sm) shrink-0 items-center gap-1.5 border-b border-border bg-status-caution-soft px-3.5 py-px text-sm text-status-caution">
      <Icon name="warning" size={14} />
      <span role="status" className="flex-1">
        {message}
      </span>
      {retry && (
        <Button size="xs" onClick={retry}>
          重试认领
        </Button>
      )}
    </div>
  );
}
