import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";

import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";

import type {
  NotificationChannelAdminRecord,
  NotificationConfigProperty,
  NotificationConfigSchema,
} from "./pluginMarketTypes";

const LABEL_CLASS = "mb-1.5 block text-xs font-medium text-foreground";
const HINT_CLASS = "mt-1 text-xs text-muted-foreground";
const FIELD_ERROR_CLASS = "mt-1 text-xs text-status-danger";

const FALLBACK_ORG_SCHEMAS: Readonly<Record<string, NotificationConfigSchema>> = {
  feishu_dm: {
    type: "object",
    required: ["app_id", "app_secret"],
    properties: {
      app_id: {
        type: "string",
        title: "App ID",
        description: "飞书开放平台自建应用的 App ID（通常以 cli_ 开头）。",
        placeholder: "cli_xxxxxxxxxxxxxxxx",
        secret: false,
        minLength: 4,
        maxLength: 128,
      },
      app_secret: {
        type: "string",
        title: "App Secret",
        description: "飞书开放平台自建应用的 App Secret，平台加密保存。",
        placeholder: "输入 App Secret",
        secret: true,
        minLength: 8,
        maxLength: 256,
      },
    },
  },
  dingtalk_dm: {
    type: "object",
    required: ["app_key", "app_secret", "robot_code"],
    properties: {
      app_key: {
        type: "string",
        title: "AppKey",
        description: "钉钉开放平台企业内部应用的 AppKey（Client ID）。",
        placeholder: "dingxxxxxxxxxxxx",
        secret: false,
        minLength: 4,
        maxLength: 128,
      },
      app_secret: {
        type: "string",
        title: "AppSecret",
        description: "钉钉开放平台企业内部应用的 AppSecret（Client Secret），平台加密保存。",
        placeholder: "输入 AppSecret",
        secret: true,
        minLength: 8,
        maxLength: 256,
      },
      robot_code: {
        type: "string",
        title: "RobotCode",
        description: "钉钉应用机器人编码，用于向成员单聊推送卡片消息。",
        placeholder: "dingxxxxxxxxxxxx",
        secret: false,
        minLength: 4,
        maxLength: 128,
      },
    },
  },
  wecom_dm: {
    type: "object",
    required: ["corp_id", "agent_id", "secret"],
    properties: {
      corp_id: {
        type: "string",
        title: "CorpID",
        description: "企业微信管理后台「我的企业」中的企业 ID。",
        placeholder: "wwxxxxxxxxxxxxxxxx",
        secret: false,
        minLength: 4,
        maxLength: 128,
      },
      agent_id: {
        type: "string",
        title: "AgentId",
        description: "企业微信自建应用的 AgentId（正整数）。",
        placeholder: "1000002",
        secret: false,
        minLength: 1,
        maxLength: 32,
      },
      secret: {
        type: "string",
        title: "Secret",
        description: "企业微信自建应用的 Secret，平台加密保存。",
        placeholder: "输入应用 Secret",
        secret: true,
        minLength: 8,
        maxLength: 256,
      },
    },
  },
};

function resolveOrgConfigSchema(
  channel: NotificationChannelAdminRecord,
): NotificationConfigSchema | null {
  const schema = channel.config_schema;
  if (schema && schema.properties && Object.keys(schema.properties).length > 0) {
    return schema;
  }
  const driverKey = channel.builtin_driver ?? channel.channel_id;
  return FALLBACK_ORG_SCHEMAS[driverKey] ?? null;
}

function isSecretField(key: string, spec: NotificationConfigProperty): boolean {
  if (typeof spec.secret === "boolean") return spec.secret;
  return key === "app_secret" || key === "secret";
}

export interface OrgChannelProbeFeedback {
  ok: boolean;
  message: string;
}

export interface NotificationChannelOrgConfigPanelProps {
  channel: NotificationChannelAdminRecord;
  onSaveConfig: (channelId: string, config: Record<string, string>) => Promise<void>;
  onProbe: (channelId: string) => void;
  onToggleEnabled?: (channel: NotificationChannelAdminRecord, nextEnabled: boolean) => void;
  probing?: boolean;
  probeFeedback?: OrgChannelProbeFeedback | null;
  showEnableToggle?: boolean;
}

