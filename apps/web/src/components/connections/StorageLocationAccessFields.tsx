import { useId, useMemo, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { usersApi, type UserResponse } from "@/api/users";
import { Button } from "@/components/ui/Button";
import { VirtualListFooter } from "@/components/ui/VirtualListFooter";
import { useVirtualInfiniteList } from "@/hooks/useVirtualInfiniteList";
import { verifiedContentError } from "@/hooks/useVerifiedImage";

const field =
  "h-(--sc-ctrl-h-md) min-w-0 rounded-md border border-input bg-background px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground";

export function StorageLocationAccessFields({
  session,
  scope,
  userIds,
  disabled,
  onScope,
  onUsers,
}: {
  session: string | number | null;
  scope: "restricted" | "global";
  userIds: string[];
  disabled: boolean;
  onScope: (scope: "restricted" | "global") => void;
  onUsers: (ids: string[]) => void;
}) {
  const scopeHint = useId();
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const [search, setSearch] = useState("");
  const users = useInfiniteQuery({
    queryKey: ["storage-grant-users", session, search],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      usersApi.page(
        {
          role: "project_admin",
          status: "active",
          search: search || undefined,
          limit: 20,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        signal,
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: scope === "restricted",
  });
  const loadedUsers = useMemo(() => {
    const seen = new Set<string>();
    const out: UserResponse[] = [];
    for (const page of users.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [users.data]);
  const totalUsers = users.data?.pages[0]?.total ?? null;
  const { sentinelRef } = useVirtualInfiniteList({
    itemCount: loadedUsers.length,
    estimateSize: 32,
    hasNextPage: Boolean(users.hasNextPage),
    isFetchingNextPage: users.isFetchingNextPage,
    isFetchNextPageError: users.isFetchNextPageError,
    fetchNextPage: () => users.fetchNextPage(),
    resetKey: `${session ?? ""}:${search}`,
    scrollElementRef,
    enabled: scope === "restricted" && !users.isPending,
  });

  return (
    <fieldset disabled={disabled} className="mt-3 min-w-0 text-sm">
      <legend className="mb-2 font-medium">位置使用范围</legend>
      <label className="grid gap-1">
        使用范围
        <select
          aria-describedby={scopeHint}
          className={field}
          value={scope}
          onChange={(e) => onScope(e.target.value as "restricted" | "global")}
        >
          <option value="restricted">仅指定的数据管理员</option>
          <option value="global">所有数据管理员</option>
        </select>
      </label>
      <p id={scopeHint} className="mt-2 text-xs leading-relaxed text-muted-foreground">
        超级管理员始终可用。此授权允许项目管理员为自己创建的数据集接入该位置，不授予其他数据集的管理权。标注员通过分配任务读取图片。
      </p>
      {scope === "restricted" && (
        <>
          <label className="mt-2 grid gap-1">
            搜索可授权的数据管理员
            <input
              className={field}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="姓名或邮箱"
            />
          </label>
          <div className="my-2 flex items-center gap-2">
            <span>已授权 {userIds.length} 人，可搜索后取消勾选</span>
            <Button
              size="sm"
              disabled={disabled || userIds.length === 0}
              onClick={() => onUsers([])}
            >
              清空人员授权
            </Button>
          </div>
          {users.isPending ? (
            <p role="status">正在加载人员…</p>
          ) : (
            <div ref={scrollElementRef} className="max-h-60 overflow-y-auto overscroll-contain">
              <div className="grid gap-2 sm:grid-cols-2">
                {loadedUsers.map((user) => (
                  <label key={user.id} className="flex min-w-0 items-start gap-2">
                    <input
                      type="checkbox"
                      checked={userIds.includes(user.id)}
                      onChange={(e) =>
                        onUsers(
                          e.target.checked
                            ? [...userIds, user.id]
                            : userIds.filter((id) => id !== user.id),
                        )
                      }
                    />
                    <span className="min-w-0 break-words">
                      {user.name} · {user.email}
                    </span>
                  </label>
                ))}
                {loadedUsers.length === 0 && !users.error && <p>没有匹配的数据管理员</p>}
              </div>
              <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />
              <VirtualListFooter
                loadedCount={loadedUsers.length}
                total={totalUsers}
                hasNextPage={Boolean(users.hasNextPage)}
                isFetchingNextPage={users.isFetchingNextPage}
                isFetchNextPageError={users.isFetchNextPageError}
                onRetryNextPage={() => void users.fetchNextPage()}
                onLoadMore={() => void users.fetchNextPage()}
                loadMoreLabel="加载更多人员"
                className="mt-2 px-0 py-1.5"
              />
            </div>
          )}
          {users.error && !users.isFetchNextPageError && (
            <p role="alert" className="text-status-danger">
              {verifiedContentError(users.error)}
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}
