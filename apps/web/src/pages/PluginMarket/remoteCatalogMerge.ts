import type {
  CustomPluginCatalogEntryOut,
  DetectedPluginFileOut,
  RemoteCatalogPluginItemOut,
  RemotePluginCatalogResponse,
} from "@/api/plugins";

import {
  measureHexContrastRatio,
  validateThemeContrast,
  type BackendExtensionPoint,
  type DeclarativeThemePayload,
  type DetectedPluginFile,
  type LocalizedPluginMarkdown,
  type PluginDocLocale,
  type StaticCatalogPluginManifest,
  type ThemeTokenPalette,
} from "./pluginMarketTypes";

const DARK_PALETTE_FALLBACK: ThemeTokenPalette = {
  "--sc-background": "#121720",
  "--sc-card": "#18202c",
  "--sc-popover": "#18202c",
  "--sc-foreground": "#eceff4",
  "--sc-body": "#d8dee9",
  "--sc-secondary": "#222d3d",
  "--sc-muted-foreground": "#9aa8bc",
  "--sc-accent": "#273447",
  "--sc-border": "#2a384c",
  "--sc-border-strong": "#3d506b",
  "--sc-input": "#74869e",
  "--sc-ring": "#88c0d0",
};

const LIGHT_PALETTE_FALLBACK: ThemeTokenPalette = {
  "--sc-background": "#ffffff",
  "--sc-card": "#f6f8fa",
  "--sc-popover": "#ffffff",
  "--sc-foreground": "#1f2328",
  "--sc-body": "#24292f",
  "--sc-secondary": "#eaeef2",
  "--sc-muted-foreground": "#59636e",
  "--sc-accent": "#ddf4ff",
  "--sc-border": "#d0d7de",
  "--sc-border-strong": "#afb8c1",
  "--sc-input": "#6e7781",
  "--sc-ring": "#0969da",
};

export function normalizeThemePalette(
  raw: Record<string, string> | undefined,
  appearance: "light" | "dark",
): ThemeTokenPalette {
  const fallback = appearance === "dark" ? DARK_PALETTE_FALLBACK : LIGHT_PALETTE_FALLBACK;
  if (!raw) return fallback;
  const overrides: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" && value.trim().length > 0) {
      overrides[key] = value.trim();
    }
  }
  return {
    ...fallback,
    ...overrides,
  };
}

export function inferFallbackDocLocale(
  files: readonly { path: string; status: string }[] | undefined,
  baseName: "README" | "INSTALL",
): PluginDocLocale | undefined {
  if (!files || files.length === 0) return undefined;
  const hasZh = files.some(
    (file) => file.status === "valid" && file.path === `${baseName}.zh-CN.md`,
  );
  const hasEn = files.some((file) => file.status === "valid" && file.path === `${baseName}.md`);
  if (hasZh && !hasEn) return "zh-CN";
  if (hasEn && !hasZh) return "en";
  return undefined;
}

export function buildLocalizedMarkdown(input: {
  zhCn?: string | null;
  en?: string | null;
  fallback?: string | null;
  fallbackLocale?: PluginDocLocale;
}): LocalizedPluginMarkdown | undefined {
  const zh = input.zhCn?.trim() || "";
  const en = input.en?.trim() || "";
  if (zh || en) {
    return {
      ...(zh ? { zhCn: zh } : {}),
      ...(en ? { en } : {}),
    };
  }
  const fallback = input.fallback?.trim() || "";
  if (!fallback) return undefined;
  if (input.fallbackLocale === "zh-CN") return { zhCn: fallback };
  if (input.fallbackLocale === "en") return { en: fallback };
  const withoutSwitcher = fallback.replace(/\[简体中文\]\([^)]+\)/g, "");
  return /[\u4e00-\u9fff]/.test(withoutSwitcher) ? { zhCn: fallback } : { en: fallback };
}

export function toDetectedPluginFiles(
  files: readonly DetectedPluginFileOut[] | undefined,
): DetectedPluginFile[] {
  if (!files || files.length === 0) return [];
  return files.map((file) => ({
    path: file.path,
    roleLabel: file.role_label,
    required: file.required,
    status: file.status,
    sizeBytes: file.size_bytes ?? 0,
    detail: file.detail,
  }));
}

