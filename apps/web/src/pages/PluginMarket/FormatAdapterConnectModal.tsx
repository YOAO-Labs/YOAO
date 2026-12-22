import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";

import { parseStrictJsonObject } from "./pluginCanonicalHash";
import type {
  ExternalPluginSourceTier,
  FormatAdapterRegistrationPayload,
  PlatformRegisterPrefill,
} from "./pluginMarketTypes";
import {
  REGISTER_FIELD_ERROR_CLASS,
  REGISTER_HINT_CLASS,
  REGISTER_LABEL_CLASS,
  REGISTER_SELECT_CLASS,
  REGISTER_TEXTAREA_CLASS,
  RegisterPrefillSourceBanner,
  RegisterSubmitErrorAlert,
  SourceTierField,
  scrubSecret,
  validateEndpointBaseUrl,
  validatePublicHomepageUrl,
} from "./pluginRegisterFormHelpers";

export interface FormatAdapterConnectModalProps {
  open: boolean;
  prefill?: PlatformRegisterPrefill | null;
  onClose: () => void;
  onSubmit: (payload: FormatAdapterRegistrationPayload) => Promise<void> | void;
}

export function FormatAdapterConnectModal({
  open,
  prefill = null,
  onClose,
  onSubmit,
}: FormatAdapterConnectModalProps): ReactNode {
  const formId = useId();
  const idPrefix = useId();

  const [displayName, setDisplayName] = useState(prefill?.displayName ?? "");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>(
    prefill?.sourceTier ?? "third_party",
  );
  const [activateImmediately, setActivateImmediately] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState(prefill?.description ?? "");
  const [homepage, setHomepage] = useState(prefill?.homepage ?? "");
  const [mode, setMode] = useState<"direct" | "managed">("direct");
  const [manifestJson, setManifestJson] = useState(prefill?.rawManifestJson ?? "");

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const nameRef = useRef<HTMLInputElement | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setDisplayName(prefill?.displayName ?? "");
    setEndpointUrl("");
    setAuthToken("");
    setSourceTier(prefill?.sourceTier ?? "third_party");
    setActivateImmediately(true);
    setDescription(prefill?.description ?? "");
    setHomepage(prefill?.homepage ?? "");
    setMode("direct");
    setManifestJson(prefill?.rawManifestJson ?? "");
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
      nextErrors.primaryName = "请填写便于团队识别的适配器显示名称（1–64 个字符）。";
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

    let parsedManifest: Record<string, unknown> | undefined;
    if (mode === "managed" || manifestJson.trim()) {
      const parsed = parseStrictJsonObject(manifestJson, "格式适配器 manifest.json");
      if (!parsed.ok) {
        nextErrors.manifestJson = parsed.error;
        setAdvancedOpen(true);
      } else {
        parsedManifest = parsed.value;
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      if (nextErrors.primaryName) nameRef.current?.focus();
      else if (nextErrors.endpointUrl) urlRef.current?.focus();
      else if (nextErrors.authToken) tokenRef.current?.focus();
      return;
    }

    const payload: FormatAdapterRegistrationPayload = {
      extensionPoint: "format_adapter",
      displayName: trimmedName,
      endpointUrl: trimmedUrl,
      authToken: trimmedToken,
      mode,
      sourceTier,
      activateImmediately,
      description: trimmedDescription || undefined,
      homepage: trimmedHomepage || undefined,
      manifest: parsedManifest,
    };

    setErrors({});
    setSubmitError(null);
    setSubmitting(true);
    void Promise.resolve(onSubmit(payload))
      .catch((err) => {
        const rawMsg =
          err instanceof Error ? err.message : "格式适配器接入失败，请检查地址与令牌后重试";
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
  const activateId = `${idPrefix}-activate`;
  const hpId = `${idPrefix}-hp`;
  const descId = `${idPrefix}-desc`;
  const modeId = `${idPrefix}-mode`;
  const manifestId = `${idPrefix}-manifest`;

  const modalTitle = prefill?.displayName
    ? `接入格式适配器 · ${prefill.displayName}`
    : "接入格式适配器端点";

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
          <Button type="submit" form={formId} variant="primary" disabled={submitting}>
            {submitting ? (
              <>
                <Spinner className="size-3.5" />
                正在探活并接入…
              </>
            ) : (
              "探活并接入适配器"
            )}
          </Button>
        </div>
      }
    >
      <form id={formId} noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
        <RegisterPrefillSourceBanner sourceUrl={prefill?.sourceUrl} />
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
            placeholder="例如 LabelMe JSON 适配器"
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
            placeholder="https://adapter-host.internal.example.com"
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
            由格式适配器 Owner 使用独立 Fernet 密钥加密存管；退役时不可逆抹除密文。
          </p>
          {errors.authToken && (
            <p id={`${tokenId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.authToken}
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3 border-t border-border pt-4 max-sm:grid-cols-1">
          <SourceTierField id={tierId} value={sourceTier} onChange={setSourceTier} />
          <div className="flex flex-col justify-center gap-1.5 pt-2">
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
                探活通过后立即启用
              </label>
            </div>
            <p className="m-0 text-xs text-muted-foreground">
              关闭时仅保留为已预留状态，暂不对项目导入导出开放。
            </p>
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
            更多元数据与高级选项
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
                  placeholder="https://example.com/adapter"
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
                  placeholder="简要描述格式适配器支持的数据格式或用途"
                  onChange={(e) => setDescription(e.target.value)}
                  className={REGISTER_TEXTAREA_CLASS}
                />
              </div>

              <div>
                <label htmlFor={modeId} className={REGISTER_LABEL_CLASS}>
                  运行接入模式
                </label>
                <select
                  id={modeId}
                  value={mode}
                  onChange={(e) => setMode(e.target.value as "direct" | "managed")}
                  className={REGISTER_SELECT_CLASS}
                >
                  <option value="direct">HTTP 直连 (direct)</option>
                  <option value="managed">受管容器 (managed · 需附带 manifest.json)</option>
                </select>
              </div>

              {(mode === "managed" || manifestJson.trim()) && (
                <div>
                  <label htmlFor={manifestId} className={REGISTER_LABEL_CLASS}>
                    格式适配器主清单 (<span className="font-mono">manifest.json</span>)
                  </label>
                  <textarea
                    id={manifestId}
                    rows={4}
                    value={manifestJson}
                    placeholder='{"manifest_schema":"yoao-extension-manifest/v1","extension_point":"format_adapter",...}'
                    aria-invalid={Boolean(errors.manifestJson)}
                    aria-describedby={errors.manifestJson ? `${manifestId}-err` : undefined}
                    onChange={(e) => setManifestJson(e.target.value)}
                    className={cn(REGISTER_TEXTAREA_CLASS, "font-mono text-xs")}
                  />
                  {errors.manifestJson && (
                    <p id={`${manifestId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                      {errors.manifestJson}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </form>
    </Modal>
  );
}
