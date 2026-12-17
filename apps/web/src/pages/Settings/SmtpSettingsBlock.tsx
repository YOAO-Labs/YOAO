import { Mail, RotateCcw } from "lucide-react";
import type { SystemSettingKey, SystemSettingsResponse } from "@/api/settings";
import { Button } from "@/components/shadcn/ui/button";
import { Input } from "@/components/shadcn/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { InfoHint } from "@/components/ui/InfoHint";
import { formatDateTimeZh, settingMetadataForKey } from "./advancedSettingsCatalog";

export type SmtpPasswordMode = "preserve" | "change" | "clear";

export interface SmtpDraft {
  host: string;
  port: string;
  user: string;
  from: string;
  passwordMode: SmtpPasswordMode;
  password: string;
}

export type SmtpFieldErrors = Partial<Record<"smtp_port" | "smtp_password", string>>;

interface SmtpSettingsBlockProps {
  data: SystemSettingsResponse;
  draft: SmtpDraft;
  mailDirty: boolean;
  fieldErrors: SmtpFieldErrors;
  onChange: (next: SmtpDraft) => void;
  onTest: () => void;
  testPending: boolean;
  onRequestReset: (key: SystemSettingKey, label: string, defaultText: string) => void;
  resettingKey: SystemSettingKey | null;
}

export function SmtpSettingsBlock({
  data,
  draft,
  mailDirty,
  fieldErrors,
  onChange,
  onTest,
  testPending,
  onRequestReset,
  resettingKey,
}: SmtpSettingsBlockProps) {
  const update = <K extends keyof SmtpDraft>(key: K, value: SmtpDraft[K]) =>
    onChange({ ...draft, [key]: value });

  const canTest = data.smtp.configured && !mailDirty && !testPending;

  return (
    <div className="border-t border-border pt-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="m-0 text-sm font-semibold text-foreground">SMTP 邮件服务</h3>
            <InfoHint
              kind="caution"
              label="查看 SMTP 密钥安全说明"
              content="密码写入后仅返回是否已设置，绝不回显明文。"
            />
            <Badge variant={data.smtp.configured ? "success" : "outline"} dot>
              {data.smtp.configured ? "已配置" : "未配置"}
            </Badge>
          </div>
          <p className="m-0 mt-1 text-xs text-muted-foreground">
            用于发送邀请注册、邮箱验证、密码重置与测试邮件。
          </p>
        </div>
      </div>

      <div className="mt-4 grid max-w-3xl grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="smtp-host" className="text-xs font-medium text-muted-foreground">
              服务器主机
            </label>
            <SmtpFieldMeta
              data={data}
              settingKey="smtp_host"
              label="SMTP 服务器主机"
              onRequestReset={onRequestReset}
              resetting={resettingKey === "smtp_host"}
            />
          </div>
          <Input
            id="smtp-host"
            value={draft.host}
            onChange={(event) => update("host", event.target.value)}
            placeholder="smtp.example.com"
            className="font-mono focus-visible:outline-2 focus-visible:outline-ring"
          />
          <SmtpOverrideLine data={data} settingKey="smtp_host" />
        </div>

        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="smtp-port" className="text-xs font-medium text-muted-foreground">
              端口
            </label>
            <SmtpFieldMeta
              data={data}
              settingKey="smtp_port"
              label="SMTP 端口"
              onRequestReset={onRequestReset}
              resetting={resettingKey === "smtp_port"}
            />
          </div>
          <Input
            id="smtp-port"
            value={draft.port}
            onChange={(event) => update("port", event.target.value)}
            inputMode="numeric"
            placeholder="587"
            aria-invalid={Boolean(fieldErrors.smtp_port)}
            aria-describedby={fieldErrors.smtp_port ? "smtp-port-error" : "smtp-port-hint"}
            className="font-sans tabular-nums focus-visible:outline-2 focus-visible:outline-ring"
          />
          {fieldErrors.smtp_port ? (
            <p id="smtp-port-error" role="alert" className="m-0 mt-1 text-xs text-status-danger">
              {fieldErrors.smtp_port}
            </p>
          ) : (
            <p id="smtp-port-hint" className="m-0 mt-1 text-xs tabular-nums text-muted-foreground">
              可填范围 1–65535（常用 587 STARTTLS 或 465 SSL）
            </p>
          )}
          <SmtpOverrideLine data={data} settingKey="smtp_port" />
        </div>

        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="smtp-user" className="text-xs font-medium text-muted-foreground">
              登录账号
            </label>
            <SmtpFieldMeta
              data={data}
              settingKey="smtp_user"
              label="SMTP 登录账号"
              onRequestReset={onRequestReset}
              resetting={resettingKey === "smtp_user"}
            />
          </div>
          <Input
            id="smtp-user"
            value={draft.user}
            onChange={(event) => update("user", event.target.value)}
            placeholder="mailer@example.com"
            autoComplete="off"
            className="focus-visible:outline-2 focus-visible:outline-ring"
          />
          <SmtpOverrideLine data={data} settingKey="smtp_user" />
        </div>

        <div className="min-w-0">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="smtp-from" className="text-xs font-medium text-muted-foreground">
              发件人地址
            </label>
            <SmtpFieldMeta
              data={data}
              settingKey="smtp_from"
              label="SMTP 发件人地址"
              onRequestReset={onRequestReset}
              resetting={resettingKey === "smtp_from"}
            />
          </div>
          <Input
            id="smtp-from"
            type="email"
            value={draft.from}
            onChange={(event) => update("from", event.target.value)}
            placeholder="noreply@example.com"
            className="focus-visible:outline-2 focus-visible:outline-ring"
          />
          <SmtpOverrideLine data={data} settingKey="smtp_from" />
        </div>
      </div>

      <div className="mt-5 border-t border-border pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">SMTP 密码策略</span>
            <Badge variant={data.smtp.password_set ? "success" : "outline"} dot>
              {data.smtp.password_set ? "已设置密码" : "未设置密码"}
            </Badge>
          </div>
          <SmtpFieldMeta
            data={data}
            settingKey="smtp_password"
            label="SMTP 密码"
            onRequestReset={onRequestReset}
            resetting={resettingKey === "smtp_password"}
          />
        </div>

        <div className="mt-2">
          <SegmentedControl
            aria-label="SMTP 密码处理方式"
            value={draft.passwordMode}
            onValueChange={(next) => {
              if (next) update("passwordMode", next as SmtpPasswordMode);
            }}
            className="flex-wrap"
          >
            <SegmentedControlItem value="preserve">保留已保存密码</SegmentedControlItem>
            <SegmentedControlItem value="change">更换密码</SegmentedControlItem>
            <SegmentedControlItem
              value="clear"
              className="toggle-on:text-status-danger toggle-on:inset-ring-status-danger"
            >
              清除密码
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        {draft.passwordMode === "change" && (
          <div className="mt-3 max-w-md">
            <label
              htmlFor="smtp-new-password"
              className="mb-1.5 block text-xs font-medium text-muted-foreground"
            >
              新 SMTP 密码
            </label>
            <Input
              id="smtp-new-password"
              type="password"
              value={draft.password}
              onChange={(event) => update("password", event.target.value)}
              placeholder="输入新密码"
              autoComplete="new-password"
              aria-invalid={Boolean(fieldErrors.smtp_password)}
              aria-describedby={
                fieldErrors.smtp_password ? "smtp-password-error" : "smtp-password-hint"
              }
              className="focus-visible:outline-2 focus-visible:outline-ring"
            />
            {fieldErrors.smtp_password && (
              <p
                id="smtp-password-error"
                role="alert"
                className="m-0 mt-1 text-xs text-status-danger"
              >
                {fieldErrors.smtp_password}
              </p>
            )}
          </div>
        )}

        <p id="smtp-password-hint" className="m-0 mt-1.5 text-xs text-muted-foreground">
          选择“保留”不会发送密码字段；选择“清除”会在保存时显式移除已存密码。
        </p>
        <SmtpOverrideLine data={data} settingKey="smtp_password" />
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" variant="outline" onClick={onTest} disabled={!canTest}>
          <Mail aria-hidden="true" />
          {testPending ? "正在发送测试邮件…" : "发送测试邮件到当前账号"}
        </Button>
        <span className="text-xs text-muted-foreground">
          {mailDirty
            ? "请先保存当前邮件修改后再发送测试邮件"
            : data.smtp.configured
              ? "将使用已保存配置向当前超级管理员邮箱发信"
              : "保存主机、端口与发件人地址后即可测试"}
        </span>
      </div>
    </div>
  );
}

