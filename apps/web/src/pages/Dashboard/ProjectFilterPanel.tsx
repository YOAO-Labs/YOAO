import { useEffect, useState } from "react";

import { FilterCombobox } from "@/components/filters/FilterCombobox";
import { FilterSection } from "@/components/filters/FilterControls";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { Input } from "@/components/shadcn/ui/input";
import { Button } from "@/components/ui/Button";
import { usePermissions } from "@/hooks/usePermissions";
import { useUsers } from "@/hooks/useUsers";
import { useAuthStore } from "@/stores/authStore";
import { PROJECT_DATA_TYPES } from "@/constants/toolUnits";
import { ROLE_LABELS } from "@/constants/roles";
import {
  EMPTY_FILTERS,
  type DashboardDataType,
  type DashboardFilters,
  type DashboardStatus,
} from "./dashboardUrlState";

const STATUS_OPTIONS: { value: DashboardStatus | ""; label: string }[] = [
  { value: "", label: "全部" },
  { value: "in_progress", label: "进行中" },
  { value: "pending_review", label: "待审核" },
  { value: "completed", label: "已完成" },
];

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: DashboardFilters;
  onApply: (next: DashboardFilters) => void;
  count: number;
};

export function ProjectFilterPanel({ open, onOpenChange, initial, onApply, count }: Props) {
  const [draft, setDraft] = useState(initial);
  const { isPersonal } = usePermissions();
  const currentUser = useAuthStore((state) => state.user);
  const usersQuery = useUsers(undefined, !isPersonal);
  const users = usersQuery.data ?? [];
  const statusOptions = isPersonal
    ? STATUS_OPTIONS.filter((status) => status.value !== "pending_review")
    : STATUS_OPTIONS;
  const invalidDateRange = Boolean(
    draft.created_from && draft.created_to && draft.created_from > draft.created_to,
  );

  useEffect(() => {
    if (open) {
      setDraft(initial);
    }
  }, [open, initial]);

  return (
    <FilterPanel
      open={open}
      onOpenChange={onOpenChange}
      trigger={<FilterTrigger size="sm" count={count} countLabel="附加筛选条件（不含状态标签）" />}
      title="高级筛选"
      description="组合条件，点击应用后更新项目列表。"
      className="w-[28rem]"
      footer={
        <div className="flex items-center justify-between gap-2">
          <Button size="sm" variant="ghost" onClick={() => setDraft(EMPTY_FILTERS)}>
            重置
          </Button>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={invalidDateRange}
              onClick={() => {
                if (invalidDateRange) return;
                onApply(draft);
                onOpenChange(false);
              }}
            >
              应用
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <FilterSection title="状态">
          <SegmentedControl
            aria-label="项目状态"
            value={draft.status ?? ""}
            onValueChange={(next) => {
              if (next !== null) setDraft({ ...draft, status: next || undefined });
            }}
            className="flex-wrap"
          >
            {statusOptions.map((status) => (
              <SegmentedControlItem key={status.value} value={status.value}>
                {status.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </FilterSection>
        <FilterSection title="数据类型">
          <FilterCombobox
            mode="multiple"
            label="数据类型"
            placeholder="筛选数据类型"
            options={PROJECT_DATA_TYPES.map((type) => ({
              value: type.id,
              label: type.label,
              description: type.hint,
            }))}
            value={draft.data_type}
            onValueChange={(next) => setDraft({ ...draft, data_type: next as DashboardDataType[] })}
            className="w-full"
          />
        </FilterSection>
        {!isPersonal && (
          <FilterSection title="成员">
            <SegmentedControl
              aria-label="成员范围"
              value={!draft.member_id ? "all" : draft.member_id === currentUser?.id ? "mine" : null}
              onValueChange={(next) => {
                if (next !== null)
                  setDraft({ ...draft, member_id: next === "mine" ? currentUser?.id : undefined });
              }}
            >
              <SegmentedControlItem value="mine" disabled={!currentUser}>
                我参与的
              </SegmentedControlItem>
              <SegmentedControlItem value="all">不限</SegmentedControlItem>
            </SegmentedControl>
            <FilterCombobox
              label="搜索成员"
              placeholder="搜索成员姓名或邮箱"
              emptyText="没有匹配成员"
              options={users.map((user) => ({
                value: user.id,
                label: user.name,
                description: ROLE_LABELS[user.role as keyof typeof ROLE_LABELS] ?? user.role,
                keywords: [user.email ?? "", user.name],
              }))}
              value={draft.member_id ?? null}
              emptyValue={null}
              selectedFallbackLabel={draft.member_id ? "指定成员" : undefined}
              onValueChange={(next) => setDraft({ ...draft, member_id: next ?? undefined })}
              className="w-full"
            />
            {usersQuery.isError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-md bg-status-danger-soft p-2.5 text-xs text-status-danger"
              >
                成员加载失败，已选条件仍保留。
                <Button size="xs" onClick={() => void usersQuery.refetch()}>
                  重试
                </Button>
              </div>
            )}
            {usersQuery.isLoading && (
              <div role="status" className="text-xs text-muted-foreground">
                加载成员…
              </div>
            )}
          </FilterSection>
        )}
        <FilterSection title="创建时间">
          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
            <Input
              type="date"
              aria-label="创建开始日期"
              value={draft.created_from ?? ""}
              onChange={(event) =>
                setDraft({ ...draft, created_from: event.target.value || undefined })
              }
              className="h-(--sc-ctrl-h-sm) min-w-0 text-xs"
            />
            <span className="text-xs text-muted-foreground">至</span>
            <Input
              type="date"
              aria-label="创建结束日期"
              value={draft.created_to ?? ""}
              onChange={(event) =>
                setDraft({ ...draft, created_to: event.target.value || undefined })
              }
              className="h-(--sc-ctrl-h-sm) min-w-0 text-xs"
            />
          </div>
          {invalidDateRange && (
            <p role="alert" className="text-xs text-status-danger">
              开始日期不能晚于结束日期
            </p>
          )}
        </FilterSection>
      </div>
    </FilterPanel>
  );
}
