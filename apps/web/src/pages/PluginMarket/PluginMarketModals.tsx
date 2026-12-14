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
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";

import type {
  BackendExtensionPoint,
  InstalledPluginEntry,
  PluginSourceTier,
  RawBackendPluginStatus,
  UserNotificationChannelRecord,
} from "./pluginMarketTypes";

const LABEL_CLASS = "mb-1.5 block text-xs font-medium text-foreground";
const HINT_CLASS = "mt-1 text-xs text-muted-foreground";
const FIELD_ERROR_CLASS = "mt-1 text-xs text-status-danger";
const SELECT_CLASS =
  "h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-0 text-sm leading-none text-foreground aria-invalid:border-destructive";
const TEXTAREA_CLASS =
  "w-full resize-y rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-2 text-sm text-foreground placeholder:text-muted-foreground aria-invalid:border-destructive";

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

function DetailField({ label, value }: { label: string; value: ReactNode }): ReactNode {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 text-sm text-foreground">{value}</dd>
    </div>
  );
}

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

export function RegisterPlatformPluginModal({
  open,
  initialExt,
  showInitialValidationDemo = false,
  onClose,
  onRegistered,
}: {
  open: boolean;
  initialExt: BackendExtensionPoint;
  showInitialValidationDemo?: boolean;
  onClose: () => void;
  onRegistered: (payload: {
    extensionPoint: BackendExtensionPoint;
    displayName: string;
    endpointUrl: string;
    authToken: string;
    manifestJson: string;
    sourceTier: PluginSourceTier;
    activateImmediately: boolean;
    rateLimitPerMinute: number;
  }) => Promise<void> | void;
}): ReactNode {
  const formId = useId();
  const idPrefix = useId();
  const [ext, setExt] = useState<BackendExtensionPoint>(initialExt);
  const [displayName, setDisplayName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [sourceTier, setSourceTier] = useState<PluginSourceTier>("third_party");
  const [activateImmediately, setActivateImmediately] = useState(true);
  const [rateLimit, setRateLimit] = useState("60");
  const [manifestJson, setManifestJson] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const nameRef = useRef<HTMLInputElement | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);
  const manifestRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setExt(initialExt);
    setSubmitError(null);
    if (showInitialValidationDemo) {
      setDisplayName("远程高空巡检检测插件");
      setEndpointUrl("http://10.24.8.15:8090?debug=1");
      setAuthToken("short-token-12");
      setErrors({
        endpointUrl:
          "服务地址不能携带查询参数或锚点；请改为纯基础地址（如 http://10.24.8.15:8090），并确认已在系统白名单放行该私网网段。",
        authToken: "访问令牌至少需要 32 个字符，请重新生成高熵 Bearer Token 后粘贴。",
      });
    } else {
      setDisplayName("");
      setEndpointUrl("");
      setAuthToken("");
      setManifestJson("");
      setErrors({});
    }
  }, [open, initialExt, showInitialValidationDemo]);

  const isTrainer = ext === "trainer";

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    const trimmedName = displayName.trim();
    const trimmedUrl = endpointUrl.trim();
    const trimmedToken = authToken.trim();

    if (!trimmedName) {
      nextErrors.displayName = "请填写便于团队识别的插件显示名称（1–64 个字符）。";
    }

    if (isTrainer) {
      if (!manifestJson.trim()) {
        nextErrors.manifestJson =
          "请粘贴 yoao-extension-manifest/v1 清单与 entrypoint describe 产出的能力快照 JSON。";
      }
    } else {
      if (!trimmedUrl) {
        nextErrors.endpointUrl = "请填写以 http:// 或 https:// 开头的插件服务基础地址。";
      } else {
        try {
          const parsed = new URL(trimmedUrl);
          if (
            (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
            parsed.search ||
            parsed.hash ||
            parsed.username
          ) {
            nextErrors.endpointUrl =
              "服务地址须为不含凭据、查询参数与锚点的 HTTP(S) 基础地址（如 http://127.0.0.1:8090）。";
          }
        } catch {
          nextErrors.endpointUrl = "服务地址格式无效，请输入完整的 http:// 或 https:// 地址。";
        }
      }
      if (trimmedToken.length < 32) {
        nextErrors.authToken = "访问令牌长度不足 32 位，请使用至少 32 位随机字符的 Bearer Token。";
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      if (nextErrors.displayName) nameRef.current?.focus();
      else if (nextErrors.endpointUrl) urlRef.current?.focus();
      else if (nextErrors.authToken) tokenRef.current?.focus();
      else if (nextErrors.manifestJson) manifestRef.current?.focus();
      return;
    }

    setErrors({});
    setSubmitError(null);
    setSubmitting(true);
    void Promise.resolve(
      onRegistered({
        extensionPoint: ext,
        displayName: trimmedName,
        endpointUrl: trimmedUrl,
        authToken: trimmedToken,
        manifestJson: manifestJson.trim(),
        sourceTier,
        activateImmediately,
        rateLimitPerMinute: Number.parseInt(rateLimit, 10) || 60,
      }),
    )
      .catch((err) => {
        setSubmitError(err instanceof Error ? err.message : "插件注册失败，请检查地址与令牌后重试");
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const nameId = `${idPrefix}-name`;
  const urlId = `${idPrefix}-url`;
  const tokenId = `${idPrefix}-token`;
  const tierId = `${idPrefix}-tier`;
  const rateId = `${idPrefix}-rate`;
  const manifestId = `${idPrefix}-manifest`;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`注册${EXTENSION_POINT_LABELS[ext]}插件`}
      width={620}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" form={formId} variant="primary" disabled={submitting}>
            {submitting ? (
              <>
                <Spinner className="size-3.5" />
                正在探活并登记…
              </>
            ) : isTrainer ? (
              "登记训练器清单"
            ) : (
              "探活并注册插件"
            )}
          </Button>
        </div>
      }
    >
      <form id={formId} noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
        {submitError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
          >
            <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
            <span>{submitError}</span>
          </div>
        )}
        <div>
          <div className={LABEL_CLASS}>扩展点类型</div>
          <SegmentedControl
            aria-label="选择要注册的插件扩展点"
            value={ext}
            onValueChange={(next) => {
              if (next) {
                setExt(next as BackendExtensionPoint);
                setErrors({});
              }
            }}
          >
            <SegmentedControlItem value="inference">推理服务</SegmentedControlItem>
            <SegmentedControlItem value="trainer">训练器</SegmentedControlItem>
            <SegmentedControlItem value="format_adapter">格式适配器</SegmentedControlItem>
            <SegmentedControlItem value="notification_channel">通知渠道</SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div>
          <label htmlFor={nameId} className={LABEL_CLASS}>
            显示名称
          </label>
          <Input
            id={nameId}
            ref={nameRef}
            value={displayName}
            maxLength={64}
            placeholder="例如 产线缺陷检测直连服务"
            aria-invalid={Boolean(errors.displayName)}
            aria-describedby={errors.displayName ? `${nameId}-err` : undefined}
            onChange={(e) => setDisplayName(e.target.value)}
          />
          {errors.displayName && (
            <p id={`${nameId}-err`} className={FIELD_ERROR_CLASS}>
              {errors.displayName}
            </p>
          )}
        </div>

        {!isTrainer ? (
          <>
            <div>
              <label htmlFor={urlId} className={LABEL_CLASS}>
                服务基础地址
              </label>
              <Input
                id={urlId}
                ref={urlRef}
                value={endpointUrl}
                maxLength={512}
                placeholder="https://plugin-host.internal.example.com"
                aria-invalid={Boolean(errors.endpointUrl)}
                aria-describedby={
                  errors.endpointUrl ? `${urlId}-hint ${urlId}-err` : `${urlId}-hint`
                }
                onChange={(e) => setEndpointUrl(e.target.value)}
                className="font-mono"
              />
              <p id={`${urlId}-hint`} className={HINT_CLASS}>
                提交时实时核验 <span className="font-mono">/health</span> 与{" "}
                <span className="font-mono">/setup</span>。私网或本机回环地址须先在{" "}
                <Link
                  to="/settings?section=system"
                  className="text-foreground underline underline-offset-2"
                >
                  高级设置出网白名单
                </Link>{" "}
                中显式放行。
              </p>
              {errors.endpointUrl && (
                <p id={`${urlId}-err`} className={FIELD_ERROR_CLASS}>
                  {errors.endpointUrl}
                </p>
              )}
            </div>

            <div>
              <label htmlFor={tokenId} className={LABEL_CLASS}>
                共享访问令牌 (Bearer Token)
              </label>
              <Input
                id={tokenId}
                ref={tokenRef}
                type="password"
                autoComplete="new-password"
                value={authToken}
                placeholder="至少 32 位高熵随机令牌"
                aria-invalid={Boolean(errors.authToken)}
                aria-describedby={
                  errors.authToken ? `${tokenId}-hint ${tokenId}-err` : `${tokenId}-hint`
                }
                onChange={(e) => setAuthToken(e.target.value)}
                className="font-mono"
              />
              <p id={`${tokenId}-hint`} className={HINT_CLASS}>
                由所属领域 Owner 使用独立 Fernet 密钥加密存管；退役时不可逆抹除密文。
              </p>
              {errors.authToken && (
                <p id={`${tokenId}-err`} className={FIELD_ERROR_CLASS}>
                  {errors.authToken}
                </p>
              )}
            </div>
          </>
        ) : (
          <div>
            <label htmlFor={manifestId} className={LABEL_CLASS}>
              训练器清单与能力快照 JSON
            </label>
            <textarea
              id={manifestId}
              ref={manifestRef}
              rows={5}
              value={manifestJson}
              placeholder='{"manifest_schema":"yoao-extension-manifest/v1","extension_point":"trainer", ...}'
              aria-invalid={Boolean(errors.manifestJson)}
              aria-describedby={
                errors.manifestJson ? `${manifestId}-hint ${manifestId}-err` : `${manifestId}-hint`
              }
              onChange={(e) => setManifestJson(e.target.value)}
              className={cn(TEXTAREA_CLASS, "font-mono text-xs")}
            />
            <p id={`${manifestId}-hint`} className={HINT_CLASS}>
              遵循「发现不等于资格」原则：登记仅冻结能力快照，进入生产队列前须在详情弹窗提交隔离冒烟资格核验报告。
            </p>
            {errors.manifestJson && (
              <p id={`${manifestId}-err`} className={FIELD_ERROR_CLASS}>
                {errors.manifestJson}
              </p>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 border-t border-border pt-4 max-sm:grid-cols-1">
          <div>
            <label htmlFor={tierId} className={LABEL_CLASS}>
              来源治理层级
            </label>
            <select
              id={tierId}
              value={sourceTier}
              aria-describedby={`${tierId}-hint`}
              onChange={(e) => setSourceTier(e.target.value as PluginSourceTier)}
              className={SELECT_CLASS}
            >
              <option value="third_party">第三方 / 团队自建</option>
              <option value="official">官方认证制品</option>
            </select>
            <p id={`${tierId}-hint`} className={HINT_CLASS}>
              仅由超管权威指定，绝不采信端点自报值，且不豁免鉴权与隔离门禁。
            </p>
          </div>

          {ext === "notification_channel" ? (
            <div>
              <label htmlFor={rateId} className={LABEL_CLASS}>
                全局投递限流（次/分钟）
              </label>
              <Input
                id={rateId}
                type="number"
                min={1}
                max={600}
                value={rateLimit}
                onChange={(e) => setRateLimit(e.target.value)}
                className="tabular-nums"
              />
              <p className={HINT_CLASS}>可填 1–600 次/分钟，防止通知风暴击穿外部 IM 网关。</p>
            </div>
          ) : !isTrainer ? (
            <div className="flex flex-col justify-center gap-1.5 pt-2">
              <div className="flex items-center gap-2">
                <Switch
                  id={`${idPrefix}-activate`}
                  checked={activateImmediately}
                  onCheckedChange={setActivateImmediately}
                />
                <label
                  htmlFor={`${idPrefix}-activate`}
                  className="cursor-pointer text-sm font-medium text-foreground"
                >
                  探活通过后立即启用
                </label>
              </div>
              <p className="m-0 text-xs text-muted-foreground">
                关闭时仅保留为已预留状态，暂不对外承接业务流量。
              </p>
            </div>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}

export function GovernanceInstanceDetailModal({
  entry,
  open,
  onClose,
  onQualifyTrainer,
  onApproveInferenceAssets,
  onUpdateChannelRateLimit,
  onProbe,
  probing,
  probeMessage,
}: {
  entry: InstalledPluginEntry | null;
  open: boolean;
  onClose: () => void;
  onQualifyTrainer: (pluginId: string, sha256: string) => void;
  onApproveInferenceAssets: (installationId: string) => void;
  onUpdateChannelRateLimit: (channelId: string, rateLimit: number) => void;
  onProbe: (uid: string) => void;
  probing: boolean;
  probeMessage: string | null;
}): ReactNode {
  const idPrefix = useId();
  const [reportSha, setReportSha] = useState(
    "9f3e2c81a40b7d16e52c09a8b341f7d2c6e8041a9b72d5e3f108c4a6b29d7e15",
  );
  const [qualifyError, setQualifyError] = useState<string | null>(null);
  const [channelRate, setChannelRate] = useState("60");

  useEffect(() => {
    if (!entry) return;
    setQualifyError(null);
    if (entry.extensionPoint === "notification_channel") {
      setChannelRate(String(entry.raw.rate_limit_per_minute));
    }
  }, [entry]);

  if (!entry) {
    return (
      <Modal open={false} onClose={onClose} title="插件实例治理详情" width={700}>
        {null}
      </Modal>
    );
  }

  const statusMeta = STATUS_BADGE_META[entry.rawStatus];
  const isRetired = entry.rawStatus === "retired";
  const supportsProbe = entry.extensionPoint !== "trainer" && !isRetired;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`${EXTENSION_POINT_LABELS[entry.extensionPoint]}详情 · ${entry.displayName}`}
      width={700}
      footer={
        <div className="flex justify-end">
          <Button type="button" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={entry.sourceTier === "official" ? "accent" : "outline"}>
            {entry.sourceTier === "official" ? "官方" : "第三方"}
          </Badge>
          <Badge variant="default">{RUNTIME_KIND_LABELS[entry.runtimeKind]}</Badge>
          <Badge variant={statusMeta.variant} dot={statusMeta.dot}>
            {statusMeta.label}
          </Badge>
          <Badge variant="outline" className="tabular-nums">
            修订版本 r{entry.revision}
          </Badge>
          {entry.attentionBadge && (
            <Badge variant={entry.attentionBadge.variant}>{entry.attentionBadge.label}</Badge>
          )}
        </div>

        {entry.description && (
          <p className="m-0 text-sm text-muted-foreground">{entry.description}</p>
        )}

        <section className="flex flex-col gap-2.5 border-t border-border pt-4">
          <h3 className="m-0 text-sm font-semibold text-foreground">权威身份与契约摘要</h3>
          <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 max-sm:grid-cols-1">
            <DetailField
              label="插件标识"
              value={<span className="font-mono text-xs">{entry.pluginId}</span>}
            />
            <DetailField
              label="版本与线协议"
              value={
                <span className="font-mono text-xs">
                  v{entry.version} · {entry.protocolVersion}
                </span>
              }
            />
            <DetailField
              label="治理实例主键"
              value={
                <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                  <span className="break-all font-mono text-xs">{entry.primaryId}</span>
                  <CopyValueButton value={entry.primaryId} kind="id" label="复制实例主键" />
                </span>
              }
            />
            <DetailField label="发布方与许可" value={`${entry.publisher} · ${entry.license}`} />
            {entry.artifact && (
              <div className="col-span-2 max-sm:col-span-1">
                <DetailField
                  label="不可变 OCI 制品摘要"
                  value={
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                      <span className="break-all font-mono text-xs">{entry.artifact}</span>
                      <CopyValueButton value={entry.artifact} kind="hash" label="复制制品摘要" />
                    </span>
                  }
                />
              </div>
            )}
            {entry.extensionPoint === "inference" &&
              entry.raw.installation.manifest.asset_manifest_sha256 && (
                <div className="col-span-2 max-sm:col-span-1">
                  <DetailField
                    label="资产清单 SHA-256（全文展示）"
                    value={
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                        <span className="break-all font-mono text-xs">
                          {entry.raw.installation.manifest.asset_manifest_sha256}
                        </span>
                        <CopyValueButton
                          value={entry.raw.installation.manifest.asset_manifest_sha256}
                          kind="hash"
                          label="复制资产清单哈希"
                        />
                      </span>
                    }
                  />
                </div>
              )}
          </dl>
        </section>

        {entry.extensionPoint === "trainer" && (
          <section className="flex flex-col gap-3 border-t border-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="m-0 text-sm font-semibold text-foreground">
                  训练器三步资格门禁（发现不等于资格）
                </h3>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  必须先核验离线基座权重与断网沙箱真实冒烟报告
                  SHA-256，才能进入已核验并允许在线学习队列启用。
                </p>
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                <Badge variant="success">1. 清单已登记</Badge>
                <Badge variant={entry.raw.qualification_report_sha256 ? "success" : "warning"}>
                  2. 资格核验
                </Badge>
                <Badge variant={entry.rawStatus === "enabled" ? "success" : "outline"}>
                  3. 生产启用
                </Badge>
              </div>
            </div>

            {entry.raw.qualification_report_sha256 ? (
              <dl className="m-0 grid grid-cols-1 gap-2">
                <DetailField
                  label="已核验隔离冒烟报告 SHA-256"
                  value={
                    <span className="break-all font-mono text-xs">
                      {entry.raw.qualification_report_sha256}
                    </span>
                  }
                />
              </dl>
            ) : (
              <form
                noValidate
                onSubmit={(e) => {
                  e.preventDefault();
                  const cleaned = reportSha.trim().toLowerCase();
                  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
                    setQualifyError("资格核验报告摘要须为 64 位小写十六进制 SHA-256 字符串。");
                    return;
                  }
                  setQualifyError(null);
                  onQualifyTrainer(entry.primaryId, cleaned);
                }}
                className="flex flex-col gap-2.5"
              >
                <div>
                  <label htmlFor={`${idPrefix}-qual-sha`} className={LABEL_CLASS}>
                    隔离冒烟报告 SHA-256
                  </label>
                  <Input
                    id={`${idPrefix}-qual-sha`}
                    value={reportSha}
                    maxLength={64}
                    aria-invalid={Boolean(qualifyError)}
                    aria-describedby={qualifyError ? `${idPrefix}-qual-err` : undefined}
                    onChange={(e) => setReportSha(e.target.value)}
                    className="font-mono"
                  />
                  {qualifyError && (
                    <p id={`${idPrefix}-qual-err`} className={FIELD_ERROR_CLASS}>
                      {qualifyError}
                    </p>
                  )}
                </div>
                <div className="flex justify-end">
                  <Button type="submit" size="sm" variant="primary">
                    <Icon name="clipboardCheck" size={12} />
                    提交资格核验报告并晋升
                  </Button>
                </div>
              </form>
            )}
          </section>
        )}

        {entry.extensionPoint === "inference" &&
          entry.raw.installation.manifest.asset_manifest_sha256 && (
            <section className="flex flex-col gap-2.5 border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="m-0 text-sm font-semibold text-foreground">
                    容器权重资产清单审批
                  </h3>
                  <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                    容器推理插件采取默认拒绝门禁，必须对模型资产来源与 SHA-256
                    显式批准后方可执行内置模型预测。
                  </p>
                </div>
                {entry.assetApproved ? (
                  <Badge variant="success" dot>
                    资产清单已批准
                  </Badge>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    onClick={() => onApproveInferenceAssets(entry.primaryId)}
                  >
                    批准当前资产清单 (r{entry.revision})
                  </Button>
                )}
              </div>
            </section>
          )}

        {entry.extensionPoint === "format_adapter" && (
          <section className="flex flex-col gap-2 border-t border-border pt-4">
            <h3 className="m-0 text-sm font-semibold text-foreground">
              动态导入导出选项 Schema 预览
            </h3>
            <p className="m-0 text-xs text-muted-foreground">
              启用后自动注入项目导入向导与导出弹窗；停用后立即从新作业列表中隐藏，已落库历史标注仍完整可读。
            </p>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(entry.raw.option_schema.properties ?? {}).map(([propKey, spec]) => (
                <Badge key={propKey} variant="outline">
                  <span className="font-mono">{propKey}</span> · {spec.title ?? spec.type}
                </Badge>
              ))}
            </div>
          </section>
        )}

        {entry.extensionPoint === "notification_channel" && !isRetired && (
          <section className="flex flex-col gap-2.5 border-t border-border pt-4">
            <h3 className="m-0 text-sm font-semibold text-foreground">渠道速率限制与凭据状态</h3>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const parsed = Number.parseInt(channelRate, 10);
                if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 600) {
                  onUpdateChannelRateLimit(entry.primaryId, parsed);
                }
              }}
              className="flex flex-wrap items-end gap-2.5"
            >
              <div className="min-w-[180px] flex-1">
                <label htmlFor={`${idPrefix}-ch-rate`} className={LABEL_CLASS}>
                  每分钟最大投递数 (1–600)
                </label>
                <Input
                  id={`${idPrefix}-ch-rate`}
                  type="number"
                  min={1}
                  max={600}
                  value={channelRate}
                  onChange={(e) => setChannelRate(e.target.value)}
                  className="tabular-nums"
                />
              </div>
              <Button type="submit" size="sm" variant="default">
                保存限流配额
              </Button>
            </form>
          </section>
        )}

        {supportsProbe && (
          <section className="flex flex-col gap-2.5 border-t border-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="m-0 text-sm font-semibold text-foreground">只读实时探活</h3>
                <p className="m-0 mt-0.5 text-xs text-muted-foreground">
                  只读请求端点 <span className="font-mono">/health</span> 与{" "}
                  <span className="font-mono">/setup</span>，不改写任何已冻结清单或审批记录。
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={probing}
                onClick={() => onProbe(entry.uid)}
              >
                {probing ? <Spinner className="size-3.5" /> : <Icon name="activity" size={12} />}
                {probing ? "正在探活…" : "只读探活"}
              </Button>
            </div>
            {probeMessage && (
              <div className="flex items-start gap-2 rounded-md border border-status-positive bg-status-positive-soft px-3 py-2 text-xs text-status-positive">
                <Icon name="checkCircle" size={14} className="mt-0.5 shrink-0" />
                <span>{probeMessage}</span>
              </div>
            )}
          </section>
        )}
      </div>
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
