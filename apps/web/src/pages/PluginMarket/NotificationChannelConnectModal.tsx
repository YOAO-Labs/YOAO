import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

import type { PluginSettingsResponse } from "@/api/pluginSettings";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import type {
  ExternalPluginSourceTier,
  NotificationChannelRegistrationPayload,
  PlatformRegisterPrefill,
} from "./pluginMarketTypes";
import {
  REGISTER_FIELD_ERROR_CLASS,
  REGISTER_HINT_CLASS,
  REGISTER_LABEL_CLASS,
  REGISTER_TEXTAREA_CLASS,
  RegisterPrefillSourceBanner,
  RegisterSubmitErrorAlert,
  SourceTierField,
  scrubSecret,
  validateEndpointBaseUrl,
  validatePublicHomepageUrl,
} from "./pluginRegisterFormHelpers";

export interface NotificationChannelConnectModalProps {
  open: boolean;
  prefill?: PlatformRegisterPrefill | null;
  pluginSettings?: PluginSettingsResponse | null;
  onAllowlistHost?: (host: string, allowInsecureHttp: boolean) => Promise<void>;
  onClose: () => void;
  onSubmit: (payload: NotificationChannelRegistrationPayload) => Promise<void> | void;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "127.0.0.1" ||
    lower === "::1"
  );
}

function isPrivateIpv4OrInternalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (/^10\.\d+\.\d+\.\d+$/.test(lower)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(lower)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(lower)) return true;
  return !lower.includes(".") || lower.endsWith(".internal") || lower.endsWith(".local");
}

function hostMatchesAllowlist(hostname: string, entries: readonly string[]): boolean {
  const target = hostname.toLowerCase().replace(/\.$/, "");
  return entries.some((entry) => {
    const clean = entry.trim().toLowerCase();
    if (!clean) return false;
    if (clean.startsWith(".")) return target === clean.slice(1) || target.endsWith(clean);
    return target === clean;
  });
}