export function NotificationChannelOrgConfigPanel({
  channel,
  onSaveConfig,
  onProbe,
  onToggleEnabled,
  probing = false,
  probeFeedback = null,
  showEnableToggle = true,
}: NotificationChannelOrgConfigPanelProps): ReactNode {
  const idPrefix = useId();
  const schema = useMemo(() => resolveOrgConfigSchema(channel), [channel]);
  const propEntries = useMemo(() => (schema ? Object.entries(schema.properties) : []), [schema]);
  const requiredSet = useMemo(() => new Set(schema?.required ?? []), [schema]);

  const [values, setValues] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  useEffect(() => {
    const empty: Record<string, string> = {};
    for (const [key] of propEntries) {
      empty[key] = "";
    }
    setValues(empty);
    setFieldErrors({});
    setSubmitError(null);
  }, [channel.channel_id, channel.revision, propEntries]);

  if (!schema || propEntries.length === 0) {
    return null;
  }

  const isActive = channel.status === "active";
  const driverKey = channel.builtin_driver ?? channel.channel_id;
  const canEnable = Boolean(channel.has_config) && !channel.needs_reauth;
  const toggleDisabled = isActive ? false : !canEnable;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const errors: Record<string, string> = {};
    const cleaned: Record<string, string> = {};

    for (const [key, spec] of propEntries) {
      const val = (values[key] ?? "").trim();
      if (requiredSet.has(key) && !val) {
        errors[key] = `请填写 ${spec.title}。`;
        continue;
      }
      if (val) {
        if (spec.minLength && val.length < spec.minLength) {
          errors[key] = `${spec.title} 至少需要 ${spec.minLength} 个字符。`;
          continue;
        }
        if (spec.maxLength && val.length > spec.maxLength) {
          errors[key] = `${spec.title} 不能超过 ${spec.maxLength} 个字符。`;
          continue;
        }
        if (/[^\x21-\x7e]/.test(val)) {
          errors[key] = `${spec.title} 不能包含空白或非 ASCII 字符。`;
          continue;
        }
        if (driverKey === "wecom_dm" && key === "agent_id" && !/^[1-9]\d*$/.test(val)) {
          errors[key] = "企业微信 AgentId 必须为正整数。";
          continue;
        }
        cleaned[key] = val;
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      const firstKey = Object.keys(errors)[0];
      inputRefs.current[firstKey]?.focus();
      return;
    }

    setFieldErrors({});
    setSubmitError(null);
    setSaving(true);
    try {
      await onSaveConfig(channel.channel_id, cleaned);
      const cleared: Record<string, string> = {};
      for (const [key] of propEntries) {
        cleared[key] = "";
      }
      setValues(cleared);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "保存组织凭据失败，请稍后重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="m-0 text-sm font-semibold text-foreground">组织应用凭据配置</h3>
          <Badge variant={channel.has_config ? "success" : "warning"} dot>
            {channel.has_config ? "已配置凭据" : "待配置凭据"}
          </Badge>
          {channel.needs_reauth && (
            <Badge variant="danger" dot>
              需重新授权
            </Badge>
          )}
        </div>
        {showEnableToggle && onToggleEnabled && (
          <div className="inline-flex items-center gap-2">
            <span className="text-xs text-muted-foreground">
              {isActive ? "渠道已启用" : "渠道已停用"}
            </span>
            <Switch
              size="sm"
              checked={isActive}
              disabled={toggleDisabled || saving}
              aria-label={`启用组织通知渠道：${channel.display_name}`}
              title={
                isActive
                  ? `停用：${channel.display_name}`
                  : canEnable
                    ? `启用：${channel.display_name}`
                    : channel.needs_reauth
                      ? "凭据需要重新授权，请先更新并验证后再启用"
                      : "请先保存组织应用凭据后再启用"
              }
              onCheckedChange={(next) => onToggleEnabled(channel, next)}
            />
          </div>
        )}
      </div>

      {channel.needs_reauth && (
        <div
          role="alert"
          className="flex items-start gap-2 border-l-2 border-status-caution bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
        >
          <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
          <span>
            当前组织通知凭据需要重新授权。请重新填写下方应用凭据并保存，验证连通通过后再启用该渠道。
          </span>
        </div>
      )}

      {!channel.needs_reauth && channel.consecutive_auth_errors > 0 && (
        <div
          role="alert"
          className="flex items-start gap-2 border-l-2 border-status-caution bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution tabular-nums"
        >
          <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
          <span>
            该渠道已连续鉴权失败 {channel.consecutive_auth_errors}{" "}
            次，请检查应用凭据是否过期或权限被回收，并重新保存验证。
          </span>
        </div>
      )}

      {channel.has_config && (
        <div className="flex flex-wrap items-center gap-2 border-y border-border py-2 text-xs text-muted-foreground">
          <span>当前已保存凭据摘要：</span>
          {channel.config_hint ? (
            <span className="font-mono text-foreground">{channel.config_hint}</span>
          ) : (
            <span className="text-foreground">已加密保存（不展示明文）</span>
          )}
          <span>（出于安全考虑不回显明文，重新提交将整体覆盖）</span>
        </div>
      )}

      <form
        noValidate
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-w-xl flex-col gap-3"
      >
        {propEntries.map(([key, spec]) => {
          const secret = isSecretField(key, spec);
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
                {requiredSet.has(key) && <span className="ml-0.5 text-status-danger">*</span>}
              </label>
              <Input
                id={fieldId}
                ref={(el) => {
                  inputRefs.current[key] = el;
                }}
                type={secret ? "password" : "text"}
                autoComplete={secret ? "new-password" : "off"}
                value={values[key] ?? ""}
                placeholder={
                  channel.has_config && secret ? "输入新的加密凭据以更新" : (spec.placeholder ?? "")
                }
                maxLength={spec.maxLength}
                disabled={saving}
                aria-invalid={Boolean(err)}
                aria-describedby={describedBy || undefined}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, [key]: e.target.value }));
                  if (fieldErrors[key]) {
                    setFieldErrors((prev) => {
                      const next = { ...prev };
                      delete next[key];
                      return next;
                    });
                  }
                }}
                className="font-mono"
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

        {submitError && (
          <p role="alert" className={FIELD_ERROR_CLASS}>
            {submitError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={!channel.has_config || probing || saving}
            onClick={() => onProbe(channel.channel_id)}
          >
            {probing ? <Spinner className="size-3.5" /> : <Icon name="activity" size={13} />}
            {probing ? "正在验证…" : "验证凭据连通性"}
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={saving}>
            {saving && <Spinner className="size-3.5" />}
            {saving ? "保存中…" : "保存组织凭据"}
          </Button>
        </div>
      </form>

      {probeFeedback && (
        <div
          role={probeFeedback.ok ? "status" : "alert"}
          className={
            probeFeedback.ok
              ? "flex items-start gap-2 border-l-2 border-status-positive bg-status-positive-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-positive"
              : "flex items-start gap-2 border-l-2 border-status-danger bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
          }
        >
          <Icon
            name={probeFeedback.ok ? "checkCircle" : "alert-triangle"}
            size={14}
            className="mt-0.5 shrink-0"
          />
          <span>{probeFeedback.message}</span>
        </div>
      )}
    </section>
  );
}
