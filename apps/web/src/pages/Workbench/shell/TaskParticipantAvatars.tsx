import { useQuery } from "@tanstack/react-query";
import { tasksApi } from "@/api/tasks";
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarGroup,
  AvatarImage,
} from "@/components/shadcn/ui/avatar";
import { useAuthStore } from "@/stores/authStore";
import type { TaskResponse, UserBrief } from "@/types";
import { avatarInitial, resolveAvatarUrl } from "@/utils/avatar";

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
  const avatarUrl = resolveAvatarUrl(user.avatar_ref);
  return (
    <Avatar
      size="sm"
      className="size-7 data-[size=sm]:size-7 overflow-visible"
      role="img"
      aria-label={label}
      title={label}
    >
      {avatarUrl && <AvatarImage src={avatarUrl} alt="" className="rounded-full object-cover" />}
      <AvatarFallback className="text-sm group-data-[size=sm]/avatar:text-sm">
        {avatarInitial(user.name, user.email, user.avatar_initial)}
      </AvatarFallback>
      {online && <AvatarBadge className="bg-status-positive ring-card" aria-hidden="true" />}
    </Avatar>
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
    <AvatarGroup
      role="group"
      aria-label="任务负责人"
      className="shrink-0 -space-x-1 *:data-[slot=avatar]:ring-card"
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
    </AvatarGroup>
  );
}
