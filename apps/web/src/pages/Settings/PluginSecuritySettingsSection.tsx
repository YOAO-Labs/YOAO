import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ApiError } from "@/api/client";
import {
  PLUGIN_SETTINGS_QUERY_KEY,
  pluginSettingsApi,
  type PluginAllowlistGroup,
  type PluginAllowlistItem,
} from "@/api/pluginSettings";
import { Alert, AlertDescription, AlertTitle } from "@/components/shadcn/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Input } from "@/components/shadcn/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { useToastStore } from "@/components/ui/Toast";

const GROUP_LABELS: Record<PluginAllowlistGroup, string> = {
  inference: "推理插件",
  format_adapter: "格式适配器",
  notification_channel: "通知渠道",
  catalog: "URL 插件源",
};

function validateHostEntry(raw: string, allowLoopback: boolean): string | null {
  const entry = raw.trim();
  if (!entry) return "请输入主机名、单 IP 或 CIDR";
  if (entry.length > 253) return "单条不能超过 253 个字符";
  if (entry.includes("://")) return "请只输入主机名或 IP，不要包含 URL scheme";
  if (entry.includes("*")) return "不支持 * 通配符，后缀域名请写成 .example.com";
  if (entry.includes("\\")) return "条目不能包含路径";
  if (/^[^:]+:\d+$/.test(entry)) return "条目不能包含端口";
  if (entry === ".") return "后缀域名不能为空";
  if (entry.includes("/") && !/^[0-9a-fA-F:.]+\/\d{1,3}$/.test(entry)) {
    return "CIDR 格式无效";
  }
  const lower = entry.toLowerCase();
  if (
    !allowLoopback &&
    (lower === "localhost" ||
      lower.endsWith(".localhost") ||
      lower === "127.0.0.1" ||
      lower === "::1")
  ) {
    return "该白名单不允许放行回环地址（仅推理或格式适配器本机回环白名单允许）";
  }
  return null;
}

