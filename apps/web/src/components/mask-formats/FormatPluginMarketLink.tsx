import { Link, useInRouterContext, useLocation } from "react-router-dom";

import { usePermissions } from "@/hooks/usePermissions";

const FORMAT_PLUGIN_MARKET_HREF = "/plugins?cat=format_adapter";

function RouterMarketLink({
  label,
  onBeforeNavigate,
}: {
  label: string;
  onBeforeNavigate?: () => void;
}) {
  const location = useLocation();
  const returnTo = `${location.pathname}${location.search}`;
  return (
    <Link
      to={FORMAT_PLUGIN_MARKET_HREF}
      state={returnTo.startsWith("/") && !returnTo.startsWith("//") ? { returnTo } : undefined}
      onClick={() => onBeforeNavigate?.()}
      className="text-xs font-medium text-foreground underline underline-offset-2 hover:text-primary"
    >
      {label}
    </Link>
  );
}

export function FormatPluginMarketLink({
  onBeforeNavigate,
  note,
}: {
  onBeforeNavigate?: () => void;
  note?: string;
}) {
  const { role } = usePermissions();
  const inRouter = useInRouterContext();

  const label =
    role === "super_admin"
      ? "接入自定义格式插件"
      : role === "project_admin"
        ? "查看可用格式插件"
        : null;

  if (!label) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
      {note ? <span>{note}</span> : <span />}
      {inRouter ? (
        <RouterMarketLink label={label} onBeforeNavigate={onBeforeNavigate} />
      ) : (
        <a
          href={FORMAT_PLUGIN_MARKET_HREF}
          onClick={(event) => {
            event.preventDefault();
            onBeforeNavigate?.();
          }}
          className="text-xs font-medium text-foreground underline underline-offset-2 hover:text-primary"
        >
          {label}
        </a>
      )}
    </div>
  );
}
