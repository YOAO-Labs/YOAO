import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import type { CustomThemePluginPreference } from "@/api/auth";
import { pluginsApi, type PluginUrlInspectResponse } from "@/api/plugins";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import type { BackendExtensionPoint, StaticCatalogPluginManifest } from "./pluginMarketTypes";
import { URL_PLUGIN_QUICK_SAMPLES, resolveInitialUrlFromSlug } from "./urlPluginRegistry";

export interface UrlPluginInstallModalProps {
  open: boolean;
  initialSlugOrUrl: string;
  isSuperAdmin: boolean;
  onClose: () => void;
  onInstallPersonalTheme: (pref: CustomThemePluginPreference) => void;
  onPreviewCatalogPlugin: (manifest: StaticCatalogPluginManifest) => void;
  onOpenPlatformRegister: (ext: BackendExtensionPoint, sourceUrl: string) => void;
}

function toCustomThemePreference(
  res: PluginUrlInspectResponse,
): CustomThemePluginPreference | null {
  const m = res.manifest;
  if (!res.ok || !m || m.extension_point !== "theme" || !res.theme_tokens || !res.content_hash) {
    return null;
  }
  const baseAppearance: "light" | "dark" = res.theme_tokens.dark ? "dark" : "light";
  return {
    plugin_id: m.plugin_id,
    version: m.version,
    display_name: m.display_name,
    description: m.description,
    publisher: m.publisher,
    license: m.license,
    homepage: m.homepage ?? null,
    source_url: res.source_url,
    content_hash: res.content_hash,
    base_appearance: baseAppearance,
    tokens: res.theme_tokens,
    readme_markdown: res.readme_markdown ?? "",
    icon_data_url: res.icon_data_url ?? null,
  };
}

function toPreviewCatalogManifest(
  res: PluginUrlInspectResponse,
): StaticCatalogPluginManifest | null {
  const m = res.manifest;
  if (!res.ok || !m) return null;
  if (m.extension_point === "theme") return null;
  const extPoint = m.extension_point as BackendExtensionPoint;
  return {
    catalogId: m.plugin_id,
    category: extPoint,
    scopeTier: extPoint === "notification_channel" ? "personal" : "project",
    displayName: m.display_name,
    version: m.version,
    publisher: m.publisher,
    license: m.license,
    sourceTier: "third_party",
    summary: m.description || `从 ${res.source_url} 检出的第三方扩展插件。`,
    capabilities: m.capabilities,
    homepage: m.homepage ?? undefined,
    brandIconSrc: res.icon_data_url ?? undefined,
    installedFromUrl: res.source_url,
    customReadmeMarkdown: res.readme_markdown ?? undefined,
    customContentHash: res.content_hash ?? undefined,
    backendBinding: {
      extensionPoint: extPoint,
      matchPluginIds: [m.plugin_id],
      supportsWebDirectRegistration: extPoint !== "trainer",
      cliInstallCommand: m.artifact ? `yoao plugins install ${m.artifact}` : undefined,
    },
  };
}