function buildContrastSummary(
  lightPalette: ThemeTokenPalette | undefined,
  darkPalette: ThemeTokenPalette | undefined,
  primary: DeclarativeThemePayload,
): string {
  if (lightPalette && darkPalette) {
    const lightRatio = measureHexContrastRatio(
      lightPalette["--sc-foreground"],
      lightPalette["--sc-card"],
    );
    const darkRatio = measureHexContrastRatio(
      darkPalette["--sc-foreground"],
      darkPalette["--sc-card"],
    );
    if (lightRatio !== null && darkRatio !== null) {
      return `亮色正文 ${lightRatio.toFixed(1)}:1 · 暗色正文 ${darkRatio.toFixed(1)}:1 · 双模自动跟随明暗开关`;
    }
  }
  const report = validateThemeContrast(primary);
  return `正文 ${report.bodyRatio.toFixed(1)}:1 · 辅助字 ${report.mutedRatio.toFixed(1)}:1 · 输入框边线 ${report.inputBorderRatio.toFixed(1)}:1`;
}

function buildRemoteThemePayload(
  remote: RemoteCatalogPluginItemOut,
  staticBaseline?: StaticCatalogPluginManifest,
): DeclarativeThemePayload {
  const baselineTheme =
    staticBaseline?.category === "ui_theme" ? staticBaseline.themePayload : undefined;
  const rawLight = remote.theme_tokens?.light;
  const rawDark = remote.theme_tokens?.dark;
  const hasLight = Boolean(rawLight && Object.keys(rawLight).length > 0);
  const hasDark = Boolean(rawDark && Object.keys(rawDark).length > 0);

  if (!hasLight && !hasDark) {
    if (baselineTheme) return baselineTheme;
    const fallbackPalette = normalizeThemePalette(undefined, "light");
    const fallbackPayload: DeclarativeThemePayload = {
      baseAppearance: "light",
      tokens: fallbackPalette,
      modes: { light: fallbackPalette },
      contrastSummary: "已通过服务端 yoao-theme/v1 白名单与 WCAG 2.2 AA 校验",
    };
    return fallbackPayload;
  }

  const lightPalette = hasLight
    ? normalizeThemePalette(rawLight, "light")
    : baselineTheme?.modes?.light;
  const darkPalette = hasDark ? normalizeThemePalette(rawDark, "dark") : baselineTheme?.modes?.dark;
  const baseAppearance: "light" | "dark" =
    baselineTheme?.baseAppearance ?? (hasDark && !hasLight ? "dark" : "light");
  const primaryPalette =
    (baseAppearance === "dark" ? darkPalette : lightPalette) ??
    darkPalette ??
    lightPalette ??
    normalizeThemePalette(undefined, baseAppearance);

  const candidate: DeclarativeThemePayload = {
    baseAppearance,
    tokens: primaryPalette,
    ...(lightPalette || darkPalette
      ? {
          modes: {
            ...(lightPalette ? { light: lightPalette } : {}),
            ...(darkPalette ? { dark: darkPalette } : {}),
          },
        }
      : {}),
    contrastSummary: "",
  };
  candidate.contrastSummary = buildContrastSummary(lightPalette, darkPalette, candidate);

  if (!validateThemeContrast(candidate).valid && baselineTheme) {
    return baselineTheme;
  }
  return candidate;
}

const DEFAULT_BACKEND_BINDING_META: Record<
  BackendExtensionPoint,
  {
    allowlistSettingHint?: string;
    projectActionLabel?: string;
    projectActionHref?: string;
  }
> = {
  inference: {
    allowlistSettingHint: "INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST",
    projectActionLabel: "前往服务池与项目绑定",
    projectActionHref: "/model-market?tab=registry",
  },
  trainer: {
    projectActionLabel: "前往训练队列",
    projectActionHref: "/training?tab=start",
  },
  format_adapter: {
    allowlistSettingHint: "FORMAT_ADAPTER_HOST_ALLOWLIST",
    projectActionLabel: "前往数据集中心",
    projectActionHref: "/datasets",
  },
  notification_channel: {
    allowlistSettingHint: "NOTIFICATION_CHANNEL_HOST_ALLOWLIST",
  },
};