export function NotificationChannelConnectModal({
  open,
  prefill = null,
  pluginSettings = null,
  onAllowlistHost,
  onClose,
  onSubmit,
}: NotificationChannelConnectModalProps): ReactNode {
  const formId = useId();
  const idPrefix = useId();

  const [displayName, setDisplayName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>("third_party");
  const [rateLimit, setRateLimit] = useState("60");
  const [activateImmediately, setActivateImmediately] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [homepage, setHomepage] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [allowlistingHost, setAllowlistingHost] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const encryptionKeyMissing =
    pluginSettings !== null &&
    !pluginSettings.readiness.notification_channel_encryption_key_configured;

  const endpointHostGuardHint = useMemo(() => {
    const raw = endpointUrl.trim();
    if (!raw || !pluginSettings) return null;
    try {
      const parsed = new URL(raw);
      const hostname = parsed.hostname;
      if (!hostname) return null;
      if (isLoopbackHost(hostname)) {
        return { kind: "loopback_blocked" as const, hostname, isHttp: parsed.protocol === "http:" };
      }
      const hostEntries =
        pluginSettings.allowlists.find((item) => item.key === "notification_channel_host_allowlist")
          ?.entries ?? [];
      const insecureEntries =
        pluginSettings.allowlists.find(
          (item) => item.key === "notification_channel_allow_insecure_http_hosts",
        )?.entries ?? [];
      const isHttp = parsed.protocol === "http:";
      const needsHostAllowlist =
        isPrivateIpv4OrInternalHost(hostname) && !hostMatchesAllowlist(hostname, hostEntries);
      const needsInsecureAllowlist = isHttp && !hostMatchesAllowlist(hostname, insecureEntries);
      if (!needsHostAllowlist && !needsInsecureAllowlist) return null;
      return {
        kind: "needs_allowlist" as const,
        hostname,
        isHttp,
        needsHostAllowlist,
        needsInsecureAllowlist,
      };
    } catch {
      return null;
    }
  }, [endpointUrl, pluginSettings]);

  const nameRef = useRef<HTMLInputElement | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setDisplayName(prefill?.displayName ?? "");
    setEndpointUrl("");
    setAuthToken("");
    setSourceTier(prefill?.sourceTier ?? "third_party");
    setRateLimit("60");
    setActivateImmediately(true);
    setDescription(prefill?.description ?? "");
    setHomepage(prefill?.homepage ?? "");
    setAdvancedOpen(false);
    setSubmitError(null);
    setErrors({});
  }, [open, prefill]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};

    const trimmedName = displayName.trim();
    const trimmedUrl = endpointUrl.trim();
    const trimmedToken = authToken.trim();
    const trimmedDescription = description.trim();
    const trimmedHomepage = homepage.trim();

    if (!trimmedName) {
      nextErrors.primaryName = "请填写便于团队识别的通知渠道显示名称（1–64 个字符）。";
    }
    const urlError = validateEndpointBaseUrl(trimmedUrl);
    if (urlError) {
      nextErrors.endpointUrl = urlError;
    }
    if (trimmedToken.length < 32) {
      nextErrors.authToken = "访问令牌长度不足 32 位，请使用至少 32 位随机字符的 Bearer Token。";
    }
    if (trimmedHomepage) {
      const hpErr = validatePublicHomepageUrl(trimmedHomepage);
      if (hpErr) {
        nextErrors.homepage = hpErr;
        setAdvancedOpen(true);
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      if (nextErrors.primaryName) nameRef.current?.focus();
      else if (nextErrors.endpointUrl) urlRef.current?.focus();
      else if (nextErrors.authToken) tokenRef.current?.focus();
      return;
    }

    const parsedRate = Number.parseInt(rateLimit, 10);
    const payload: NotificationChannelRegistrationPayload = {
      extensionPoint: "notification_channel",
      displayName: trimmedName,
      endpointUrl: trimmedUrl,
      authToken: trimmedToken,
      sourceTier,
      activateImmediately,
      rateLimitPerMinute:
        Number.isFinite(parsedRate) && parsedRate >= 1 && parsedRate <= 600 ? parsedRate : 60,
      description: trimmedDescription || undefined,
      homepage: trimmedHomepage || undefined,
    };

    setErrors({});
    setSubmitError(null);
    setSubmitting(true);
    void Promise.resolve(onSubmit(payload))
      .catch((err) => {
        const rawMsg =
          err instanceof Error ? err.message : "通知渠道接入失败，请检查地址与令牌后重试";
        setSubmitError(scrubSecret(rawMsg, trimmedToken));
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
  const activateId = `${idPrefix}-activate`;
  const hpId = `${idPrefix}-hp`;
  const descId = `${idPrefix}-desc`;

  const modalTitle = prefill?.displayName
    ? `接入通知渠道 · ${prefill.displayName}`
    : "接入通知渠道服务";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      width={640}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            disabled={submitting || encryptionKeyMissing}
          >
            {submitting ? (
              <>
                <Spinner className="size-3.5" />
                正在探活并接入…
              </>
            ) : (
              "探活并接入通知渠道"
            )}
          </Button>
        </div>
      }
    >
      <form id={formId} noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
        <RegisterPrefillSourceBanner sourceUrl={prefill?.sourceUrl} />
        {encryptionKeyMissing && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-status-danger bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
          >
            <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
            <span>
              服务端尚未配置 <span className="font-mono">NOTIFICATION_CHANNEL_ENCRYPTION_KEY</span>
              ，无法加密存管通知渠道访问令牌。请在后端环境变量中配置独立 Fernet 密钥并重启 API
              后再接入。
            </span>
          </div>
        )}
        <RegisterSubmitErrorAlert message={submitError} />

        <div>
          <label htmlFor={nameId} className={REGISTER_LABEL_CLASS}>
            显示名称
          </label>
          <Input
            id={nameId}
            ref={nameRef}
            value={displayName}
            maxLength={64}
            placeholder="例如 飞书机器人私信"
            aria-invalid={Boolean(errors.primaryName)}
            aria-describedby={errors.primaryName ? `${nameId}-err` : undefined}
            onChange={(e) => setDisplayName(e.target.value)}
          />
          {errors.primaryName && (
            <p id={`${nameId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.primaryName}
            </p>
          )}
        </div>

        <div>
          <label htmlFor={urlId} className={REGISTER_LABEL_CLASS}>
            服务基础地址
          </label>
          <Input
            id={urlId}
            ref={urlRef}
            value={endpointUrl}
            maxLength={512}
            placeholder="https://notify-host.internal.example.com"
            aria-invalid={Boolean(errors.endpointUrl)}
            aria-describedby={errors.endpointUrl ? `${urlId}-hint ${urlId}-err` : `${urlId}-hint`}
            onChange={(e) => setEndpointUrl(e.target.value)}
            className="font-mono"
          />
          <p id={`${urlId}-hint`} className={REGISTER_HINT_CLASS}>
            提交时实时核验 <span className="font-mono">/health</span> 与{" "}
            <span className="font-mono">/setup</span>。私网或本机回环地址须先在{" "}
            <Link
              to="/settings/system#plugin-egress-allowlists"
              className="text-foreground underline underline-offset-2"
            >
              高级设置出网白名单
            </Link>{" "}
            中显式放行。
          </p>
          {endpointHostGuardHint?.kind === "loopback_blocked" && (
            <p className={REGISTER_FIELD_ERROR_CLASS}>
              通知渠道出网守卫禁止访问本机回环地址（
              <span className="font-mono">{endpointHostGuardHint.hostname}</span>
              ），请改用容器网络服务名或宿主机非回环内网 IP。
            </p>
          )}
          {endpointHostGuardHint?.kind === "needs_allowlist" && onAllowlistHost && (
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-caution bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution">
              <span>
                主机 <span className="font-mono">{endpointHostGuardHint.hostname}</span>{" "}
                尚未加入通知渠道出网白名单
                {endpointHostGuardHint.needsInsecureAllowlist ? "（含明文 HTTP 放行）" : ""}。
              </span>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={allowlistingHost}
                onClick={() => {
                  setAllowlistingHost(true);
                  void onAllowlistHost(endpointHostGuardHint.hostname, endpointHostGuardHint.isHttp)
                    .catch((err) => {
                      setSubmitError(err instanceof Error ? err.message : "白名单更新失败");
                    })
                    .finally(() => setAllowlistingHost(false));
                }}
              >
                {allowlistingHost ? <Spinner className="size-3" /> : <Icon name="plus" size={12} />}
                一键放行该主机
              </Button>
            </div>
          )}
          {errors.endpointUrl && (
            <p id={`${urlId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.endpointUrl}
            </p>
          )}
        </div>

        <div>
          <label htmlFor={tokenId} className={REGISTER_LABEL_CLASS}>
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
          <p id={`${tokenId}-hint`} className={REGISTER_HINT_CLASS}>
            由通知渠道 Owner 使用独立 Fernet 密钥加密存管；退役时不可逆抹除密文。
          </p>
          {errors.authToken && (
            <p id={`${tokenId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.authToken}
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3 border-t border-border pt-4 max-sm:grid-cols-1">
          <SourceTierField id={tierId} value={sourceTier} onChange={setSourceTier} />
          <div className="flex flex-col gap-3">
            <div>
              <label htmlFor={rateId} className={REGISTER_LABEL_CLASS}>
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
              <p className={REGISTER_HINT_CLASS}>
                可填 1–600 次/分钟，防止通知风暴击穿外部 IM 网关。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id={activateId}
                checked={activateImmediately}
                onCheckedChange={setActivateImmediately}
              />
              <label
                htmlFor={activateId}
                className="cursor-pointer text-sm font-medium text-foreground"
              >
                登记后立即启用
              </label>
            </div>
          </div>
        </div>

        <section className="border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="inline-flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs font-medium text-foreground"
          >
            <Icon name={advancedOpen ? "chevDown" : "chevRight"} size={13} />
            更多元数据（可选）
          </button>

          {advancedOpen && (
            <div className="mt-3 flex flex-col gap-3">
              <div>
                <label htmlFor={hpId} className={REGISTER_LABEL_CLASS}>
                  主页地址（可选）
                </label>
                <Input
                  id={hpId}
                  value={homepage}
                  maxLength={255}
                  placeholder="https://example.com/channel"
                  aria-invalid={Boolean(errors.homepage)}
                  aria-describedby={errors.homepage ? `${hpId}-err` : `${hpId}-hint`}
                  onChange={(e) => setHomepage(e.target.value)}
                  className="font-mono"
                />
                <p id={`${hpId}-hint`} className={REGISTER_HINT_CLASS}>
                  仅允许公开可访问的 https:// 域名链接。
                </p>
                {errors.homepage && (
                  <p id={`${hpId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                    {errors.homepage}
                  </p>
                )}
              </div>

              <div>
                <label htmlFor={descId} className={REGISTER_LABEL_CLASS}>
                  简介（可选）
                </label>
                <textarea
                  id={descId}
                  rows={2}
                  maxLength={280}
                  value={description}
                  placeholder="简要描述通知渠道适用场景或网关说明"
                  onChange={(e) => setDescription(e.target.value)}
                  className={REGISTER_TEXTAREA_CLASS}
                />
              </div>
            </div>
          )}
        </section>
      </form>
    </Modal>
  );
}
