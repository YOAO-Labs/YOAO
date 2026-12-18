import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

import {
  adminInferencePluginsApi,
  formatInferencePluginError,
  type DirectPluginPrecheckResponse,
  type ManagedModelCompatibility,
} from "@/api/adminInferencePlugins";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";

import type {
  DirectInferenceRegistrationPayload,
  ExternalPluginSourceTier,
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
  SHA256_HEX_RE,
  SourceTierField,
  scrubSecret,
  validateEndpointBaseUrl,
  validatePublicHomepageUrl,
} from "./pluginRegisterFormHelpers";

interface CompatibilityDraftRow {
  rowKey: number;
  framework: string;
  format: string;
  runtime_device: "cpu" | "cuda";
}

function generateHighEntropyToken(): string {
  const bytes = new Uint8Array(36);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export interface DirectInferenceConnectModalProps {
  open: boolean;
  prefill?: PlatformRegisterPrefill | null;
  showInitialValidationDemo?: boolean;
  onClose: () => void;
  onSubmit: (payload: DirectInferenceRegistrationPayload) => Promise<void> | void;
}

export function DirectInferenceConnectModal({
  open,
  prefill = null,
  showInitialValidationDemo = false,
  onClose,
  onSubmit,
}: DirectInferenceConnectModalProps): ReactNode {
  const formId = useId();
  const idPrefix = useId();

  const [registryName, setRegistryName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>("third_party");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [homepage, setHomepage] = useState("");
  const [publisher, setPublisher] = useState("");
  const [license, setLicense] = useState("");
  const [assetManifestSha256, setAssetManifestSha256] = useState("");
  const [compatRows, setCompatRows] = useState<CompatibilityDraftRow[]>([]);
  const [nextRowKey, setNextRowKey] = useState(1);
  const [approvedManagedEvaluation, setApprovedManagedEvaluation] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [generatedTokenNotice, setGeneratedTokenNotice] = useState(false);
  const [prechecking, setPrechecking] = useState(false);
  const [precheckError, setPrecheckError] = useState<string | null>(null);
  const [precheckResult, setPrecheckResult] = useState<DirectPluginPrecheckResponse | null>(null);
  const [precheckedSignature, setPrecheckedSignature] = useState<string | null>(null);

  const nameRef = useRef<HTMLInputElement | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setSubmitError(null);
    setAdvancedOpen(false);
    setGeneratedTokenNotice(false);
    setPrechecking(false);
    setPrecheckError(null);
    setPrecheckResult(null);
    setPrecheckedSignature(null);
    if (showInitialValidationDemo) {
      setRegistryName("远程高空巡检检测插件");
      setDisplayName("远程高空巡检检测插件");
      setEndpointUrl("http://10.24.8.15:8090?debug=1");
      setAuthToken("short-token-12");
      setSourceTier("third_party");
      setDescription("");
      setHomepage("");
      setPublisher("");
      setLicense("");
      setAssetManifestSha256("");
      setCompatRows([]);
      setNextRowKey(1);
      setApprovedManagedEvaluation(false);
      setErrors({
        endpointUrl:
          "服务地址不能携带查询参数或锚点；请改为纯基础地址（如 http://10.24.8.15:8090），并确认已在系统白名单放行该私网网段。",
        authToken: "访问令牌至少需要 32 个字符，请重新生成高熵 Bearer Token 后粘贴。",
      });
    } else {
      setRegistryName(prefill?.name ?? prefill?.displayName ?? "");
      setDisplayName(prefill?.displayName ?? "");
      setEndpointUrl("");
      setAuthToken("");
      setSourceTier(prefill?.sourceTier ?? "third_party");
      setDescription(prefill?.description ?? "");
      setHomepage(prefill?.homepage ?? "");
      setPublisher(prefill?.publisher ?? "");
      setLicense(prefill?.license ?? "");
      setAssetManifestSha256("");
      setCompatRows([]);
      setNextRowKey(1);
      setApprovedManagedEvaluation(false);
      setErrors({});
    }
  }, [open, prefill, showInitialValidationDemo]);

  const hasValidCompatibility = compatRows.some((row) => row.framework.trim().length > 0);
  useEffect(() => {
    if (!hasValidCompatibility && approvedManagedEvaluation) {
      setApprovedManagedEvaluation(false);
    }
  }, [hasValidCompatibility, approvedManagedEvaluation]);

  const addCompatRow = () => {
    setCompatRows((prev) => [
      ...prev,
      { rowKey: nextRowKey, framework: "", format: "", runtime_device: "cpu" },
    ]);
    setNextRowKey((prev) => prev + 1);
  };

  const updateCompatRow = (
    rowKey: number,
    patch: Partial<Omit<CompatibilityDraftRow, "rowKey">>,
  ) => {
    setCompatRows((prev) =>
      prev.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row)),
    );
  };

  const removeCompatRow = (rowKey: number) => {
    setCompatRows((prev) => prev.filter((row) => row.rowKey !== rowKey));
  };

  const handleGenerateToken = () => {
    const nextToken = generateHighEntropyToken();
    setAuthToken(nextToken);
    setGeneratedTokenNotice(true);
    setPrecheckResult(null);
    setPrecheckedSignature(null);
    setErrors((prev) => {
      if (!prev.authToken) return prev;
      const next = { ...prev };
      delete next.authToken;
      return next;
    });
  };

  const handlePrecheck = async () => {
    const trimmedUrl = endpointUrl.trim();
    const trimmedToken = authToken.trim();
    const nextErrors: Record<string, string> = {};
    const urlError = validateEndpointBaseUrl(trimmedUrl);
    if (urlError) nextErrors.endpointUrl = urlError;
    if (trimmedToken.length < 32) {
      nextErrors.authToken = "访问令牌至少需要 32 个字符，请先填写或生成高熵令牌。";
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors((prev) => ({ ...prev, ...nextErrors }));
      return;
    }
    setPrechecking(true);
    setPrecheckError(null);
    try {
      const result = await adminInferencePluginsApi.precheckDirect({
        url: trimmedUrl,
        auth_token: trimmedToken,
      });
      setPrecheckResult(result);
      setPrecheckedSignature(`${result.normalized_url}::${trimmedToken}`);
      if (!registryName.trim()) {
        setRegistryName(result.plugin_id);
      }
      if (result.asset_manifest_sha256) {
        setAssetManifestSha256(result.asset_manifest_sha256);
      }
      if (result.managed_model_compatibility.length > 0) {
        setCompatRows(
          result.managed_model_compatibility.map((entry, idx) => ({
            rowKey: idx + 1,
            framework: entry.framework,
            format: entry.format ?? "",
            runtime_device: entry.runtime_device === "cuda" ? "cuda" : "cpu",
          })),
        );
        setNextRowKey(result.managed_model_compatibility.length + 1);
      }
      if (result.managed_model_compatibility.length > 0 || result.asset_manifest_sha256) {
        setAdvancedOpen(true);
      }
    } catch (err) {
      setPrecheckResult(null);
      setPrecheckedSignature(null);
      setPrecheckError(scrubSecret(formatInferencePluginError(err), trimmedToken));
    } finally {
      setPrechecking(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};

    const trimmedName = registryName.trim();
    const trimmedDisplayName = displayName.trim();
    const trimmedUrl = endpointUrl.trim();
    const trimmedToken = authToken.trim();
    const trimmedDescription = description.trim();
    const trimmedHomepage = homepage.trim();
    const trimmedAssetSha = assetManifestSha256.trim().toLowerCase();

    if (!trimmedName) {
      nextErrors.primaryName = "请填写便于区分服务实例的注册名称（1–255 个字符）。";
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
    if (trimmedAssetSha && !SHA256_HEX_RE.test(trimmedAssetSha)) {
      nextErrors.assetManifestSha256 = "资产清单 SHA-256 必须是 64 位小写十六进制字符串。";
      setAdvancedOpen(true);
    }

    const approvedCompatibility: ManagedModelCompatibility[] = [];
    const seenCompatKeys = new Set<string>();
    for (const row of compatRows) {
      const fw = row.framework.trim();
      const fmt = row.format.trim();
      if (!fw) {
        nextErrors.compat = "受控模型兼容项的框架名称不能为空，请补全或删除空白行。";
        setAdvancedOpen(true);
        break;
      }
      const normalizedFormat = fmt ? fmt : null;
      const dedupeKey = `${fw}\0${normalizedFormat ?? ""}\0${row.runtime_device}`;
      if (seenCompatKeys.has(dedupeKey)) {
        nextErrors.compat = `受控模型兼容项重复：${fw} / ${normalizedFormat ?? "原生权重"} / ${row.runtime_device}`;
        setAdvancedOpen(true);
        break;
      }
      seenCompatKeys.add(dedupeKey);
      approvedCompatibility.push({
        framework: fw,
        format: normalizedFormat,
        runtime_device: row.runtime_device,
      });
    }
    if (approvedManagedEvaluation && approvedCompatibility.length === 0) {
      nextErrors.compat = "批准受控评估前，请至少填写一条受控模型兼容项。";
      setAdvancedOpen(true);
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      if (nextErrors.primaryName) nameRef.current?.focus();
      else if (nextErrors.endpointUrl) urlRef.current?.focus();
      else if (nextErrors.authToken) tokenRef.current?.focus();
      return;
    }

    const normalizedTrimmedUrl = trimmedUrl.replace(/\/+$/, "");
    const activeObservationToken =
      precheckResult && precheckedSignature === `${normalizedTrimmedUrl}::${trimmedToken}`
        ? precheckResult.observation_token
        : undefined;

    const payload: DirectInferenceRegistrationPayload = {
      extensionPoint: "inference",
      name: trimmedName,
      displayName: trimmedDisplayName || trimmedName,
      endpointUrl: trimmedUrl,
      authToken: trimmedToken,
      sourceTier,
      description: trimmedDescription || undefined,
      homepage: trimmedHomepage || undefined,
      publisher: publisher.trim() || undefined,
      license: license.trim() || undefined,
      assetManifestSha256: trimmedAssetSha || undefined,
      approvedManagedModelCompatibility: approvedCompatibility,
      approvedManagedEvaluation,
      observationToken: activeObservationToken,
    };

    setErrors({});
    setSubmitError(null);
    setSubmitting(true);
    void Promise.resolve(onSubmit(payload))
      .catch((err) => {
        setSubmitError(scrubSecret(formatInferencePluginError(err), trimmedToken));
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const nameId = `${idPrefix}-name`;
  const displayNameId = `${idPrefix}-display-name`;
  const urlId = `${idPrefix}-url`;
  const tokenId = `${idPrefix}-token`;
  const tierId = `${idPrefix}-tier`;
  const descId = `${idPrefix}-desc`;
  const hpId = `${idPrefix}-hp`;
  const pubId = `${idPrefix}-pub`;
  const licId = `${idPrefix}-lic`;
  const assetShaId = `${idPrefix}-asset-sha`;
  const evalId = `${idPrefix}-managed-eval`;

  const modalTitle = prefill?.displayName
    ? `HTTP 直连推理端点 · ${prefill.displayName}`
    : "接入 HTTP 直连推理端点";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      width={660}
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
            ) : (
              "探活并注册激活"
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
            注册名称
          </label>
          <Input
            id={nameId}
            ref={nameRef}
            value={registryName}
            maxLength={255}
            placeholder="例如 remote-libreyolo-direct"
            aria-invalid={Boolean(errors.primaryName)}
            aria-describedby={errors.primaryName ? `${nameId}-err` : undefined}
            onChange={(e) => setRegistryName(e.target.value)}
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
            placeholder="https://plugin-host.internal.example.com"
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
          <div className="mb-1 flex items-center justify-between gap-2">
            <label htmlFor={tokenId} className={cn(REGISTER_LABEL_CLASS, "mb-0")}>
              共享访问令牌 (Bearer Token)
            </label>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={handleGenerateToken}>
                生成高熵令牌
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={prechecking}
                onClick={() => void handlePrecheck()}
              >
                {prechecking ? <Spinner className="size-3.5" /> : null}
                鉴权预检并预填
              </Button>
            </div>
          </div>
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
            onChange={(e) => {
              setAuthToken(e.target.value);
              setGeneratedTokenNotice(false);
            }}
            className="font-mono"
          />
          {generatedTokenNotice && (
            <p className="mt-1 text-xs text-status-caution">
              已生成高熵随机令牌。请先将该令牌配置到远端推理插件服务端，再执行鉴权预检或提交接入。
            </p>
          )}
          <p id={`${tokenId}-hint`} className={REGISTER_HINT_CLASS}>
            由推理插件 Owner 使用独立 Fernet 密钥加密存管；退役时不可逆抹除密文。
          </p>
          {errors.authToken && (
            <p id={`${tokenId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.authToken}
            </p>
          )}
          {precheckError && <p className={REGISTER_FIELD_ERROR_CLASS}>{precheckError}</p>}
          {precheckResult && (
            <div className="mt-2 border-t border-border pt-2 text-xs text-muted-foreground">
              <div className="font-medium text-foreground">
                预检已通过：{precheckResult.plugin_id} ({precheckResult.version}) ·{" "}
                {precheckResult.logical_device}
              </div>
              <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
                <span>模型数：{precheckResult.models.length}</span>
                <span>池数：{Object.keys(precheckResult.pools).length}</span>
                <span>兼容回流声明：{precheckResult.managed_model_compatibility.length} 项</span>
                <span>
                  评估能力：{precheckResult.managed_evaluation_supported ? "已声明" : "未声明"}
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3 border-t border-border pt-4 max-sm:grid-cols-1">
          <SourceTierField id={tierId} value={sourceTier} onChange={setSourceTier} />
          <div className="flex flex-col justify-center gap-1 pt-2">
            <span className="text-xs font-medium text-foreground">直连注册生效方式</span>
            <p className="m-0 text-xs text-muted-foreground">
              后端完成实时探活、GPU
              碰撞检查与路由对账后直接激活进入已启用态，后续可按需停用或排空退役。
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
            更多元数据与高级授权（模型回流 / 评估 / 资产门禁）
          </button>

          {advancedOpen && (
            <div className="mt-3 flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
                <div>
                  <label htmlFor={displayNameId} className={REGISTER_LABEL_CLASS}>
                    展示名称（可选）
                  </label>
                  <Input
                    id={displayNameId}
                    value={displayName}
                    maxLength={64}
                    placeholder="留空默认沿用注册名称"
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor={hpId} className={REGISTER_LABEL_CLASS}>
                    主页地址（可选）
                  </label>
                  <Input
                    id={hpId}
                    value={homepage}
                    maxLength={255}
                    placeholder="https://example.com/plugin"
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
                  placeholder="简要描述推理服务用途或运行环境"
                  onChange={(e) => setDescription(e.target.value)}
                  className={REGISTER_TEXTAREA_CLASS}
                />
              </div>

              <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
                <div>
                  <label htmlFor={pubId} className={REGISTER_LABEL_CLASS}>
                    发布方（可选）
                  </label>
                  <Input
                    id={pubId}
                    value={publisher}
                    maxLength={255}
                    placeholder="留空按默认规则补齐"
                    onChange={(e) => setPublisher(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor={licId} className={REGISTER_LABEL_CLASS}>
                    许可证（可选）
                  </label>
                  <Input
                    id={licId}
                    value={license}
                    maxLength={255}
                    placeholder="例如 Apache-2.0"
                    onChange={(e) => setLicense(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label htmlFor={assetShaId} className={REGISTER_LABEL_CLASS}>
                  资产清单 SHA-256（可选）
                </label>
                <Input
                  id={assetShaId}
                  value={assetManifestSha256}
                  maxLength={64}
                  placeholder="64 位小写十六进制摘要（外部管理权重时留空）"
                  aria-invalid={Boolean(errors.assetManifestSha256)}
                  aria-describedby={
                    errors.assetManifestSha256
                      ? `${assetShaId}-hint ${assetShaId}-err`
                      : `${assetShaId}-hint`
                  }
                  onChange={(e) => setAssetManifestSha256(e.target.value)}
                  className="font-mono"
                />
                <p id={`${assetShaId}-hint`} className={REGISTER_HINT_CLASS}>
                  仅当需要为直连插件强制资产审批门禁时填写；外部托管权重保持留空即可。
                </p>
                {errors.assetManifestSha256 && (
                  <p id={`${assetShaId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                    {errors.assetManifestSha256}
                  </p>
                )}
              </div>

              <fieldset className="m-0 flex min-w-0 flex-col gap-2.5 border-0 border-t border-border p-0 pt-3">
                <legend className="mb-1 text-xs font-medium text-foreground">
                  受控模型兼容性与评估授权
                </legend>
                <p className="m-0 text-xs text-muted-foreground">
                  遵循「发现不等于资格」：仅当需要允许该直连插件承接在线学习模型回流时，在此显式批准与端点{" "}
                  <span className="font-mono">/setup</span> 声明相交的兼容条目。
                </p>

                {compatRows.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {compatRows.map((row, index) => {
                      const fwId = `${idPrefix}-compat-fw-${row.rowKey}`;
                      const fmtId = `${idPrefix}-compat-fmt-${row.rowKey}`;
                      const devId = `${idPrefix}-compat-dev-${row.rowKey}`;
                      return (
                        <div
                          key={row.rowKey}
                          className="grid grid-cols-[1fr_1fr_110px_auto] items-end gap-2 max-sm:grid-cols-1"
                        >
                          <div>
                            <label htmlFor={fwId} className={REGISTER_LABEL_CLASS}>
                              框架 #{index + 1}
                            </label>
                            <Input
                              id={fwId}
                              value={row.framework}
                              maxLength={64}
                              placeholder="例如 libreyolo"
                              onChange={(e) =>
                                updateCompatRow(row.rowKey, { framework: e.target.value })
                              }
                              className="font-mono"
                            />
                          </div>
                          <div>
                            <label htmlFor={fmtId} className={REGISTER_LABEL_CLASS}>
                              格式（可空）
                            </label>
                            <Input
                              id={fmtId}
                              value={row.format}
                              maxLength={64}
                              placeholder="原生留空，如 onnx"
                              onChange={(e) =>
                                updateCompatRow(row.rowKey, { format: e.target.value })
                              }
                              className="font-mono"
                            />
                          </div>
                          <div>
                            <label htmlFor={devId} className={REGISTER_LABEL_CLASS}>
                              运行设备
                            </label>
                            <select
                              id={devId}
                              value={row.runtime_device}
                              onChange={(e) =>
                                updateCompatRow(row.rowKey, {
                                  runtime_device: e.target.value as "cpu" | "cuda",
                                })
                              }
                              className={REGISTER_SELECT_CLASS}
                            >
                              <option value="cpu">CPU</option>
                              <option value="cuda">CUDA</option>
                            </select>
                          </div>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            aria-label={`删除兼容项 ${index + 1}`}
                            onClick={() => removeCompatRow(row.rowKey)}
                            className="h-(--sc-ctrl-h-md) text-muted-foreground hover:text-status-danger"
                          >
                            <Icon name="trash" size={13} />
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div>
                  <Button type="button" size="xs" variant="default" onClick={addCompatRow}>
                    <Icon name="plus" size={11} />
                    添加受控模型兼容项
                  </Button>
                </div>

                {errors.compat && <p className={REGISTER_FIELD_ERROR_CLASS}>{errors.compat}</p>}

                <div className="flex items-start gap-2 pt-1">
                  <Checkbox
                    id={evalId}
                    checked={approvedManagedEvaluation}
                    disabled={!hasValidCompatibility}
                    aria-describedby={`${evalId}-hint`}
                    onCheckedChange={(checked) => setApprovedManagedEvaluation(checked === true)}
                    className="mt-0.5"
                  />
                  <div className="flex flex-col">
                    <label
                      htmlFor={evalId}
                      className={cn(
                        "text-sm font-medium",
                        hasValidCompatibility
                          ? "cursor-pointer text-foreground"
                          : "cursor-not-allowed text-muted-foreground",
                      )}
                    >
                      批准受控评估 (<span className="font-mono">managed_evaluation</span>)
                    </label>
                    <p id={`${evalId}-hint`} className={REGISTER_HINT_CLASS}>
                      仅在至少填写一条受控模型兼容项且端点 /setup 声明支持受控评估时可启用。
                    </p>
                  </div>
                </div>
              </fieldset>
            </div>
          )}
        </section>
      </form>
    </Modal>
  );
}
