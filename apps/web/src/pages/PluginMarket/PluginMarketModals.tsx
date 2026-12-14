import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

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
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import type {
  BackendExtensionPoint,
  InstalledPluginEntry,
  RawBackendPluginStatus,
  UserNotificationChannelRecord,
} from "./pluginMarketTypes";

export { GovernanceInstanceDetailModal } from "./PluginGovernanceDetailModal";

const LABEL_CLASS = "mb-1.5 block text-xs font-medium text-foreground";
const HINT_CLASS = "mt-1 text-xs text-muted-foreground";
const FIELD_ERROR_CLASS = "mt-1 text-xs text-status-danger";
const SELECT_CLASS =
  "h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-0 text-sm leading-none text-foreground aria-invalid:border-destructive";

export const EXTENSION_POINT_LABELS: Record<BackendExtensionPoint, string> = {
  inference: "推理服务",
  trainer: "训练器",
  format_adapter: "格式适配器",
  notification_channel: "通知渠道",
};

export const STATUS_BADGE_META: Record<
  RawBackendPluginStatus,
  { label: string; variant: "success" | "accent" | "warning" | "default"; dot: boolean }
> = {
  active: { label: "已启用", variant: "success", dot: true },
  enabled: { label: "已启用", variant: "success", dot: true },
  qualified: { label: "已核验待启用", variant: "accent", dot: true },
  prepared: { label: "已预留", variant: "accent", dot: true },
  registered: { label: "待资格核验", variant: "warning", dot: true },
  disabled: { label: "已停用", variant: "warning", dot: true },
  retired: { label: "已退役", variant: "default", dot: false },
};

export const RUNTIME_KIND_LABELS: Record<"direct" | "container" | "local_process", string> = {
  direct: "HTTP 直连",
  container: "受管容器",
  local_process: "本地隔离进程",
};