export function remoteItemToCatalogManifest(
  remote: RemoteCatalogPluginItemOut,
  staticBaseline?: StaticCatalogPluginManifest,
  syncedAt?: string | null,
): StaticCatalogPluginManifest {
  const displayName =
    remote.display_name.trim() || staticBaseline?.displayName || remote.catalog_id;
  const summary = remote.summary.trim() || staticBaseline?.summary || "";
  const capabilities =
    remote.capabilities.length > 0 ? remote.capabilities : (staticBaseline?.capabilities ?? []);
  const homepage = remote.homepage.trim() || staticBaseline?.homepage;
  const brandIconSrc = remote.icon_data_url ?? staticBaseline?.brandIconSrc;
  const remoteFiles = remote.files.length > 0 ? toDetectedPluginFiles(remote.files) : undefined;
  const customReadmeLocales = buildLocalizedMarkdown({
    zhCn: remote.readme_markdown_zh_cn,
    en: remote.readme_markdown_en,
    fallback: remote.readme_markdown,
    fallbackLocale: inferFallbackDocLocale(remote.files, "README"),
  });
  const customInstallLocales = buildLocalizedMarkdown({
    zhCn: remote.install_markdown_zh_cn,
    en: remote.install_markdown_en,
    fallback: remote.install_markdown,
    fallbackLocale: inferFallbackDocLocale(remote.files, "INSTALL"),
  });
  const sharedProvenance = {
    displayName,
    version: remote.version,
    publisher: remote.publisher || staticBaseline?.publisher || "YOAO Official",
    license: remote.license || staticBaseline?.license || "MIT",
    sourceTier: remote.source_tier,
    summary,
    capabilities,
    homepage,
    brandIconSrc,
    customReadmeMarkdown: remote.readme_markdown || undefined,
    customReadmeLocales,
    customInstallLocales,
    customContentHash: remote.content_hash,
    customRawManifestJson: remote.raw_manifest_json ?? undefined,
    remoteSourceUrl: remote.source_url,
    remoteCommitSha: remote.commit_sha,
    remoteSyncedAt: syncedAt ?? undefined,
    remoteFiles,
  };

  if (remote.category === "ui_theme") {
    return {
      catalogId: remote.catalog_id,
      category: "ui_theme",
      scopeTier: "personal",
      ...sharedProvenance,
      themePayload: buildRemoteThemePayload(remote, staticBaseline),
    };
  }

  const staticBackend =
    staticBaseline &&
    staticBaseline.category !== "ui_theme" &&
    staticBaseline.category !== "workbench_preset"
      ? staticBaseline
      : undefined;
  const categoryDefaults = DEFAULT_BACKEND_BINDING_META[remote.category];
  const matchPluginIds = Array.from(
    new Set(
      [
        ...remote.match_plugin_ids,
        ...(staticBackend?.backendBinding.matchPluginIds ?? []),
        remote.catalog_id,
      ].filter((id) => id.trim().length > 0),
    ),
  );

  return {
    catalogId: remote.catalog_id,
    category: remote.category,
    scopeTier: remote.scope_tier,
    ...sharedProvenance,
    defaultArtifact: remote.artifact ?? staticBackend?.defaultArtifact,
    backendBinding: {
      extensionPoint: remote.category,
      matchPluginIds,
      supportsWebDirectRegistration:
        staticBackend?.backendBinding.supportsWebDirectRegistration ??
        remote.category !== "trainer",
      cliInstallCommand:
        staticBackend?.backendBinding.cliInstallCommand ??
        (remote.artifact ? `yoao plugins install ${remote.artifact}` : undefined),
      allowlistSettingHint:
        staticBackend?.backendBinding.allowlistSettingHint ?? categoryDefaults.allowlistSettingHint,
      projectActionLabel:
        staticBackend?.backendBinding.projectActionLabel ?? categoryDefaults.projectActionLabel,
      projectActionHref:
        staticBackend?.backendBinding.projectActionHref ?? categoryDefaults.projectActionHref,
    },
  };
}

export function mergeRemoteAndStaticCatalog(
  remoteCatalog: RemotePluginCatalogResponse | null | undefined,
  staticItems: readonly StaticCatalogPluginManifest[],
): StaticCatalogPluginManifest[] {
  if (!remoteCatalog || remoteCatalog.items.length === 0) {
    return [...staticItems];
  }

  const remoteById = new Map<string, RemoteCatalogPluginItemOut>();
  for (const item of remoteCatalog.items) {
    remoteById.set(item.catalog_id, item);
  }

  const consumedRemoteIds = new Set<string>();
  const channelIconsByLocalUrl = new Map<string, string>();
  const merged: StaticCatalogPluginManifest[] = [];

  for (const staticItem of staticItems) {
    let matched = remoteById.get(staticItem.catalogId);
    if (
      !matched &&
      staticItem.category !== "ui_theme" &&
      staticItem.category !== "workbench_preset"
    ) {
      matched = remoteCatalog.items.find(
        (candidate) =>
          !consumedRemoteIds.has(candidate.catalog_id) &&
          candidate.category === staticItem.category &&
          (staticItem.backendBinding.matchPluginIds.includes(candidate.catalog_id) ||
            candidate.match_plugin_ids.includes(staticItem.catalogId)),
      );
    }

    if (matched) {
      consumedRemoteIds.add(matched.catalog_id);
      if (
        staticItem.category === "notification_channel" &&
        staticItem.brandIconSrc &&
        matched.icon_data_url
      ) {
        channelIconsByLocalUrl.set(staticItem.brandIconSrc, matched.icon_data_url);
      }
      merged.push(remoteItemToCatalogManifest(matched, staticItem, remoteCatalog.synced_at));
    } else {
      merged.push(staticItem);
    }
  }

  for (const [index, item] of merged.entries()) {
    if (
      item.category !== "notification_channel" ||
      !item.backendBinding.builtinPersonalChannel ||
      !item.brandIconSrc
    ) {
      continue;
    }
    const brandIconSrc = channelIconsByLocalUrl.get(item.brandIconSrc);
    if (brandIconSrc) merged[index] = { ...item, brandIconSrc };
  }

  for (const remoteItem of remoteCatalog.items) {
    if (!consumedRemoteIds.has(remoteItem.catalog_id)) {
      merged.push(remoteItemToCatalogManifest(remoteItem, undefined, remoteCatalog.synced_at));
    }
  }

  return merged;
}