export function UrlPluginInstallModal({
  open,
  initialSlugOrUrl,
  isSuperAdmin,
  onClose,
  onInstallPersonalTheme,
  onPreviewCatalogPlugin,
  onOpenPlatformRegister,
}: UrlPluginInstallModalProps): ReactNode {
  const inputRef = useRef<HTMLInputElement>(null);
  const [urlInput, setUrlInput] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [outcome, setOutcome] = useState<PluginUrlInspectResponse | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);

  const runInspection = async (targetUrl: string) => {
    const trimmed = targetUrl.trim();
    if (!trimmed) {
      setOutcome({
        ok: false,
        error_code: "empty_source_url",
        title: "请输入插件仓库或清单 URL",
        message: "支持 GitHub / GitLab 仓库链接、单仓子路径链接或 manifest.json 直链。",
        recovery_hint:
          "例如 https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/format-adapter/labelme-json",
        source_url: "",
        needs_approval: true,
        grants: [],
        files: [],
      });
      inputRef.current?.focus();
      return;
    }
    setInspecting(true);
    setRequestError(null);
    try {
      const res = await pluginsApi.inspectUrl(trimmed);
      setOutcome(res);
      if (!res.ok) {
        inputRef.current?.focus();
      }
    } catch (err) {
      setOutcome(null);
      setRequestError(err instanceof Error ? err.message : "清单预检请求失败，请稍后重试");
    } finally {
      setInspecting(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    if (initialSlugOrUrl && initialSlugOrUrl !== "1") {
      const resolved = resolveInitialUrlFromSlug(initialSlugOrUrl);
      setUrlInput(resolved);
      void runInspection(resolved);
    } else {
      setUrlInput("");
      setOutcome(null);
      setRequestError(null);
    }
  }, [open, initialSlugOrUrl]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runInspection(urlInput);
  };

  const hasUrlError = Boolean(requestError) || (outcome !== null && !outcome.ok);
  const themePref = outcome ? toCustomThemePreference(outcome) : null;
  const previewManifest = outcome ? toPreviewCatalogManifest(outcome) : null;

  const footer = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">
        服务端离线零代码预检：校验 manifest.json、tokens.json 词法与对比度，不执行远端脚本。
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          取消
        </Button>
        {themePref && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => onInstallPersonalTheme(themePref)}
          >
            <Icon name="download" size={13} />
            安装并查看 README
          </Button>
        )}
        {previewManifest && outcome?.manifest && (
          <>
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => onPreviewCatalogPlugin(previewManifest)}
            >
              <Icon name="book" size={13} />
              预览 README 详情
            </Button>
            {isSuperAdmin && outcome.manifest.extension_point !== "theme" && (
              <Button
                type="button"
                size="sm"
                variant="primary"
                onClick={() =>
                  onOpenPlatformRegister(
                    outcome.manifest!.extension_point as BackendExtensionPoint,
                    outcome.source_url,
                  )
                }
              >
                <Icon name="shield" size={13} />
                前往平台实例注册
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  );

  return (
    <Modal open={open} onClose={onClose} title="从 URL 安装第三方插件" width={640} footer={footer}>
      <div className="flex flex-col gap-4">
        <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-2">
          <label htmlFor="plugin-url-input" className="text-xs font-medium text-foreground">
            Git 仓库地址、子路径或 manifest.json 清单链接
          </label>
          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <Input
              ref={inputRef}
              id="plugin-url-input"
              type="url"
              value={urlInput}
              onChange={(event) => setUrlInput(event.target.value)}
              placeholder="https://github.com/owner/repo@v1.0.0 或 .../tree/main/plugins/..."
              aria-invalid={hasUrlError || undefined}
              aria-describedby={
                hasUrlError ? "plugin-url-hint plugin-url-error" : "plugin-url-hint"
              }
              className="min-w-0 flex-1 font-mono text-sm"
            />
            <Button
              type="submit"
              size="sm"
              variant="default"
              disabled={inspecting}
              className="shrink-0"
            >
              {inspecting ? <Spinner className="size-3.5" /> : <Icon name="scan" size={13} />}
              {inspecting ? "检测中…" : "检测仓库清单"}
            </Button>
          </div>
          <p id="plugin-url-hint" className="m-0 text-xs text-muted-foreground">
            自动探测目标目录下的 <span className="font-mono text-foreground">manifest.json</span>、
            <span className="font-mono text-foreground">README.zh-CN.md</span> /{" "}
            <span className="font-mono text-foreground">README.md</span> 与声明载荷文件；严禁在 URL
            中携带明文用户名或 Token。
          </p>

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="text-xs text-muted-foreground">快捷示例：</span>
            {URL_PLUGIN_QUICK_SAMPLES.map((sample) => (
              <button
                key={sample.slug}
                type="button"
                disabled={inspecting}
                onClick={() => {
                  setUrlInput(sample.url);
                  void runInspection(sample.url);
                }}
                className="inline-flex h-(--sc-ctrl-h-xs) items-center gap-1 rounded-md border border-border bg-card px-(--sc-ctrl-px-xs) text-xs leading-none text-foreground transition-colors hover:bg-accent disabled:opacity-50"
              >
                <span>{sample.label}</span>
                <span className="text-muted-foreground">· {sample.badgeText}</span>
              </button>
            ))}
          </div>
        </form>

        {requestError && (
          <div
            id="plugin-url-error"
            role="alert"
            className="flex items-start gap-2 rounded-md border border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
          >
            <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
            <span>{requestError}</span>
          </div>
        )}

        {outcome && !outcome.ok && (
          <div
            id="plugin-url-error"
            role="alert"
            className="flex flex-col gap-2 border-t border-border pt-3"
          >
            <div className="flex items-start gap-2 rounded-md border border-status-danger bg-status-danger-soft px-3 py-2 text-xs text-status-danger">
              <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
              <div className="flex flex-col gap-1">
                <span className="font-semibold">{outcome.title ?? "清单检测失败"}</span>
                {outcome.message && <span>{outcome.message}</span>}
                {outcome.recovery_hint && (
                  <span className="text-foreground">{outcome.recovery_hint}</span>
                )}
              </div>
            </div>

            {outcome.files && outcome.files.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-1">
                <span className="text-xs font-medium text-foreground">目标目录文件扫描记录</span>
                {outcome.files.map((file) => (
                  <div
                    key={file.path}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-1.5 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-foreground">{file.path}</span>
                      <span className="text-muted-foreground">{file.detail}</span>
                    </div>
                    <Badge variant={file.status === "valid" ? "success" : "danger"} dot>
                      {file.status === "valid"
                        ? "已检测到"
                        : file.status === "missing"
                          ? "缺失"
                          : "校验未通过"}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {outcome?.ok && outcome.manifest && (
          <div className="flex flex-col gap-3 border-t border-border pt-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {outcome.manifest.display_name}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    v{outcome.manifest.version}
                  </span>
                  <Badge variant={outcome.needs_approval ? "warning" : "success"} dot>
                    {outcome.needs_approval ? "需超管审批指纹" : "纯数据扩展 · 免审批"}
                  </Badge>
                </div>
                <span className="text-xs text-muted-foreground">
                  发布方：{outcome.manifest.publisher} · 许可：{outcome.manifest.license} · 协议{" "}
                  <span className="font-mono text-foreground">
                    {outcome.manifest.protocol_version}
                  </span>
                </span>
              </div>
              {outcome.content_hash && (
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span className="font-mono">{outcome.content_hash.slice(0, 12)}…</span>
                  <CopyValueButton value={outcome.content_hash} label="整包 SHA-256" />
                </div>
              )}
            </div>

            {outcome.needs_approval ? (
              <div className="flex items-start justify-between gap-2 rounded-md border border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution">
                <div className="flex items-start gap-2">
                  <Icon name="shieldAlert" size={14} className="mt-0.5 shrink-0" />
                  <div className="flex flex-col gap-0.5">
                    <span className="font-semibold">
                      已触发执行门禁（approval_required）：检测到隔离服务或容器扩展声明
                    </span>
                    <span className="text-foreground">
                      {isSuperAdmin
                        ? `您当前为超级管理员，核对指纹 ${outcome.approval_fingerprint ?? ""} 后可前往平台实例治理台完成登记。`
                        : `普通成员可先预览 README 与 manifest.json；实际部署须由超级管理员核验指纹 ${outcome.approval_fingerprint ?? ""} 后完成。`}
                    </span>
                  </div>
                </div>
                {outcome.approval_fingerprint && (
                  <CopyValueButton
                    value={`${outcome.source_url} (${outcome.approval_fingerprint})`}
                    label="审批指纹"
                  />
                )}
              </div>
            ) : (
              <div className="flex items-start gap-2 rounded-md border border-status-positive bg-status-positive-soft px-3 py-2 text-xs text-status-positive">
                <Icon name="checkCircle" size={14} className="mt-0.5 shrink-0" />
                <span>{outcome.execution_summary}</span>
              </div>
            )}

            {outcome.files && outcome.files.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  文件静态检测结果（{outcome.files.length} 项）
                </span>
                {outcome.files.map((file) => (
                  <div
                    key={file.path}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border py-1.5 text-xs last:border-b-0"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-mono font-medium text-foreground">{file.path}</span>
                      <span className="text-muted-foreground">{file.detail}</span>
                    </div>
                    <Badge
                      variant={
                        file.status === "valid"
                          ? "success"
                          : file.status === "missing"
                            ? "default"
                            : "danger"
                      }
                      dot={file.status !== "missing"}
                    >
                      {file.status === "valid"
                        ? "核验通过"
                        : file.status === "missing"
                          ? "未提供"
                          : "校验失败"}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
