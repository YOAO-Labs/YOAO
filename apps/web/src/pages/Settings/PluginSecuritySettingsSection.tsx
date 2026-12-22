import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";

import { PLUGIN_SETTINGS_QUERY_KEY, pluginSettingsApi } from "@/api/pluginSettings";
import { Alert, AlertDescription, AlertTitle } from "@/components/shadcn/ui/alert";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";

export function PluginSecuritySettingsSection(): ReactNode {
  const query = useQuery({
    queryKey: PLUGIN_SETTINGS_QUERY_KEY,
    queryFn: ({ signal }) => pluginSettingsApi.get({ signal }),
  });

  if (query.isError) {
    return (
      <section aria-labelledby="plugin-runtime-readiness-title" className="flex flex-col gap-3">
        <div className="border-b border-border pb-3">
          <h3 id="plugin-runtime-readiness-title" className="m-0 text-sm font-semibold">
            插件运行状态（只读）
          </h3>
        </div>
        <Alert variant="destructive">
          <Icon name="warning" />
          <AlertTitle>无法读取插件运行状态</AlertTitle>
          <AlertDescription>
            <CopyableError
              message={query.error instanceof Error ? query.error.message : "请刷新重试"}
            />
          </AlertDescription>
        </Alert>
        <Button className="self-start" onClick={() => void query.refetch()}>
          重试
        </Button>
      </section>
    );
  }

  const data = query.data;
  const isStrict = data?.readiness.plugin_security_profile === "strict";
  const trustedNetworks = data?.readiness.trusted_internal_networks ?? [];

  return (
    <section aria-labelledby="plugin-runtime-readiness-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h3
            id="plugin-runtime-readiness-title"
            className="m-0 text-sm font-semibold text-foreground"
          >
            插件运行状态（只读）
          </h3>
          <p className="m-0 max-w-prose text-xs text-muted-foreground">
            查看训练执行器与通知巡检的当前运行参数。
          </p>
        </div>
        <Link
          to="/plugins?tab=governance"
          className="inline-flex h-(--sc-ctrl-h-sm) shrink-0 items-center gap-1 rounded-md border border-strong bg-transparent px-(--sc-ctrl-px-sm) text-xs leading-none font-medium text-foreground no-underline hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          前往插件市场治理台
          <Icon name="arrowRight" size={12} />
        </Link>
      </div>

      {query.isPending || !data ? (
        <div role="status" className="py-2 text-sm text-muted-foreground">
          正在加载插件运行状态…
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={data.readiness.training_enabled ? "success" : "outline"} dot>
              在线学习与训练执行器 {data.readiness.training_enabled ? "已开启" : "未开启"}
            </Badge>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 font-sans text-xs tabular-nums text-muted-foreground">
            <span>训练心跳超时：{data.readiness.training_heartbeat_timeout_seconds} 秒</span>
            <span>
              通知地址验证限流：{data.readiness.notification_channel_verify_rate_limit_per_minute}{" "}
              次/分钟
            </span>
            <span>
              通知投递巡检间隔：{data.readiness.notification_channel_sweep_interval_seconds} 秒
            </span>
          </div>
          {isStrict && (
            <div className="flex flex-col gap-1 border-t border-border pt-3 text-xs text-muted-foreground">
              <p className="m-0">
                当前部署处于运维配置的严格安全模式：接入外部推理服务需提供 Bearer
                Token，且仅放行已配置的可信内网网段。
              </p>
              {trustedNetworks.length > 0 ? (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>可信内网网段：</span>
                  {trustedNetworks.map((network) => (
                    <code key={network} className="font-mono text-foreground">
                      {network}
                    </code>
                  ))}
                </div>
              ) : (
                <p className="m-0">当前未配置额外可信内网网段。</p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
