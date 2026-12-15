import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";

import {
  RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";

const LABEL_CLASS = "mb-1.5 block text-xs font-medium text-foreground";
const HINT_CLASS = "mt-1 text-xs text-muted-foreground";
const FIELD_ERROR_CLASS = "mt-1 text-xs text-status-danger";
const SELECT_CLASS =
  "h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-0 text-sm leading-none text-foreground aria-invalid:border-destructive";

export interface NotificationChannelSubscriptionPanelProps {
  channel: UserNotificationChannelRecord;
  formId?: string;
  resetTrigger?: boolean;
  showInlineActions?: boolean;
  enablingRecommended?: boolean;
  onSaveBinding: (
    channelId: string,
    address: Record<string, string | number | boolean>,
    locale: string,
    enableRecommended: boolean,
    secrets?: Record<string, string>,
  ) => void;
  onVerifyAddress: (channelId: string) => void;
  onUnbind: (channelId: string) => void;
  onEnableRecommended?: (channelId: string) => void;
}

export function NotificationChannelSubscriptionPanel({
  channel,
  formId: externalFormId,
  resetTrigger = true,
  showInlineActions = true,
  enablingRecommended = false,
  onSaveBinding,
  onVerifyAddress,
  onUnbind,
  onEnableRecommended,
}: NotificationChannelSubscriptionPanelProps): ReactNode {
  const internalFormId = useId();
  const formId = externalFormId ?? internalFormId;
  const idPrefix = useId();
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [locale, setLocale] = useState("zh-CN");
  const [enableRecommendedOnSave, setEnableRecommendedOnSave] = useState(!channel.bound);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [countdown, setCountdown] = useState(0);
  const inputRefs = useRef<Record<string, HTMLInputElement | HTMLSelectElement | null>>({});

  useEffect(() => {
    if (!resetTrigger) return;
    const initial: Record<string, string> = {};
    for (const key of Object.keys(channel.address_schema.properties)) {
      const existing = channel.address?.[key];
      initial[key] = existing !== undefined ? String(existing) : "";
    }
    const initialSecrets: Record<string, string> = {};
    for (const key of Object.keys(channel.secret_schema?.properties ?? {})) {
      initialSecrets[key] = "";
    }
    setDraftValues(initial);
    setSecretValues(initialSecrets);
    setLocale(channel.locale || "zh-CN");
    setEnableRecommendedOnSave(!channel.bound);
    setFieldErrors({});
    setCountdown(channel.rate_limited_seconds ?? 0);
  }, [channel, resetTrigger]);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = window.setInterval(() => {
      setCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [countdown]);

  const requiredSet = new Set(channel.address_schema.required ?? []);
  const propEntries = Object.entries(channel.address_schema.properties);
  const secretRequiredSet = new Set(channel.secret_schema?.required ?? []);
  const secretPropEntries = Object.entries(channel.secret_schema?.properties ?? {});
  const canVerify = channel.capabilities.includes("verify_address");
  const needsEventSelection = channel.bound && channel.enabled_event_count === 0;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const errors: Record<string, string> = {};
    const parsedAddress: Record<string, string | number | boolean> = {};
    const parsedSecrets: Record<string, string> = {};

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
      } else if (spec.type === "boolean") {
        parsedAddress[key] = raw === "true";
      } else if (raw) {
        parsedAddress[key] = raw;
      }
    }

    const anySecretTyped = secretPropEntries.some(
      ([k]) => (secretValues[k] ?? "").trim().length > 0,
    );
    for (const [key, spec] of secretPropEntries) {
      const raw = (secretValues[key] ?? "").trim();
      const mustProvide = secretRequiredSet.has(key) && (!channel.has_secret || anySecretTyped);
      if (mustProvide && !raw) {
        errors[`secret:${key}`] = `请填写${spec.title}。`;
        continue;
      }
      if (raw) {
        parsedSecrets[key] = raw;
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      const firstKey = Object.keys(errors)[0];
      inputRefs.current[firstKey]?.focus();
      return;
    }

    setFieldErrors({});
    onSaveBinding(
      channel.channel_id,
      parsedAddress,
      locale,
      !channel.bound && enableRecommendedOnSave,
      Object.keys(parsedSecrets).length > 0 ? parsedSecrets : undefined,
    );
  };

  return (
    <form id={formId} noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={channel.bound ? "success" : "outline"} dot={channel.bound}>
          {channel.bound ? "已绑定到我的账号" : "尚未绑定"}
        </Badge>
        {channel.verified_at && <Badge variant="accent">已核验可达 · {channel.verified_at}</Badge>}
        {channel.bound && (
          <Badge variant={channel.enabled_event_count > 0 ? "default" : "warning"}>
            已开启 {channel.enabled_event_count} / {channel.total_event_count} 项事件
          </Badge>
        )}
        <span className="text-xs text-muted-foreground">仅向您本人推送，不影响团队其他成员</span>
      </div>

      {needsEventSelection && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-caution bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
        >
          <span>接收地址已绑定，但您尚未开启任何通知事件，当前不会收到推送消息。</span>
          {onEnableRecommended && (
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={enablingRecommended}
              onClick={() => onEnableRecommended(channel.channel_id)}
            >
              {enablingRecommended ? (
                <Spinner className="size-3" />
              ) : (
                <Icon name="bell" size={12} />
              )}
              一键开启常用 {RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS.length} 项提醒
            </Button>
          )}
        </div>
      )}

      {countdown > 0 && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-status-caution bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution tabular-nums"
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

      {secretPropEntries.length > 0 && (
        <div className="flex flex-col gap-3 border-t border-border pt-3">
          {channel.has_secret && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="success">凭据已加密保存</Badge>
              {channel.secret_hint && (
                <span className="font-mono text-foreground">{channel.secret_hint}</span>
              )}
              <span>（留空将保持已保存凭据不变，填入新值将覆盖）</span>
            </div>
          )}
          {secretPropEntries.map(([key, spec]) => {
            const errKey = `secret:${key}`;
            const fieldId = `${idPrefix}-secret-${key}`;
            const hintId = `${idPrefix}-secret-${key}-hint`;
            const errId = `${idPrefix}-secret-${key}-err`;
            const err = fieldErrors[errKey];
            const describedBy = [spec.description ? hintId : null, err ? errId : null]
              .filter(Boolean)
              .join(" ");

            return (
              <div key={errKey}>
                <label htmlFor={fieldId} className={LABEL_CLASS}>
                  {spec.title}
                  {secretRequiredSet.has(key) && !channel.has_secret ? (
                    <span className="ml-0.5 text-status-danger">*</span>
                  ) : (
                    <span className="ml-1 font-normal text-muted-foreground">
                      {channel.has_secret ? "（留空保持不变）" : "（可选）"}
                    </span>
                  )}
                </label>
                <Input
                  id={fieldId}
                  type="password"
                  autoComplete="new-password"
                  ref={(el) => {
                    inputRefs.current[errKey] = el;
                  }}
                  value={secretValues[key] ?? ""}
                  placeholder={channel.has_secret ? "留空保持现有加密凭据不变" : spec.placeholder}
                  maxLength={spec.maxLength}
                  aria-invalid={Boolean(err)}
                  aria-describedby={describedBy || undefined}
                  onChange={(e) => setSecretValues((prev) => ({ ...prev, [key]: e.target.value }))}
                />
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
        </div>
      )}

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

      {!channel.bound && (
        <div className="flex flex-col gap-1 border-t border-border pt-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              checked={enableRecommendedOnSave}
              onChange={(e) => setEnableRecommendedOnSave(e.target.checked)}
              className="size-3.5 accent-primary"
            />
            <span>
              保存绑定后同时开启常用 {RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS.length} 项提醒
            </span>
          </label>
          <p className="m-0 pl-5 text-xs text-muted-foreground">
            包含：{RECOMMENDED_EXTERNAL_NOTIFICATION_EVENTS.map((item) => item.label).join("、")}
            。随时可在通知偏好中调整。
          </p>
        </div>
      )}

      {showInlineActions && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <div>
            {channel.bound && (
              <Button
                type="button"
                size="sm"
                variant="danger"
                onClick={() => onUnbind(channel.channel_id)}
              >
                解除个人绑定
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {channel.bound && canVerify && (
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={countdown > 0}
                onClick={() => onVerifyAddress(channel.channel_id)}
              >
                <Icon name="mail" size={13} />
                {countdown > 0 ? `重新发送验证 (${countdown}s)` : "发送测试验证"}
              </Button>
            )}
            <Button type="submit" size="sm" variant="primary">
              保存个人绑定
            </Button>
          </div>
        </div>
      )}
    </form>
  );
}
