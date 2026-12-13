import { useQuery } from "@tanstack/react-query";
import { tasksApi } from "@/api/tasks";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { useAuthStore } from "@/stores/authStore";
import type { TaskResponse, UserBrief } from "@/types";

function ParticipantAvatar({
  user,
  role,
  online,
}: {
  user: UserBrief;
  role: string;
  online: boolean;
}) {
  const name = user.name || user.email;
  const label = `${role}：${name}${online ? "（在线）" : ""}`;
  return (
    <span
      data-slot="avatar"
      className="relative inline-flex size-(--sc-ctrl-h-xs) shrink-0 rounded-full"
      role="img"
      aria-label={label}
      title={label}
    >
      <UserAvatar
        user={user}
        size="md"
        className="size-full border-0 text-sm font-normal text-muted-foreground"
      />
      {online && (
        <span
          aria-hidden="true"
          className="absolute right-0 bottom-0 size-2 rounded-full bg-status-positive ring-2 ring-card"
        />
      )}
    </span>
  );
}

const PRESENCE_REFRESH_MS = 30_000;

export function TaskParticipantAvatars({ task }: { task: TaskResponse }) {
  const sessionId = useAuthStore((state) => state.sessionId);
  const { id, assignee, reviewer } = task;
  const { data: onlineUserIds, isSuccess } = useQuery({
    queryKey: ["task-participant-presence", sessionId, id, assignee?.id, reviewer?.id],
    queryFn: ({ signal }) => tasksApi.getParticipantPresence(id, { signal }),
    enabled: !!sessionId,
    staleTime: PRESENCE_REFRESH_MS,
    refetchInterval: PRESENCE_REFRESH_MS,
  });
  const sameParticipant = assignee?.id === reviewer?.id;

  return (
    <div
      data-slot="avatar-group"
      role="group"
      aria-label="任务负责人"
      className="flex shrink-0 -space-x-1 *:ring-2 *:ring-card"
    >
      {assignee && (
        <ParticipantAvatar
          user={assignee}
          role={sameParticipant ? "标注、审核" : "标注"}
          online={isSuccess && onlineUserIds.includes(assignee.id)}
        />
      )}
      {reviewer && !sameParticipant && (
        <ParticipantAvatar
          user={reviewer}
          role="审核"
          online={isSuccess && onlineUserIds.includes(reviewer.id)}
        />
      )}
    </div>
  );
}
