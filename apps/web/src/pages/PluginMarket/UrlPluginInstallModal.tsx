import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";

import type { CustomThemePluginPreference } from "@/api/auth";
import {
  pluginsApi,
  type CustomCatalogExtensionPoint,
  type CustomPluginCatalogUpsertRequest,
  type PluginUrlInspectResponse,
} from "@/api/plugins";
import { isWorkbenchArchiveUrl, type WorkbenchPluginSource } from "@/api/workbenchPlugins";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import { parseStrictJsonObject } from "./pluginCanonicalHash";
import { PluginBrandMark } from "./PluginBrandMark";
import type { StaticCatalogPluginManifest } from "./pluginMarketTypes";
import {
  buildLocalizedMarkdown,
  inferFallbackDocLocale,
  toDetectedPluginFiles,
} from "./remoteCatalogMerge";
import { URL_PLUGIN_QUICK_SAMPLES, resolveInitialUrlFromSlug } from "./urlPluginRegistry";

export interface UrlPluginInstallModalProps {
  open: boolean;
  initialSlugOrUrl: string;
  isSuperAdmin: boolean;
  onClose: () => void;
  onInstallPersonalTheme: (pref: CustomThemePluginPreference) => void;
  onInstallWorkbench?: (source: WorkbenchPluginSource) => void;
  onAddCatalogPlugin: (request: CustomPluginCatalogUpsertRequest) => Promise<void> | void;
}

type AddCatalogMode = "url" | "manual";

const MANUAL_CATEGORY_ITEMS: { value: CustomCatalogExtensionPoint; label: string }[] = [
  { value: "inference", label: "推理模型插件" },
  { value: "trainer", label: "训练框架插件" },
  { value: "format_adapter", label: "数据格式适配器" },
];

export function toCustomThemePreference(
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
    readme_markdown_zh_cn: res.readme_markdown_zh_cn ?? null,
    readme_markdown_en: res.readme_markdown_en ?? null,
    install_markdown: res.install_markdown ?? null,
    install_markdown_zh_cn: res.install_markdown_zh_cn ?? null,
    install_markdown_en: res.install_markdown_en ?? null,
    icon_url: res.icon_url ?? null,
  };
}

export function toCatalogManifestFromUrl(
  res: PluginUrlInspectResponse,
): StaticCatalogPluginManifest | null {
  const m = res.manifest;
  if (!res.ok || !m) return null;
  if (m.extension_point === "theme" || m.extension_point === "workbench") return null;
  const extPoint = m.extension_point as CustomCatalogExtensionPoint;
  const detectedFiles = toDetectedPluginFiles(res.files);
  const customReadmeLocales = buildLocalizedMarkdown({
    zhCn: res.readme_markdown_zh_cn,
    en: res.readme_markdown_en,
    fallback: res.readme_markdown,
    fallbackLocale: inferFallbackDocLocale(res.files, "README"),
  });
  const customInstallLocales = buildLocalizedMarkdown({
    zhCn: res.install_markdown_zh_cn,
    en: res.install_markdown_en,
    fallback: res.install_markdown,
    fallbackLocale: inferFallbackDocLocale(res.files, "INSTALL"),
  });
  return {
    catalogId: m.plugin_id,
    category: extPoint,
    scopeTier: "project",
    displayName: m.display_name,
    version: m.version,
    publisher: m.publisher,
    license: m.license,
    sourceTier: "third_party",
    summary: m.description || `从 ${res.source_url} 检出的第三方扩展插件。`,
    capabilities: m.capabilities,
    homepage: m.homepage ?? undefined,
    brandIconSrc: res.icon_url ?? undefined,
    installedFromUrl: res.source_url,
    customReadmeMarkdown: res.readme_markdown ?? undefined,
    customReadmeLocales,
    customInstallLocales,
    customContentHash: res.content_hash ?? undefined,
    customRawManifestJson: res.raw_manifest_json ?? undefined,
    remoteFiles: detectedFiles.length > 0 ? detectedFiles : undefined,
    defaultArtifact: m.artifact ?? undefined,
    backendBinding: {
      extensionPoint: extPoint,
      matchPluginIds: [m.plugin_id],
      supportsWebDirectRegistration: extPoint !== "trainer",
      cliInstallCommand: m.artifact ? `yoao plugins install ${m.artifact}` : undefined,
      projectActionLabel:
        extPoint === "inference"
          ? "前往服务池与项目绑定"
          : extPoint === "trainer"
            ? "前往训练队列"
            : extPoint === "format_adapter"
              ? "前往数据集中心"
              : undefined,
      projectActionHref:
        extPoint === "inference"
          ? "/model-market?tab=registry&registry_view=projects"
          : extPoint === "trainer"
            ? "/training"
            : extPoint === "format_adapter"
              ? "/datasets"
              : undefined,
    },
  };
}