function SmtpFieldMeta({
  data,
  settingKey,
  label,
  onRequestReset,
  resetting,
}: {
  data: SystemSettingsResponse;
  settingKey: Extract<SystemSettingKey, `smtp_${string}`>;
  label: string;
  onRequestReset: (key: SystemSettingKey, label: string, defaultText: string) => void;
  resetting: boolean;
}) {
  const metadata = settingMetadataForKey(data, settingKey);
  if (metadata.source !== "override") return null;
  const defaultText =
    settingKey === "smtp_password"
      ? metadata.deployment_default
        ? "部署环境已配置的密码"
        : "未配置"
      : metadata.deployment_default == null || metadata.deployment_default === ""
        ? "未配置"
        : String(metadata.deployment_default);

  return (
    <div className="flex items-center gap-1.5">
      <Badge variant="accent">已覆盖</Badge>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-label={`恢复${label}为部署默认`}
        disabled={resetting}
        onClick={() => onRequestReset(settingKey, label, defaultText)}
      >
        <RotateCcw aria-hidden="true" />
        {resetting ? "恢复中…" : "恢复默认"}
      </Button>
    </div>
  );
}

function SmtpOverrideLine({
  data,
  settingKey,
}: {
  data: SystemSettingsResponse;
  settingKey: Extract<SystemSettingKey, `smtp_${string}`>;
}) {
  const metadata = settingMetadataForKey(data, settingKey);
  if (metadata.source !== "override" || !metadata.updated_at) return null;
  return (
    <div className="mt-1 text-xs tabular-nums text-muted-foreground">
      已覆盖 · 更新于 {formatDateTimeZh(metadata.updated_at)}
    </div>
  );
}
