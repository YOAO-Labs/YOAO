import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";

import {
  adminFormatAdaptersApi,
  type InspectFormatAdapterResponse,
} from "@/api/adminFormatAdapters";
import { ApiError } from "@/api/client";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Switch } from "@/components/shadcn/ui/switch";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import type {
  ExternalPluginSourceTier,
  FormatAdapterPluginRecord,
  FormatAdapterRegistrationPayload,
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
  validatePublicHomepageUrl,
} from "./pluginRegisterFormHelpers";

export interface FormatAdapterConnectModalProps {
  open: boolean;
  prefill?: PlatformRegisterPrefill | null;
  editingEntry?: FormatAdapterPluginRecord | null;
  onClose: () => void;
  onSubmit: (payload: FormatAdapterRegistrationPayload) => Promise<void> | void;
}

function validateAddressInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "请填写格式适配器服务地址，例如 127.0.0.1:18092 或 192.168.1.20:8092。";
  }
  if (/\s/.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    return "服务地址不能包含空格、查询参数或锚点。";
  }
  const candidate = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return "请输入有效的 HTTP(S) 主机和端口，例如 192.168.1.20:8092。";
    }
    return null;
  } catch {
    return "服务地址格式无效，请输入主机与端口，例如 192.168.1.20:8092。";
  }
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `fa-${crypto.randomUUID()}`;
  }
  return `fa-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function extractApiErrorCode(err: unknown): string | undefined {
  if (err instanceof ApiError) return err.code;
  if (err && typeof err === "object") {
    const record = err as { detailRaw?: unknown; detail?: unknown };
    const raw = record.detailRaw ?? record.detail;
    if (raw && typeof raw === "object") {
      const code =
        (raw as { error_code?: unknown; code?: unknown }).error_code ??
        (raw as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) return code;
    }
  }
  return undefined;
}

export function FormatAdapterConnectModal({
  open,
  prefill = null,
  editingEntry = null,
  onClose,
  onSubmit,
}: FormatAdapterConnectModalProps): ReactNode {
  const formId = useId();
  const idPrefix = useId();

  const [address, setAddress] = useState(editingEntry?.endpoint_url ?? "");
  const [authToken, setAuthToken] = useState("");
  const [tokenSectionOpen, setTokenSectionOpen] = useState(editingEntry?.auth_method === "token");
  const [displayName, setDisplayName] = useState(
    editingEntry?.display_name ?? prefill?.displayName ?? "",
  );
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>(
    editingEntry && editingEntry.source_tier !== "builtin"
      ? editingEntry.source_tier
      : (prefill?.sourceTier ?? "third_party"),
  );
  const [activateImmediately, setActivateImmediately] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState(
    editingEntry?.description ?? prefill?.description ?? "",
  );
  const [homepage, setHomepage] = useState(editingEntry?.homepage ?? prefill?.homepage ?? "");
  const [confirmReplace, setConfirmReplace] = useState(Boolean(editingEntry));

  const [inspecting, setInspecting] = useState(false);
  const [inspected, setInspected] = useState<InspectFormatAdapterResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const addressRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey());

  useEffect(() => {
    if (!open) return;
    setAddress(editingEntry?.endpoint_url ?? "");
    setAuthToken("");
    setTokenSectionOpen(editingEntry?.auth_method === "token");
    setDisplayName(editingEntry?.display_name ?? prefill?.displayName ?? "");
    setSourceTier(
      editingEntry && editingEntry.source_tier !== "builtin"
        ? editingEntry.source_tier
        : (prefill?.sourceTier ?? "third_party"),
    );
    setActivateImmediately(true);
    setDescription(editingEntry?.description ?? prefill?.description ?? "");
    setHomepage(editingEntry?.homepage ?? prefill?.homepage ?? "");
    setConfirmReplace(Boolean(editingEntry));
    setAdvancedOpen(false);
    setInspected(null);
    setInspecting(false);
    setSubmitError(null);
    setErrors({});
    idempotencyKeyRef.current = createIdempotencyKey();
  }, [open, prefill, editingEntry]);

  const focusTokenInput = (message?: string) => {
    setTokenSectionOpen(true);
    if (message) {
      setErrors((prev) => ({ ...prev, authToken: message }));
    }
    window.setTimeout(() => tokenRef.current?.focus(), 0);
  };

  const runInspect = async (): Promise<InspectFormatAdapterResponse | null> => {
    const trimmedAddress = address.trim();
    const addrErr = validateAddressInput(trimmedAddress);
    if (addrErr) {
      setErrors({ endpointUrl: addrErr });
      addressRef.current?.focus();
      return null;
    }
    const trimmedToken = authToken.trim();
    setErrors({});
    setSubmitError(null);
    setInspecting(true);
    try {
      const result = await adminFormatAdaptersApi.inspect({
        address: trimmedAddress,
        auth_token: trimmedToken || null,
      });
      setInspected(result);
      idempotencyKeyRef.current = createIdempotencyKey();
      if (result.status === "ready") {
        if (!displayName.trim() && result.display_name) {
          setDisplayName(result.display_name);
        }
        if (result.existing_status === "retired") {
          setConfirmReplace(true);
        }
        return result;
      }
      if (result.status === "auth_required" || result.status === "auth_failed") {
        focusTokenInput(
          result.message ||
            (result.error_code === "strict_mode_requires_auth"
              ? "当前处于严格安全模式，必须填写访问令牌（Bearer Token）。"
              : "该服务需要访问令牌或令牌校验失败，请输入 Bearer Token 后重试。"),
        );
        return result;
      }
      setSubmitError(result.message || "无法识别该格式适配器服务，请检查地址与网络连通性。");
      return result;
    } catch (err) {
      const rawMsg =
        err instanceof Error ? err.message : "地址识别失败，请检查地址和出网策略后重试。";
      setSubmitError(scrubSecret(rawMsg, trimmedToken));
      return null;
    } finally {
      setInspecting(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedAddress = address.trim();
    const trimmedToken = authToken.trim();
    const trimmedName = displayName.trim();
    const trimmedDescription = description.trim();
    const trimmedHomepage = homepage.trim();

    const nextErrors: Record<string, string> = {};
    const addrErr = validateAddressInput(trimmedAddress);
    if (addrErr) {
      nextErrors.endpointUrl = addrErr;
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
      if (nextErrors.endpointUrl) addressRef.current?.focus();
      return;
    }

    let currentInspect = inspected;
    if (!currentInspect || currentInspect.status !== "ready") {
      currentInspect = await runInspect();
      if (!currentInspect || currentInspect.status !== "ready") {
        return;
      }
    }

    const existingId =
      editingEntry?.installation_id ?? currentInspect.existing_installation_id ?? undefined;
    const existingRev = editingEntry?.revision ?? currentInspect.existing_revision ?? undefined;
    const hasExisting = Boolean(existingId && existingRev);
    const shouldReplace =
      Boolean(editingEntry) ||
      currentInspect.existing_status === "retired" ||
      (hasExisting && confirmReplace);

    if (hasExisting && !shouldReplace) {
      setSubmitError(
        `格式「${currentInspect.format_id}」已存在登记记录（状态：${currentInspect.existing_status}）。如需替换为新端点并生成新的安装身份，请勾选下方确认替换选项。`,
      );
      return;
    }

    const payload: FormatAdapterRegistrationPayload = {
      extensionPoint: "format_adapter",
      displayName: trimmedName || currentInspect.display_name || undefined,
      endpointUrl: currentInspect.normalized_url || trimmedAddress,
      authToken: trimmedToken || undefined,
      mode: "direct",
      sourceTier,
      activateImmediately,
      description: trimmedDescription || undefined,
      homepage: trimmedHomepage || undefined,
      idempotencyKey: idempotencyKeyRef.current,
      ...(shouldReplace && existingId && existingRev
        ? {
            replaceExisting: true,
            expectedInstallationId: existingId,
            expectedRevision: existingRev,
          }
        : {}),
    };

    setErrors({});
    setSubmitError(null);
    setSubmitting(true);
    try {
      await Promise.resolve(onSubmit(payload));
    } catch (err) {
      const code = extractApiErrorCode(err);
      const rawMsg =
        err instanceof Error ? err.message : "格式适配器接入失败，请检查地址与令牌后重试";
      const safeMsg = scrubSecret(rawMsg, trimmedToken);
      if (
        code === "plugin_auth_required" ||
        code === "plugin_auth_failed" ||
        code === "strict_mode_requires_auth"
      ) {
        focusTokenInput(safeMsg);
      } else {
        setSubmitError(safeMsg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const urlId = `${idPrefix}-url`;
  const tokenId = `${idPrefix}-token`;
  const nameId = `${idPrefix}-name`;
  const tierId = `${idPrefix}-tier`;
  const activateId = `${idPrefix}-activate`;
  const hpId = `${idPrefix}-hp`;
  const descId = `${idPrefix}-desc`;
  const replaceId = `${idPrefix}-replace`;

  const modalTitle = editingEntry
    ? `修改连接 · ${editingEntry.display_name}`
    : prefill?.displayName
      ? `连接已有服务 · ${prefill.displayName}`
      : "连接已有格式适配器服务";

  const busy = inspecting || submitting;
  const ready = inspected?.status === "ready";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      width={620}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} variant="primary" disabled={busy}>
            {submitting ? (
              <>
                <Spinner className="size-3.5" />
                正在连接…
              </>
            ) : inspecting ? (
              <>
                <Spinner className="size-3.5" />
                正在识别服务…
              </>
            ) : ready ? (
              editingEntry ? (
                "确认更新连接"
              ) : (
                "确认连接并启用"
              )
            ) : (
              "识别并连接"
            )}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        noValidate
        onSubmit={(e) => void handleSubmit(e)}
        className="flex flex-col gap-4"
      >
        <RegisterPrefillSourceBanner sourceUrl={prefill?.sourceUrl} />
        <RegisterSubmitErrorAlert message={submitError} />

        <div>
          <label htmlFor={urlId} className={REGISTER_LABEL_CLASS}>
            服务地址
          </label>
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <Input
                id={urlId}
                ref={addressRef}
                value={address}
                maxLength={512}
                placeholder="127.0.0.1:18092"
                aria-invalid={Boolean(errors.endpointUrl)}
                aria-describedby={
                  errors.endpointUrl ? `${urlId}-hint ${urlId}-err` : `${urlId}-hint`
                }
                onChange={(e) => {
                  setAddress(e.target.value);
                  setInspected(null);
                  idempotencyKeyRef.current = createIdempotencyKey();
                  if (errors.endpointUrl) {
                    setErrors((prev) => {
                      const next = { ...prev };
                      delete next.endpointUrl;
                      return next;
                    });
                  }
                }}
                className="font-mono"
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={busy}
              onClick={() => void runInspect()}
            >
              {inspecting ? (
                <>
                  <Spinner className="size-3.5" />
                  识别中…
                </>
              ) : (
                "识别服务"
              )}
            </Button>
          </div>
          <p id={`${urlId}-hint`} className={REGISTER_HINT_CLASS}>
            支持直接填写 <span className="text-foreground">IP:port</span>（自动补全{" "}
            <span className="text-foreground">http://</span>
            ）。局域网模式下私网与本机服务免令牌直连；严格模式须先配置令牌并在{" "}
            <Link
              to="/settings/system#plugin-egress-allowlists"
              className="text-foreground underline underline-offset-2"
            >
              高级设置出网白名单
            </Link>{" "}
            放行对应地址。
          </p>
          {errors.endpointUrl && (
            <p id={`${urlId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.endpointUrl}
            </p>
          )}
        </div>

        {ready && inspected && (
          <section
            aria-label="识别到的格式适配器信息"
            className="flex flex-col gap-2 border-y border-border py-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="success" dot>
                  已识别
                </Badge>
                <span className="text-sm font-semibold text-foreground">
                  {inspected.display_name || inspected.format_id}
                </span>
                <span className="font-mono text-muted-foreground">{inspected.format_id}</span>
              </div>
              <span className="font-mono text-muted-foreground">
                {inspected.protocol_version} · v{inspected.adapter_version}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
              <span>
                地址：<span className="font-mono text-foreground">{inspected.normalized_url}</span>
              </span>
              <span>模态：{inspected.media_types.join(" / ")}</span>
              <span>
                能力：
                {inspected.capabilities
                  .map((c) => (c === "import" ? "导入" : c === "export" ? "导出" : c))
                  .join(" + ")}
              </span>
              <span>认证：{authToken.trim() ? "Bearer Token" : "局域网免令牌"}</span>
            </div>
            {inspected.existing_status &&
              inspected.existing_status !== "retired" &&
              !editingEntry && (
                <label
                  htmlFor={replaceId}
                  className="mt-1 flex cursor-pointer items-center gap-2 text-xs text-status-caution"
                >
                  <input
                    id={replaceId}
                    type="checkbox"
                    checked={confirmReplace}
                    onChange={(e) => setConfirmReplace(e.target.checked)}
                  />
                  <span>
                    该格式已登记（当前端点{" "}
                    <span className="font-mono">{inspected.existing_endpoint_url}</span>
                    ），勾选以授权替换并生成新安装身份
                  </span>
                </label>
              )}
          </section>
        )}

        <section className="flex flex-col gap-2 border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={tokenSectionOpen}
            onClick={() => setTokenSectionOpen((prev) => !prev)}
            className="inline-flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs font-medium text-foreground"
          >
            <Icon name={tokenSectionOpen ? "chevDown" : "chevRight"} size={13} />
            访问令牌（按需填写）
          </button>

          {tokenSectionOpen && (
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
                placeholder="Bearer Token"
                aria-invalid={Boolean(errors.authToken)}
                aria-describedby={
                  errors.authToken ? `${tokenId}-hint ${tokenId}-err` : `${tokenId}-hint`
                }
                onChange={(e) => {
                  setAuthToken(e.target.value);
                  setInspected(null);
                  idempotencyKeyRef.current = createIdempotencyKey();
                  if (errors.authToken) {
                    setErrors((prev) => {
                      const next = { ...prev };
                      delete next.authToken;
                      return next;
                    });
                  }
                }}
                className="font-mono"
              />
              <p id={`${tokenId}-hint`} className={REGISTER_HINT_CLASS}>
                使用 <span className="font-mono">FORMAT_ADAPTER_ENCRYPTION_KEY</span>{" "}
                加密存储；局域网免令牌服务可留空，断开连接时自动抹除密文与摘要。
              </p>
              {errors.authToken && (
                <p id={`${tokenId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                  {errors.authToken}
                </p>
              )}
            </div>
          )}
        </section>

        <section className="border-t border-border pt-3">
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="inline-flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs font-medium text-foreground"
          >
            <Icon name={advancedOpen ? "chevDown" : "chevRight"} size={13} />
            更多连接选项（名称、来源与启用设置）
          </button>

          {advancedOpen && (
            <div className="mt-3 flex flex-col gap-3">
              <div>
                <label htmlFor={nameId} className={REGISTER_LABEL_CLASS}>
                  显示名称（可选，默认采用服务声明）
                </label>
                <Input
                  id={nameId}
                  value={displayName}
                  maxLength={64}
                  placeholder="留空自动采用 /setup 声明名称"
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </div>

              <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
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
                      连接后立即启用
                    </label>
                  </div>
                  <p className="m-0 text-xs text-muted-foreground">
                    关闭时保留为已预留状态，暂不对项目导入导出开放。
                  </p>
                </div>
              </div>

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
            </div>
          )}
        </section>
      </form>
    </Modal>
  );
}
