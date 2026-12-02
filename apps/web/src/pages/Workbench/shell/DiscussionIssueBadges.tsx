import type { AnnotationFeedback } from "@/api/feedbacks";
import { Badge } from "@/components/ui/Badge";

const statuses = {
  open: ["未解决", "warning"],
  resolved: ["已解决", "success"],
  wont_fix: ["搁置", "default"],
} as const;

const severities = {
  info: ["提示", "accent"],
  warn: ["警告", "warning"],
  blocker: ["阻断", "danger"],
} as const;

export function DiscussionIssueBadges({
  issue,
}: {
  issue: Pick<AnnotationFeedback, "status" | "severity">;
}) {
  const [status, statusTone] = statuses[issue.status];
  const [severity, severityTone] = severities[issue.severity ?? "warn"];
  return (
    <>
      <Badge variant={statusTone} aria-label={`问题状态：${status}`}>
        {status}
      </Badge>
      <Badge variant={severityTone} aria-label={`问题严重度：${severity}`}>
        {severity}
      </Badge>
    </>
  );
}