export function UrlPluginInstallModal({
  open,
  initialSlugOrUrl,
  isSuperAdmin,
  onClose,
  onInstallPersonalTheme,
  onInstallWorkbench,
  onAddCatalogPlugin,
}: UrlPluginInstallModalProps): ReactNode {
  const inputRef = useRef<HTMLInputElement>(null);
  const inspection = useRef(0);
  const [mode, setMode] = useState<AddCatalogMode>("url");
  const [urlInput, setUrlInput] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [submittingCatalog, setSubmittingCatalog] = useState(false);
  const [outcome, setOutcome] = useState<PluginUrlInspectResponse | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);

  const [manualCategory, setManualCategory] = useState<CustomCatalogExtensionPoint>("inference");
  const [manualPluginId, setManualPluginId] = useState("");
  const [manualDisplayName, setManualDisplayName] = useState("");
  const [manualVersion, setManualVersion] = useState("1.0.0");
  const [manualPublisher, setManualPublisher] = useState("");
  const [manualLicense, setManualLicense] = useState("Apache-2.0");
  const [manualSummary, setManualSummary] = useState("");
  const [manualHomepage, setManualHomepage] = useState("");
  const [manualArtifact, setManualArtifact] = useState("");
  const [manualRawManifest, setManualRawManifest] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);

  const runInspection = async (targetUrl: string) => {
    const trimmed = targetUrl.trim();
    const generation = ++inspection.current;
    setOutcome(null);
    setRequestError(null);
    if (isWorkbenchArchiveUrl(trimmed)) {
      setInspecting(false);
      return;
    }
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
    try {
      const res = await pluginsApi.inspectUrl(trimmed);
      if (generation !== inspection.current) return;
      setOutcome(res);
      if (!res.ok) {
        inputRef.current?.focus();
      }
    } catch (err) {
      if (generation === inspection.current) {
        setRequestError(err instanceof Error ? err.message : "清单预检请求失败，请稍后重试");
      }
    } finally {
      if (generation === inspection.current) setInspecting(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setManualError(null);
    if (initialSlugOrUrl === "manual") {
      setMode("manual");
      setOutcome(null);
      setRequestError(null);
      return;
    }
    setMode("url");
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

  const applyManifestJsonToManual = (rawText: string) => {
    setManualRawManifest(rawText);
    setManualError(null);
    if (!rawText.trim()) return;
    const parsed = parseStrictJsonObject(rawText, "manifest.json");
    if (!parsed.ok) return;
    const obj = parsed.value;
    const ext = obj.extension_point;
    if (ext === "inference" || ext === "trainer" || ext === "format_adapter") {
      setManualCategory(ext);
    }
    if (typeof obj.plugin_id === "string" && obj.plugin_id.trim()) {
      setManualPluginId(obj.plugin_id.trim());
    }
    if (typeof obj.display_name === "string" && obj.display_name.trim()) {
      setManualDisplayName(obj.display_name.trim());
    }
    if (typeof obj.version === "string" && obj.version.trim()) {
      setManualVersion(obj.version.trim());
    }
    if (typeof obj.publisher === "string" && obj.publisher.trim()) {
      setManualPublisher(obj.publisher.trim());
    }
    if (typeof obj.license === "string" && obj.license.trim()) {
      setManualLicense(obj.license.trim());
    }
    if (typeof obj.description === "string" && obj.description.trim()) {
      setManualSummary(obj.description.trim());
    }
    if (typeof obj.homepage === "string" && obj.homepage.trim()) {
      setManualHomepage(obj.homepage.trim());
    }
    if (typeof obj.artifact === "string" && obj.artifact.trim()) {
      setManualArtifact(obj.artifact.trim());
    }
  };

  const handleManualFileUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    applyManifestJsonToManual(text);
    event.target.value = "";
  };

  const archiveUrl = isWorkbenchArchiveUrl(urlInput.trim());
  const handleUrlSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (archiveUrl && onInstallWorkbench) {
      onInstallWorkbench({ url: urlInput.trim() });
      return;
    }
    void runInspection(urlInput);
  };

  const handleManualAdd = async () => {
    setManualError(null);
    const pluginId = manualPluginId.trim();
    const displayName = manualDisplayName.trim();
    if (!pluginId) {
      setManualError("请填写插件标识（plugin_id），例如 corp.infer.custom-detector。");
      return;
    }
    if (!displayName) {
      setManualError("请填写插件显示名称。");
      return;
    }
    let capabilities: string[] = [];
    if (manualRawManifest.trim()) {
      const parsed = parseStrictJsonObject(manualRawManifest, "manifest.json");
      if (!parsed.ok) {
        setManualError(parsed.error);
        return;
      }
      if (Array.isArray(parsed.value.capabilities)) {
        capabilities = parsed.value.capabilities.map(String);
      }
    }

    const request: CustomPluginCatalogUpsertRequest = {
      source_type: "manual",
      catalog_id: pluginId,
      extension_point: manualCategory,
      display_name: displayName,
      version: manualVersion.trim() || "1.0.0",
      publisher: manualPublisher.trim() || "团队自建",
      license: manualLicense.trim() || "Proprietary",
      summary:
        manualSummary.trim() ||
        `手动录入的 ${displayName} 插件目录条目，可在详情页完成部署与启停。`,
      homepage: manualHomepage.trim() || null,
      artifact: manualArtifact.trim() || null,
      capabilities: capabilities.length > 0 ? capabilities : [manualCategory],
      raw_manifest_json: manualRawManifest.trim() || null,
    };
    setSubmittingCatalog(true);
    try {
      await onAddCatalogPlugin(request);
    } catch (err) {
      setManualError(err instanceof Error ? err.message : "添加到平台目录失败，请检查表单后重试");
    } finally {
      setSubmittingCatalog(false);
    }
  };

  const handleUrlCatalogAdd = async () => {
    if (!outcome?.ok || !outcome.manifest || outcome.manifest.extension_point === "theme") {
      return;
    }
    setRequestError(null);
    setSubmittingCatalog(true);
    try {
      await onAddCatalogPlugin({
        source_type: "url",
        source_url: outcome.source_url,
        catalog_id: outcome.manifest.plugin_id,
        extension_point: outcome.manifest.extension_point,
      });
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : "添加到平台目录失败，请稍后重试");
    } finally {
      setSubmittingCatalog(false);
    }
  };

  const hasUrlError = Boolean(requestError) || (outcome !== null && !outcome.ok);
  const themePref = outcome ? toCustomThemePreference(outcome) : null;
  const urlCatalogManifest = outcome ? toCatalogManifestFromUrl(outcome) : null;
  const workbench =
    outcome?.ok && outcome.manifest?.extension_point === "workbench" ? outcome : null;

  const footer = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">
        {mode === "url" && (workbench || archiveUrl)
          ? onInstallWorkbench
            ? "核验签名与权限后再确认安装。仅添加到目录不会安装或启用插件。"
            : "当前账号只能预览工作台插件，请联系插件管理员安装。"
          : !isSuperAdmin && mode === "url" && urlCatalogManifest
            ? "后端扩展目录仅限超级管理员发布，当前为只读预览。"
            : "仅将插件添加到市场目录，不直接启动服务或容器；真实部署与开关请在插件详情页操作。"}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onClose}
          disabled={submittingCatalog}
        >
          取消
        </Button>
        {mode === "url" && themePref && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={submittingCatalog}
            onClick={() => onInstallPersonalTheme(themePref)}
          >
            <Icon name="plus" size={13} />
            添加到目录并查看详情
          </Button>
        )}
        {mode === "url" && (urlCatalogManifest || workbench) && isSuperAdmin && (
          <Button
            type="button"
            size="sm"
            variant={workbench ? "default" : "primary"}
            disabled={submittingCatalog}
            onClick={() => void handleUrlCatalogAdd()}
          >
            {submittingCatalog ? <Spinner className="size-3.5" /> : <Icon name="plus" size={13} />}
            {submittingCatalog ? "发布中…" : "添加到插件目录"}
          </Button>
        )}
        {mode === "url" && workbench && onInstallWorkbench && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={submittingCatalog}
            onClick={() =>
              onInstallWorkbench({
                url: workbench.source_url,
                manifestSha256: workbench.manifest_sha256,
              })
            }
          >
            核验工作台插件包
          </Button>
        )}
        {mode === "manual" && isSuperAdmin && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={submittingCatalog}
            onClick={() => void handleManualAdd()}
          >
            {submittingCatalog ? <Spinner className="size-3.5" /> : <Icon name="plus" size={13} />}
            {submittingCatalog ? "发布中…" : "添加到插件目录"}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <Modal open={open} onClose={onClose} title="添加插件到目录" width={660} footer={footer}>
      <div className="flex flex-col gap-4">
        {isSuperAdmin && (
          <div className="flex items-center justify-between gap-2">
            <SegmentedControl
              aria-label="选择添加插件目录的方式"
              value={mode}
              onValueChange={(next) => {
                setMode((next ?? "url") as AddCatalogMode);
                setManualError(null);
              }}
            >
              <SegmentedControlItem value="url">从仓库 / 清单 URL 导入</SegmentedControlItem>
              <SegmentedControlItem value="manual">手动录入目录清单</SegmentedControlItem>
            </SegmentedControl>
          </div>
        )}

        {mode === "url" ? (
          <>
            <form noValidate onSubmit={handleUrlSubmit} className="flex flex-col gap-2">
              <label htmlFor="plugin-url-input" className="text-xs font-medium text-foreground">
                Git 仓库地址、子路径、manifest.json 或纯前端插件包链接
              </label>
              <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                <Input
                  ref={inputRef}
                  id="plugin-url-input"
                  type="url"
                  value={urlInput}
                  disabled={submittingCatalog}
                  onChange={(event) => {
                    inspection.current++;
                    setInspecting(false);
                    setOutcome(null);
                    setRequestError(null);
                    setUrlInput(event.target.value);
                  }}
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
                  disabled={inspecting || submittingCatalog || (archiveUrl && !onInstallWorkbench)}
                  className="shrink-0"
                >
                  {inspecting ? <Spinner className="size-3.5" /> : <Icon name="scan" size={13} />}
                  {inspecting ? "检测中…" : archiveUrl ? "核验工作台插件包" : "检测仓库清单"}
                </Button>
              </div>
              <p id="plugin-url-hint" className="m-0 text-xs text-muted-foreground">
                只读检测，不执行远端脚本或启动容器。纯前端插件也可使用 .zip、.tar.gz 或 .tgz 直链。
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
                    <span>{outcome.message}</span>
                    {outcome.recovery_hint && (
                      <span className="text-muted-foreground">{outcome.recovery_hint}</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {outcome && outcome.ok && outcome.manifest && (
              <div className="flex flex-col gap-3 border-t border-border pt-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <PluginBrandMark
                      category={
                        outcome.manifest.extension_point === "theme"
                          ? "ui_theme"
                          : outcome.manifest.extension_point === "workbench"
                            ? "workbench_preset"
                            : outcome.manifest.extension_point
                      }
                      iconSrc={outcome.icon_url}
                      size="md"
                    />
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {outcome.manifest.display_name}
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">
                          v{outcome.manifest.version}
                        </span>
                        <Badge variant={outcome.needs_approval ? "warning" : "success"} dot>
                          {workbench
                            ? "纯前端工作台插件"
                            : outcome.needs_approval
                              ? "添加后在详情页部署"
                              : "纯数据免审批"}
                        </Badge>
                      </div>
                      <span className="font-mono text-xs text-muted-foreground">
                        {outcome.manifest.plugin_id} · {outcome.manifest.protocol_version}
                      </span>
                    </div>
                  </div>
                  {outcome.content_hash && (
                    <div className="flex items-center gap-1 text-xs text-muted-foreground">
                      <span className="font-mono">{outcome.content_hash.slice(0, 12)}…</span>
                      <CopyValueButton value={outcome.content_hash} label="内容摘要" />
                    </div>
                  )}
                </div>

                {outcome.manifest.description && (
                  <p className="m-0 text-xs text-body">{outcome.manifest.description}</p>
                )}

                {(outcome.files?.length ?? 0) > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {(outcome.files ?? []).map((file) => (
                      <Badge
                        key={file.path}
                        variant={
                          file.status === "valid"
                            ? "success"
                            : file.status === "missing"
                              ? "danger"
                              : "warning"
                        }
                      >
                        {file.path}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">插件扩展类型</span>
                <Select
                  label="插件扩展类型"
                  className="w-full"
                  value={manualCategory}
                  onValueChange={(next) => setManualCategory(next)}
                  items={MANUAL_CATEGORY_ITEMS}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="manual-plugin-id" className="text-xs font-medium text-foreground">
                  插件标识（plugin_id）
                </label>
                <Input
                  id="manual-plugin-id"
                  value={manualPluginId}
                  onChange={(e) => setManualPluginId(e.target.value)}
                  placeholder="例如：corp.infer.defect-detector"
                  className="font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1 sm:col-span-2">
                <label
                  htmlFor="manual-display-name"
                  className="text-xs font-medium text-foreground"
                >
                  插件显示名称
                </label>
                <Input
                  id="manual-display-name"
                  value={manualDisplayName}
                  onChange={(e) => setManualDisplayName(e.target.value)}
                  placeholder="例如：自建缺陷检测推理插件"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="manual-version" className="text-xs font-medium text-foreground">
                  版本号
                </label>
                <Input
                  id="manual-version"
                  value={manualVersion}
                  onChange={(e) => setManualVersion(e.target.value)}
                  placeholder="1.0.0"
                  className="font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="manual-publisher" className="text-xs font-medium text-foreground">
                  发布方（可选）
                </label>
                <Input
                  id="manual-publisher"
                  value={manualPublisher}
                  onChange={(e) => setManualPublisher(e.target.value)}
                  placeholder="例如：内部算法团队"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="manual-homepage" className="text-xs font-medium text-foreground">
                  仓库或文档主页（可选）
                </label>
                <Input
                  id="manual-homepage"
                  value={manualHomepage}
                  onChange={(e) => setManualHomepage(e.target.value)}
                  placeholder="https://gitlab.internal.corp/ai/plugin"
                />
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor="manual-summary" className="text-xs font-medium text-foreground">
                简介说明（可选）
              </label>
              <Input
                id="manual-summary"
                value={manualSummary}
                onChange={(e) => setManualSummary(e.target.value)}
                placeholder="简要说明模型能力、适配格式或适用场景"
              />
            </div>

            {(manualCategory === "inference" || manualCategory === "trainer") && (
              <div className="flex flex-col gap-1">
                <label htmlFor="manual-artifact" className="text-xs font-medium text-foreground">
                  默认容器镜像摘要（可选，@sha256）
                </label>
                <Input
                  id="manual-artifact"
                  value={manualArtifact}
                  onChange={(e) => setManualArtifact(e.target.value)}
                  placeholder="ghcr.io/org/plugin@sha256:..."
                  className="font-mono"
                />
              </div>
            )}

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="manual-manifest-json"
                  className="text-xs font-medium text-foreground"
                >
                  粘贴或导入 manifest.json（可选，导入后自动填充以上字段）
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1 text-xs text-foreground underline underline-offset-2">
                  <span>选择 JSON 文件</span>
                  <input
                    type="file"
                    accept="application/json,.json"
                    className="sr-only"
                    onChange={(e) => void handleManualFileUpload(e)}
                  />
                </label>
              </div>
              <Textarea
                id="manual-manifest-json"
                rows={4}
                value={manualRawManifest}
                onChange={(e) => applyManifestJsonToManual(e.target.value)}
                placeholder='{"manifest_schema":"yoao-extension-manifest/v1", ...}'
                className="font-mono text-xs"
              />
            </div>

            {manualError && (
              <div
                role="alert"
                className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {manualError}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