function normalizeEntry(raw: string): string {
  const entry = raw.trim();
  if (entry.includes(":") || entry.includes("/")) return entry;
  const suffix = entry.startsWith(".");
  const domain = (suffix ? entry.slice(1) : entry).replace(/\.$/, "").toLowerCase();
  return suffix ? `.${domain}` : domain;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function AllowlistEditorBlock({
  item,
  version,
  onSaved,
}: {
  item: PluginAllowlistItem;
  version: string;
  onSaved: () => void;
}): ReactNode {
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const allowLoopback =
    item.key === "inference_plugin_loopback_host_allowlist" ||
    item.key === "format_adapter_loopback_host_allowlist" ||
    item.key === "format_adapter_allow_insecure_http_hosts";

  const [entries, setEntries] = useState<string[]>(item.entries);
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    setEntries(item.entries);
  }, [item.entries, version]);

  const updateMut = useMutation({
    mutationFn: (nextEntries: string[]) =>
      pluginSettingsApi.updateAllowlists({
        expected_version: version,
        allowlists: { [item.key]: nextEntries },
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(PLUGIN_SETTINGS_QUERY_KEY, updated);
      pushToast({ msg: `已保存「${item.label}」`, kind: "success" });
      onSaved();
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        void queryClient.invalidateQueries({ queryKey: PLUGIN_SETTINGS_QUERY_KEY });
        pushToast({ msg: "插件白名单已被其他管理员更新，已自动刷新最新值", kind: "warning" });
        return;
      }
      pushToast({
        msg: `保存「${item.label}」失败`,
        sub: err instanceof Error ? err.message : "请检查条目格式后重试",
        kind: "warning",
      });
    },
  });

  const resetMut = useMutation({
    mutationFn: () => pluginSettingsApi.resetAllowlist(item.key, version),
    onSuccess: (updated) => {
      queryClient.setQueryData(PLUGIN_SETTINGS_QUERY_KEY, updated);
      pushToast({ msg: `已恢复「${item.label}」部署默认`, kind: "success" });
      onSaved();
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        void queryClient.invalidateQueries({ queryKey: PLUGIN_SETTINGS_QUERY_KEY });
        pushToast({ msg: "插件白名单版本已变化，已刷新最新值", kind: "warning" });
        return;
      }
      pushToast({
        msg: "恢复部署默认失败",
        sub: err instanceof Error ? err.message : "请稍后重试",
        kind: "warning",
      });
    },
  });

  const dirty = !sameList(entries, item.entries);
  const pending = updateMut.isPending || resetMut.isPending;

  const handleAdd = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const err = validateHostEntry(draft, allowLoopback);
    if (err) {
      setDraftError(err);
      return;
    }
    const normalized = normalizeEntry(draft);
    if (entries.includes(normalized)) {
      setDraftError("该条目已存在");
      return;
    }
    if (entries.length >= 256) {
      setDraftError("单组白名单最多 256 条");
      return;
    }
    setEntries((prev) => [...prev, normalized]);
    setDraft("");
    setDraftError(null);
  };

  return (
    <div className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">{item.label}</span>
            {item.source === "database" && <Badge variant="accent">已覆盖</Badge>}
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            {item.description}（对应环境变量{" "}
            <span className="font-mono text-foreground">{item.env_var}</span>）
          </p>
        </div>
      </div>

      <form onSubmit={handleAdd} className="flex max-w-xl items-start gap-2">
        <div className="min-w-0 flex-1">
          <Input
            aria-label={`添加条目到${item.label}`}
            value={draft}
            maxLength={253}
            disabled={pending}
            aria-invalid={Boolean(draftError)}
            placeholder={
              allowLoopback
                ? "127.0.0.1 或 localhost"
                : item.key === "personal_notification_egress_host_allowlist"
                  ? "hooks.example.com 或 bark.example.com"
                  : "10.0.3.0/24 或 plugin.internal.corp"
            }
            onChange={(e) => {
              setDraft(e.target.value);
              if (draftError) setDraftError(null);
            }}
            className="font-mono"
          />
          {draftError && <p className="mt-1 text-xs text-status-danger">{draftError}</p>}
        </div>
        <Button type="submit" size="sm" disabled={pending || entries.length >= 256}>
          <Icon name="plus" size={12} />
          添加
        </Button>
      </form>

      {entries.length === 0 ? (
        <div className="py-2 text-xs text-muted-foreground">
          当前为空（默认遵循最小权限：不放行额外私网或明文主机）。
        </div>
      ) : (
        <ul
          aria-label={`${item.label}条目`}
          className="m-0 list-none divide-y divide-border border-y border-border p-0"
        >
          {entries.map((entry) => (
            <li key={entry} className="flex items-center justify-between gap-3 py-1.5">
              <span className="min-w-0 break-all font-mono text-xs text-foreground">{entry}</span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={pending}
                aria-label={`从${item.label}移除 ${entry}`}
                onClick={() => setEntries((prev) => prev.filter((x) => x !== entry))}
              >
                移除
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground tabular-nums">
          当前 {entries.length} 条 · 部署默认 {item.deployment_default.length} 条
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={item.source !== "database" || pending}
            onClick={() => setConfirmReset(true)}
          >
            恢复部署默认
          </Button>
          <Button
            type="button"
            size="xs"
            variant="primary"
            disabled={!dirty || pending}
            onClick={() => updateMut.mutate(entries)}
          >
            {updateMut.isPending ? "保存中…" : "保存覆盖"}
          </Button>
        </div>
      </div>

      <AlertDialog open={confirmReset} onOpenChange={setConfirmReset}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>恢复「{item.label}」部署默认？</AlertDialogTitle>
            <AlertDialogDescription>
              将清除数据库覆盖，立即回退到环境变量 {item.env_var} 的部署配置。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmReset(false);
                resetMut.mutate();
              }}
            >
              确认恢复
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export function PluginSecuritySettingsSection({
  surface = "card",
}: {
  surface?: "flat" | "card";
} = {}): ReactNode {
  const { hash } = useLocation();
  const [activeGroup, setActiveGroup] = useState<PluginAllowlistGroup>("inference");
  const query = useQuery({
    queryKey: PLUGIN_SETTINGS_QUERY_KEY,
    queryFn: ({ signal }) => pluginSettingsApi.get({ signal }),
  });

  useEffect(() => {
    if (hash !== "#plugin-egress-allowlists" || query.isPending) return;
    const prefersReducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => {
      document.getElementById("plugin-egress-allowlists")?.scrollIntoView?.({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "start",
      });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [hash, query.isPending]);

  const wrap = (content: ReactNode) =>
    surface === "flat" ? <div className="flex flex-col">{content}</div> : <Card>{content}</Card>;

  if (query.isError) {
    return (
      <section id="plugin-egress-allowlists" aria-labelledby="plugin-egress-title">
        {wrap(
          <>
            <div className={surface === "flat" ? "pb-3" : "px-4 py-3"}>
              <h3 id="plugin-egress-title" className="m-0 text-sm font-semibold">
                插件出网白名单与运行就绪状态
              </h3>
            </div>
            <div className={surface === "flat" ? "flex flex-col gap-3" : "flex flex-col gap-3 p-4"}>
              <Alert variant="destructive">
                <Icon name="warning" />
                <AlertTitle>无法读取插件设置</AlertTitle>
                <AlertDescription>
                  <CopyableError
                    message={query.error instanceof Error ? query.error.message : "请刷新重试"}
                  />
                </AlertDescription>
              </Alert>
              <Button className="self-start" onClick={() => void query.refetch()}>
                重试
              </Button>
            </div>
          </>,
        )}
      </section>
    );
  }

  const data = query.data;
  const visibleItems = (data?.allowlists ?? []).filter((item) => item.group === activeGroup);

  return (
    <section id="plugin-egress-allowlists" aria-labelledby="plugin-egress-title">
      {wrap(
        <>
          <div
            className={
              surface === "flat"
                ? "flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3"
                : "flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3"
            }
          >
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center gap-1.5">
                <h3 id="plugin-egress-title" className="m-0 text-sm font-semibold text-foreground">
                  插件出网白名单与运行就绪状态
                </h3>
                <InfoHint
                  kind="help"
                  label="查看插件白名单适用范围"
                  content="覆盖推理插件、格式适配器、通知渠道及第三方插件源 URL 预检的私网与明文 HTTP 放行规则，并检查凭据加密密钥状态。"
                />
              </div>
              <p className="m-0 max-w-prose text-xs text-muted-foreground">
                管理插件扩展点的出网放行名单与加密密钥状态。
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
            <div
              role="status"
              className={
                surface === "flat"
                  ? "py-4 text-sm text-muted-foreground"
                  : "p-4 text-sm text-muted-foreground"
              }
            >
              正在加载插件安全设置…
            </div>
          ) : (
            <div
              className={
                surface === "flat" ? "flex flex-col gap-4 pt-4" : "flex flex-col gap-4 p-4"
              }
            >
              <div className="flex flex-col gap-2 border-b border-border pb-4">
                <div className="text-xs font-medium text-foreground">基础设施就绪状态（只读）</div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={
                      data.readiness.effective_inference_security_profile === "lan"
                        ? "success"
                        : data.readiness.plugin_security_profile === "lan"
                          ? "warning"
                          : "outline"
                    }
                    dot
                  >
                    推理出网档位{" "}
                    {data.readiness.effective_inference_security_profile === "lan"
                      ? "局域网 (lan) · 已生效"
                      : data.readiness.plugin_security_profile === "lan"
                        ? "旧版 lan 标识 · 按严格模式执行"
                        : "严格 (strict)"}
                  </Badge>
                  <Badge
                    variant={
                      data.readiness.inference_plugin_encryption_key_configured
                        ? "success"
                        : "warning"
                    }
                    dot
                  >
                    推理插件密钥{" "}
                    {data.readiness.inference_plugin_encryption_key_configured
                      ? "已配置"
                      : "未配置"}
                  </Badge>
                  <Badge
                    variant={
                      data.readiness.format_adapter_encryption_key_configured
                        ? "success"
                        : "warning"
                    }
                    dot
                  >
                    格式适配器密钥{" "}
                    {data.readiness.format_adapter_encryption_key_configured ? "已配置" : "未配置"}
                  </Badge>
                  <Badge
                    variant={
                      data.readiness.notification_channel_encryption_key_configured
                        ? "success"
                        : "warning"
                    }
                    dot
                  >
                    通知渠道密钥{" "}
                    {data.readiness.notification_channel_encryption_key_configured
                      ? "已配置"
                      : "未配置"}
                  </Badge>
                  <Badge variant={data.readiness.training_enabled ? "success" : "outline"} dot>
                    在线学习与训练执行器 {data.readiness.training_enabled ? "已开启" : "未开启"}
                  </Badge>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
                  <span>训练心跳超时：{data.readiness.training_heartbeat_timeout_seconds} 秒</span>
                  <span>
                    通知地址验证限流：
                    {data.readiness.notification_channel_verify_rate_limit_per_minute} 次/分钟
                  </span>
                  <span>
                    通知投递巡检间隔：{data.readiness.notification_channel_sweep_interval_seconds}{" "}
                    秒
                  </span>
                </div>
                {data.readiness.effective_inference_security_profile === "lan" ? (
                  <p className="m-0 text-xs text-muted-foreground">
                    局域网模式已生效：超管连接私网和本机 HTTP
                    推理服务与格式适配器免配白名单且免令牌，仍硬拒绝云元数据、链路本地地址与重定向绕过；通知、个人
                    Webhook 与目录源不随之放宽。
                  </p>
                ) : data.readiness.plugin_security_profile === "lan" ? (
                  <p className="m-0 text-xs text-status-caution">
                    当前环境保留了旧版{" "}
                    <span className="font-mono">PLUGIN_SECURITY_PROFILE=lan</span>{" "}
                    展示标识，有效推理出网策略仍为严格模式。如需启用局域网推理直连放宽策略，请在部署环境中显式设置{" "}
                    <span className="font-mono">PLUGIN_LAN_POLICY_ENABLED=true</span> 并重启服务。
                  </p>
                ) : null}
                {(!data.readiness.format_adapter_encryption_key_configured ||
                  !data.readiness.notification_channel_encryption_key_configured) && (
                  <p className="m-0 text-xs text-status-caution">
                    未配置独立 Fernet
                    加密密钥的扩展点在注册写入时会失败关闭（503），请在部署环境配置{" "}
                    <span className="font-mono">FORMAT_ADAPTER_ENCRYPTION_KEY</span> /{" "}
                    <span className="font-mono">NOTIFICATION_CHANNEL_ENCRYPTION_KEY</span>。
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <SegmentedControl
                  aria-label="按插件扩展域切换出网白名单"
                  value={activeGroup}
                  onValueChange={(next) => {
                    if (next) setActiveGroup(next as PluginAllowlistGroup);
                  }}
                >
                  {(Object.keys(GROUP_LABELS) as PluginAllowlistGroup[]).map((group) => (
                    <SegmentedControlItem key={group} value={group}>
                      {GROUP_LABELS[group]}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
                <span className="text-xs text-muted-foreground">
                  链路本地（169.254.0.0/16、fe80::/10）、云元数据（100.100.100.200）、0.0.0.0/8、多播与保留网段始终硬阻断
                </span>
              </div>

              <div className="divide-y divide-border">
                {visibleItems.map((item) => (
                  <AllowlistEditorBlock
                    key={item.key}
                    item={item}
                    version={data.version}
                    onSaved={() => void query.refetch()}
                  />
                ))}
              </div>
            </div>
          )}
        </>,
      )}
    </section>
  );
}
