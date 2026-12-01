import type { CSSProperties } from "react";
import { Link } from "react-router-dom";
import { PageSection } from "@/components/layout/PageSection";
import { NAV } from "@/components/shell/navigation";
import { Icon } from "@/components/ui/Icon";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { roleLabel } from "@/constants/roles";
import type { RegistrationDayPoint } from "@/api/dashboard";

export interface OverviewTeamSectionProps {
  totalUsers: number;
  roleDistribution: Record<string, number>;
  registrationSeries: RegistrationDayPoint[];
}

const ACTION_LINK_CLASS =
  "inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

function RegistrationSourceBar({ point, peak }: { point: RegistrationDayPoint; peak: number }) {
  const barRef = useElementStyle<HTMLDivElement>({
    "--registration-open-height": `${(point.open_count / peak) * 80}px`,
    "--registration-invite-height": `${(point.invite_count / peak) * 80}px`,
    "--registration-open-min-height": point.open_count ? "2px" : "0",
    "--registration-invite-min-height": point.invite_count ? "2px" : "0",
  } as CSSProperties);

  return (
    <div
      ref={barRef}
      className="flex flex-1 flex-col justify-end gap-px"
      title={`${point.date}\n邀请 ${point.invite_count} · 开放 ${point.open_count}`}
    >
      <div className="h-[var(--registration-open-height)] min-h-[var(--registration-open-min-height)] rounded-t-sm bg-chart-emerald" />
      <div
        className={`h-[var(--registration-invite-height)] min-h-[var(--registration-invite-min-height)] bg-chart-1 ${point.open_count ? "rounded-none" : "rounded-t-sm"}`}
      />
    </div>
  );
}

export function OverviewTeamSection({
  totalUsers,
  roleDistribution,
  registrationSeries,
}: OverviewTeamSectionProps) {
  const roles = Object.entries(roleDistribution).sort((a, b) => b[1] - a[1]);
  const denom = Math.max(1, totalUsers || roles.reduce((sum, [, count]) => sum + count, 0));

  const totalInvite = registrationSeries.reduce((sum, point) => sum + point.invite_count, 0);
  const totalOpen = registrationSeries.reduce((sum, point) => sum + point.open_count, 0);
  const totalRegistrations = totalInvite + totalOpen;
  const peak = Math.max(1, ...registrationSeries.map((d) => d.invite_count + d.open_count));

  return (
    <PageSection
      title="团队构成与注册"
      actions={
        <>
          <Link to={NAV.adminPeople.path} className={ACTION_LINK_CLASS}>
            {NAV.adminPeople.label}
            <Icon name="chevRight" size={11} />
          </Link>
          <Link to={NAV.users.path} className={ACTION_LINK_CLASS}>
            {NAV.users.label}
            <Icon name="chevRight" size={11} />
          </Link>
        </>
      }
    >
      {roles.length === 0 ? (
        <div className="border-y border-border py-5 text-sm text-muted-foreground">
          暂无活跃用户分布数据
        </div>
      ) : (
        <ul className="m-0 list-none divide-y divide-border border-y border-border p-0">
          {roles.map(([role, count]) => {
            const pct = Math.round((count / denom) * 100);
            return (
              <li key={role} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                <span className="text-foreground">{roleLabel(role)}</span>
                <span className="whitespace-nowrap tabular-nums">
                  <span className="font-medium text-foreground">{count.toLocaleString()} 人</span>
                  <span className="ml-2 text-xs text-muted-foreground">{pct}%</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {totalRegistrations === 0 ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>近 30 天注册来源</span>
          <span>过去 30 天暂无新注册</span>
        </div>
      ) : (
        <div className="mt-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">近 30 天注册来源</span>
            <span className="tabular-nums text-muted-foreground">
              共 {totalRegistrations} 人 · 邀请 {totalInvite} · 开放 {totalOpen}
            </span>
          </div>
          <div className="mb-2 flex h-20 items-end gap-1">
            {registrationSeries.map((point) => (
              <RegistrationSourceBar key={point.date} point={point} peak={peak} />
            ))}
          </div>
          <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
            <span>{registrationSeries[0]?.date}</span>
            <span>{registrationSeries[registrationSeries.length - 1]?.date}</span>
          </div>
          <div className="mt-2 flex gap-4 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm bg-chart-1" />
              邀请注册
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-sm bg-chart-emerald" />
              开放注册
            </span>
          </div>
        </div>
      )}
    </PageSection>
  );
}