export function NotificationChannelBindModal({
  channel,
  open,
  onClose,
  onSaveBinding,
  onVerifyAddress,
  onUnbind,
}: {
  channel: UserNotificationChannelRecord | null;
  open: boolean;
  onClose: () => void;
  onSaveBinding: (
    channelId: string,
    address: Record<string, string | number | boolean>,
    locale: string,
  ) => void;
  onVerifyAddress: (channelId: string) => void;
  onUnbind: (channelId: string) => void;
}): ReactNode {
  const formId = useId();
  const idPrefix = useId();
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [locale, setLocale] = useState("zh-CN");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [countdown, setCountdown] = useState(0);
  const inputRefs = useRef<Record<string, HTMLInputElement | HTMLSelectElement | null>>({});

  useEffect(() => {
    if (!channel || !open) return;
    const initial: Record<string, string> = {};
    for (const key of Object.keys(channel.address_schema.properties)) {
      const existing = channel.address?.[key];
      initial[key] = existing !== undefined ? String(existing) : "";
    }
    setDraftValues(initial);
    setLocale(channel.locale || "zh-CN");
    setFieldErrors({});
    setCountdown(channel.rate_limited_seconds ?? 0);
  }, [channel, open]);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = window.setInterval(() => {
      setCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [countdown]);

  if (!channel) {
    return (
      <Modal open={false} onClose={onClose} title="绑定个人通知渠道" width={560}>
        {null}
      </Modal>
    );
  }

  const requiredSet = new Set(channel.address_schema.required ?? []);
  const propEntries = Object.entries(channel.address_schema.properties);
  const canVerify = channel.capabilities.includes("verify_address");

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const errors: Record<string, string> = {};
    const parsedAddress: Record<string, string | number | boolean> = {};

    for (const [key, spec] of propEntries) {
      const raw = (draftValues[key] ?? "").trim();
      if (requiredSet.has(key) && !raw) {
        errors[key] = `请填写${spec.title}，以便接收个人通知。`;
        continue;
      }
      if (raw && spec.minLength && raw.length < spec.minLength) {
        errors[key] = `${spec.title}至少需要 ${spec.minLength} 个字符。`;
        continue;
      }
      if (spec.type === "integer" && raw) {
        const num = Number.parseInt(raw, 10);
        if (!Number.isFinite(num)) {
          errors[key] = `${spec.title}须填写整数。`;
          continue;
        }
        parsedAddress[key] = num;
      } else if (raw) {
        parsedAddress[key] = raw;
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      const firstKey = Object.keys(errors)[0];
      inputRefs.current[firstKey]?.focus();
      return;
    }

    setFieldErrors({});
    onSaveBinding(channel.channel_id, parsedAddress, locale);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`绑定个人接收地址 · ${channel.display_name}`}
      width={560}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {channel.bound && (
              <Button type="button" variant="danger" onClick={() => onUnbind(channel.channel_id)}>
                解除个人绑定
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              关闭
            </Button>
            {channel.bound && canVerify && (
              <Button
                type="button"
                variant="default"
                disabled={countdown > 0}
                onClick={() => onVerifyAddress(channel.channel_id)}
              >
                <Icon name="mail" size={12} />
                {countdown > 0 ? `重新发送验证 (${countdown}s)` : "发送测试验证"}
              </Button>
            )}
            <Button type="submit" form={formId} variant="primary">
              保存个人绑定
            </Button>
          </div>
        </div>
      }
    >
      <form id={formId} noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={channel.bound ? "success" : "outline"} dot={channel.bound}>
            {channel.bound ? "已绑定到我的账号" : "尚未绑定"}
          </Badge>
          {channel.verified_at && (
            <Badge variant="accent">已核验可达 · {channel.verified_at}</Badge>
          )}
          <span className="text-xs text-muted-foreground">仅向您本人推送，不影响团队其他成员</span>
        </div>

        {countdown > 0 && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution tabular-nums"
          >
            <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
            <span>
              测试验证请求触发每分钟速率限制，请在 {countdown}{" "}
              秒后再点击「发送测试验证」，或先检查接收端消息。
            </span>
          </div>
        )}

        {propEntries.map(([key, spec]) => {
          const fieldId = `${idPrefix}-${key}`;
          const hintId = `${idPrefix}-${key}-hint`;
          const errId = `${idPrefix}-${key}-err`;
          const err = fieldErrors[key];
          const describedBy = [spec.description ? hintId : null, err ? errId : null]
            .filter(Boolean)
            .join(" ");

          return (
            <div key={key}>
              <label htmlFor={fieldId} className={LABEL_CLASS}>
                {spec.title}
                {!requiredSet.has(key) && (
                  <span className="ml-1 font-normal text-muted-foreground">（可选）</span>
                )}
              </label>
              {spec.enum ? (
                <select
                  id={fieldId}
                  ref={(el) => {
                    inputRefs.current[key] = el;
                  }}
                  value={draftValues[key] ?? spec.enum[0] ?? ""}
                  aria-invalid={Boolean(err)}
                  aria-describedby={describedBy || undefined}
                  onChange={(e) => setDraftValues((prev) => ({ ...prev, [key]: e.target.value }))}
                  className={SELECT_CLASS}
                >
                  {spec.enum.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  id={fieldId}
                  ref={(el) => {
                    inputRefs.current[key] = el;
                  }}
                  value={draftValues[key] ?? ""}
                  placeholder={spec.placeholder}
                  maxLength={spec.maxLength}
                  aria-invalid={Boolean(err)}
                  aria-describedby={describedBy || undefined}
                  onChange={(e) => setDraftValues((prev) => ({ ...prev, [key]: e.target.value }))}
                  className="font-mono"
                />
              )}
              {spec.description && (
                <p id={hintId} className={HINT_CLASS}>
                  {spec.description}
                </p>
              )}
              {err && (
                <p id={errId} className={FIELD_ERROR_CLASS}>
                  {err}
                </p>
              )}
            </div>
          );
        })}

        <div>
          <label htmlFor={`${idPrefix}-locale`} className={LABEL_CLASS}>
            消息语言
          </label>
          <select
            id={`${idPrefix}-locale`}
            value={locale}
            onChange={(e) => setLocale(e.target.value)}
            aria-describedby={`${idPrefix}-locale-hint`}
            className={SELECT_CLASS}
          >
            <option value="zh-CN">简体中文 (zh-CN)</option>
            <option value="en-US">English (en-US)</option>
          </select>
          <p id={`${idPrefix}-locale-hint`} className={HINT_CLASS}>
            绑定完成后，可在{" "}
            <Link
              to="/settings?section=notifications"
              className="text-foreground underline underline-offset-2"
            >
              通知偏好设置
            </Link>{" "}
            中按事件精细开启或关闭该外部渠道（当前已开启 {channel.enabled_event_count} /{" "}
            {channel.total_event_count} 类事件）。
          </p>
        </div>
      </form>
    </Modal>
  );
}

export type GovernanceConfirmKind = "disable" | "retire" | "cancel_prepared";

export function GovernanceConfirmDialog({
  target,
  kind,
  onClose,
  onQuiesceFirst,
  onConfirm,
}: {
  target: InstalledPluginEntry | null;
  kind: GovernanceConfirmKind | null;
  onClose: () => void;
  onQuiesceFirst: (installationId: string) => void;
  onConfirm: (entry: InstalledPluginEntry, kind: GovernanceConfirmKind) => void;
}): ReactNode {
  const open = target !== null && kind !== null;
  const requiresQuiesceStep =
    kind === "retire" &&
    target?.extensionPoint === "inference" &&
    target.runtimeKind === "direct" &&
    !target.quiescedAtCurrentRevision;

  const title =
    kind === "disable"
      ? `确认停用「${target?.displayName ?? ""}」`
      : kind === "cancel_prepared"
        ? `确认取消预留「${target?.displayName ?? ""}」`
        : `确认永久退役「${target?.displayName ?? ""}」`;

  const description =
    kind === "disable"
      ? "停用将立即阻止新的推理路由、训练作业、格式解析或外部消息投递准入；所有已落库的历史标注、快照与审计记录保持完整可读。"
      : kind === "cancel_prepared"
        ? "取消预留将释放当前未激活的安装占位记录，并不可逆地清除预存凭据。"
        : requiresQuiesceStep
          ? "退役会不可逆地抹除运行态访问令牌密文。当前修订版本尚未取得排空证明，请先点击「第 1 步：执行在途排空」确认无在途请求后再执行永久退役。"
          : "退役将不可逆地抹除已存管的访问令牌密文，同时完整保留历史审计日志与业务外键关联。此操作不可撤销。";

  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          {requiresQuiesceStep && target ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => onQuiesceFirst(target.primaryId)}
            >
              第 1 步：执行在途排空
            </Button>
          ) : (
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                if (target && kind) onConfirm(target, kind);
              }}
            >
              {kind === "disable"
                ? "停用插件"
                : kind === "cancel_prepared"
                  ? "取消预留"
                  : "永久退役"}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function PartialSourceAlert({
  failedSources,
  onRetry,
}: {
  failedSources: readonly { label: string; message: string }[];
  onRetry: () => void;
}): ReactNode {
  if (failedSources.length === 0) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
        <div className="min-w-0">
          <span>
            部分领域插件列表暂时无法读取（{failedSources.map((s) => s.label).join("、")}
            ），其余扩展点仍可正常浏览与管理：
          </span>{" "}
          <CopyableError message={failedSources[0].message} />
        </div>
      </div>
      <Button type="button" size="xs" variant="ghost" onClick={onRetry}>
        <Icon name="refresh" size={12} />
        重试失败源
      </Button>
    </div>
  );
}
