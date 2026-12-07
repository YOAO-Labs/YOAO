import { useId, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { datasetsApi } from "@/api/datasets";
import { AsyncPaginatedCombobox } from "@/components/ui/AsyncPaginatedCombobox";
import { Button } from "@/components/ui/Button";
import { useSessionRevision } from "@/hooks/useSessionGuard";
import { useAuthStore } from "@/stores/authStore";
import { ApiError } from "@/api/client";

const PAGE_SIZE = 20;

interface Props {
  datasetId: string;
  sceneId?: string;
  onChange: (id: string | undefined) => void;
}

export function DatasetSceneFilter(props: Props) {
  const revision = useSessionRevision();
  return <SceneFilterOwner key={`${revision}/${props.datasetId}`} {...props} revision={revision} />;
}

function SceneFilterOwner({
  datasetId,
  sceneId,
  onChange,
  revision,
}: Props & { revision: number }) {
  const hint = useId();
  const actor = useAuthStore((state) => state.user?.id);
  const session = useAuthStore((state) => state.sessionId);
  const [search, setSearch] = useState("");

  const optionsQuery = useInfiniteQuery({
    queryKey: [
      "dataset-scene-options",
      actor,
      session,
      revision,
      datasetId,
      search.trim(),
      sceneId,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      datasetsApi.sceneOptions(
        datasetId,
        {
          limit: PAGE_SIZE,
          cursor: pageParam,
          search: search.trim() || undefined,
          selected_id: sceneId,
        },
        { signal },
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
    enabled: !!datasetId,
  });

  const denied =
    optionsQuery.error instanceof ApiError && [401, 403, 404].includes(optionsQuery.error.status);
  const pages = denied ? undefined : optionsQuery.data?.pages;
  const firstPage = pages?.[0];

  const choices = useMemo(() => {
    const seen = new Set<string>();
    const list: { id: string; display_id: string; name: string }[] = [];
    if (firstPage?.selected) {
      seen.add(firstPage.selected.id);
      list.push(firstPage.selected);
    }
    for (const page of pages ?? []) {
      for (const scene of page.items) {
        if (!seen.has(scene.id)) {
          seen.add(scene.id);
          list.push(scene);
        }
      }
    }
    return list.map((scene) => ({
      value: scene.id,
      label: scene.name,
      keywords: [scene.display_id, scene.id],
    }));
  }, [firstPage?.selected, pages]);

  const total = firstPage?.total ?? null;

  return (
    <div className="space-y-1.5">
      <AsyncPaginatedCombobox
        label="Scene 筛选"
        hideLabel
        size="sm"
        value={sceneId ?? ""}
        onValueChange={(next) => onChange(next || undefined)}
        staticOptions={[{ value: "", label: "全部 Scene" }]}
        options={choices}
        selectedFallbackLabel={sceneId ? "指定 Scene" : undefined}
        placeholder="按 Scene 名称查找或选择"
        emptyText={search.trim() ? "没有匹配的 Scene 选项。" : "暂无 Scene 选项。"}
        describedBy={hint}
        clearable={Boolean(sceneId)}
        clearLabel="清除 Scene 筛选"
        search={search}
        onSearchChange={(next) => setSearch(next)}
        loading={
          optionsQuery.isPending || (optionsQuery.isFetching && !optionsQuery.isFetchingNextPage)
        }
        loadingMore={optionsQuery.isFetchingNextPage}
        hasMore={Boolean(optionsQuery.hasNextPage)}
        onLoadMore={() => void optionsQuery.fetchNextPage()}
        loadMoreLabel="加载更多 Scene"
        total={total ?? undefined}
        className="w-full"
      />
      <p id={hint} className="mt-2 text-xs leading-relaxed text-muted-foreground">
        Scene 条件按场景 ID
        筛选，包含同场景的多模态与校准成员。查找或加载更多只改变选项，保留当前筛选。
      </p>
      {optionsQuery.isPending && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          正在读取 Scene 选项…
        </p>
      )}
      {optionsQuery.error && (
        <p role="alert" className="mt-2 text-xs leading-relaxed text-status-danger">
          Scene 选项读取失败，当前筛选已保留。请重试，或选择全部 Scene 清除此条件。
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void optionsQuery.refetch()}
          >
            重试选项
          </Button>
        </p>
      )}
      {firstPage && total === 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          {search.trim() ? "没有匹配的 Scene 选项。" : "暂无 Scene 选项。"}
        </p>
      )}
    </div>
  );
}