export function customCatalogEntryToManifest(
  entry: CustomPluginCatalogEntryOut,
): StaticCatalogPluginManifest {
  const categoryDefaults = DEFAULT_BACKEND_BINDING_META[entry.extension_point];
  const remoteFiles = entry.files.length > 0 ? toDetectedPluginFiles(entry.files) : undefined;
  const customReadmeLocales = buildLocalizedMarkdown({
    zhCn: entry.readme_markdown_zh_cn,
    en: entry.readme_markdown_en,
    fallback: entry.readme_markdown,
    fallbackLocale: inferFallbackDocLocale(entry.files, "README"),
  });
  const customInstallLocales = buildLocalizedMarkdown({
    zhCn: entry.install_markdown_zh_cn,
    en: entry.install_markdown_en,
    fallback: entry.install_markdown,
    fallbackLocale: inferFallbackDocLocale(entry.files, "INSTALL"),
  });
  const matchPluginIds = Array.from(
    new Set(
      [
        ...(entry.runtime_format_id ? [entry.runtime_format_id] : []),
        ...entry.match_plugin_ids,
        ...(entry.manifest_plugin_id ? [entry.manifest_plugin_id] : []),
        entry.catalog_id,
      ].filter((id) => id.trim().length > 0),
    ),
  );
  const projectedMediaTypes =
    entry.projected_manifest &&
    typeof entry.projected_manifest.extension === "object" &&
    entry.projected_manifest.extension !== null &&
    Array.isArray((entry.projected_manifest.extension as Record<string, unknown>).media_types)
      ? ((entry.projected_manifest.extension as Record<string, unknown>).media_types as unknown[])
          .map(String)
          .filter(Boolean)
      : undefined;

  return {
    catalogId: entry.catalog_id,
    category: entry.extension_point,
    scopeTier: entry.extension_point === "notification_channel" ? "personal" : "project",
    displayName: entry.display_name,
    version: entry.version,
    publisher: entry.publisher,
    license: entry.license,
    sourceTier: "third_party",
    summary: entry.summary,
    capabilities: entry.capabilities,
    homepage: entry.homepage ?? undefined,
    brandIconSrc: entry.icon_data_url ?? undefined,
    installedFromUrl: entry.source_url ?? undefined,
    customReadmeMarkdown: entry.readme_markdown ?? undefined,
    customReadmeLocales,
    customInstallLocales,
    customContentHash: entry.content_hash,
    customRawManifestJson: entry.projected_manifest
      ? JSON.stringify(entry.projected_manifest, null, 2)
      : undefined,
    isPlatformCustomCatalog: true,
    customCatalogRevision: entry.revision,
    customCatalogSourceType: entry.source_type,
    customManifestPluginId: entry.manifest_plugin_id ?? undefined,
    customRuntimeFormatId: entry.runtime_format_id ?? undefined,
    hasValidManifest: entry.has_valid_manifest,
    installEligible: entry.install_eligible,
    remoteSourceUrl: entry.normalized_source ?? entry.source_url ?? undefined,
    remoteFiles,
    defaultArtifact: entry.artifact ?? undefined,
    backendBinding: {
      extensionPoint: entry.extension_point,
      matchPluginIds,
      supportsWebDirectRegistration: entry.extension_point !== "trainer",
      mediaTypes: projectedMediaTypes,
      cliInstallCommand: entry.artifact ? `yoao plugins install ${entry.artifact}` : undefined,
      allowlistSettingHint: categoryDefaults.allowlistSettingHint,
      projectActionLabel: categoryDefaults.projectActionLabel,
      projectActionHref: categoryDefaults.projectActionHref,
    },
  };
}
