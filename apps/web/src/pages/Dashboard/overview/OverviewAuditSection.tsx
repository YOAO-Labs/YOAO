import { useState } from "react";
import { Link } from "react-router-dom";
import { PageSection } from "@/components/layout/PageSection";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { NAV } from "@/components/shell/navigation";
import { Avatar } from "@/components/ui/Avatar";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { useAuditLogs } from "@/hooks/useAudit";
import { auditActionLabel, auditTargetTypeLabel } from "@/utils/auditLabels";

type AuditScope = "changes" | "all";

const ACTION_LINK_CLASS =
  "inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}

export function OverviewAuditSection() {
  const [scope, setScope] = useState<AuditScope>("changes");
  const { data: audit, isLoading } = useAuditLogs({ page: 1, page_size: 20, business_only: true });

  const items = audit?.items ?? [];
  const visibleItems = (
    scope === "changes" ? items.filter((item) => !item.action.startsWith("auth.")) : items
  ).slice(0, 6);

  return (
    <PageSection
      title="近期业务活动"
      actions={
        <>
          <SegmentedControl
            aria-label="活动筛选"
            value={scope}
            onValueChange={(next) => {
              if (next === "changes" || next === "all") setScope(next);
            }}
          >
            <SegmentedControlItem value="changes">关键变更</SegmentedControlItem>
            <SegmentedControlItem value="all">全部事件</SegmentedControlItem>
          </SegmentedControl>
          <Link to={NAV.audit.path} className={ACTION_LINK_CLASS}>
            查看全部
            <Icon name="chevRight" size={11} />
          </Link>
        </>
      }
    >
      {isLoading && items.length === 0 ? (
        <div className="border-y border-border py-6 text-center text-sm text-muted-foreground">
          加载中...
        </div>
      ) : items.length === 0 ? (
        <div className="border-y border-border py-6 text-center text-sm text-muted-foreground">
          暂无业务事件
        </div>
      ) : scope === "changes" && visibleItems.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-5 text-sm text-muted-foreground">
          <span>最近 20 条记录均为登录或退出事件</span>
          <Button size="sm" variant="ghost" onClick={() => setScope("all")}>
            查看全部事件
          </Button>
        </div>
      ) : (
        <ul className="m-0 list-none divide-y divide-border border-y border-border p-0">
          {visibleItems.map((item) => {
            const targetLabel = item.target_type ? auditTargetTypeLabel(item.target_type) : null;
            return (
              <li key={item.id} className="flex items-center gap-2.5 py-2.5 text-sm">
                <Avatar initial={(item.actor_email ?? "?").slice(0, 1).toUpperCase()} size="sm" />
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="max-w-[180px] truncate font-medium">
                    {item.actor_email ?? "匿名"}
                  </span>
                  <Badge>{auditActionLabel(item.action)}</Badge>
                  {targetLabel && (
                    <span className="text-xs text-muted-foreground">{targetLabel}</span>
                  )}
                  {item.target_id && (
                    <CopyValueButton
                      value={item.target_id}
                      kind="id"
                      label={`复制${targetLabel ?? "目标"} ID`}
                    />
                  )}
                </div>
                <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  {relativeTime(item.created_at)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </PageSection>
  );
}
