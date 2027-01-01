import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { validateThemeTokens } from "@yoao/plugin-sdk/contracts";

import { authApi } from "@/api/auth";
import { pluginsApi } from "@/api/plugins";
import { userPreferencesQueryKey } from "@/pages/Workbench/state/useUserPreferences";
import { useAuthStore } from "@/stores/authStore";

import { OFFICIAL_PLUGIN_CATALOG } from "./officialPluginCatalog";
import {
  PLUGIN_REMOTE_CATALOG_QUERY_KEY,
  selectPersonalPluginPreferences,
  validateThemeContrast,
  type CustomThemeCatalogItem,
  type DeclarativeThemePayload,
  type PersonalPluginPreferencesState,
} from "./pluginMarketTypes";
import {
  buildLocalizedMarkdown,
  mergeRemoteAndStaticCatalog,
  normalizeThemePalette,
} from "./remoteCatalogMerge";

export const ACTIVE_THEME_STYLE_ID = "yoao-active-theme-plugin";

const DARK_SEMANTIC_STATUS_LINES = [
  "  color-scheme: dark;",
  "  --sc-secondary-foreground: var(--sc-body);",
  "  --sc-positive: #4ade80;",
  "  --sc-status-positive-soft: color-mix(in srgb, var(--sc-positive) 14%, var(--sc-card));",
  "  --sc-status-info: var(--color-violet-300);",
  "  --sc-status-info-soft: color-mix(in oklab, var(--color-violet-500) 14%, transparent);",
  "  --sc-status-info-alt: var(--color-sky-300);",
  "  --sc-status-info-alt-soft: color-mix(in oklab, var(--color-sky-500) 14%, transparent);",
  "  --sc-status-caution: var(--color-amber-300);",
  "  --sc-status-caution-soft: color-mix(in oklab, var(--color-amber-500) 14%, transparent);",
  "  --sc-status-danger: var(--color-rose-300);",
  "  --sc-status-danger-soft: color-mix(in oklab, var(--color-rose-500) 14%, transparent);",
];

function buildTokenBlock(
  selector: string,
  appearance: "light" | "dark",
  tokens: Record<string, string | undefined>,
): string {
  const baseLines =
    appearance === "dark"
      ? [
          ...DARK_SEMANTIC_STATUS_LINES,
          ...(tokens["--sc-primary"]
            ? []
            : [
                "  --sc-primary: var(--sc-foreground);",
                "  --sc-primary-foreground: var(--sc-background);",
                "  --sc-primary-hover: var(--sc-body);",
              ]),
        ]
      : ["  color-scheme: light;"];
  const tokenLines = Object.entries(tokens)
    .filter(([, val]) => typeof val === "string" && val.length > 0)
    .map(([token, val]) => `  ${token}: ${val};`);
  return `${selector} {\n${[...baseLines, ...tokenLines].join("\n")}\n}`;
}

function filterValidTokens(tokens: Record<string, string | undefined>): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, val] of Object.entries(tokens)) {
    if (typeof val === "string" && val.length > 0) {
      cleaned[key] = val;
    }
  }
  return cleaned;
}

export function applyDeclarativeThemeStyle(payload: DeclarativeThemePayload | null): void {
  if (typeof document === "undefined") return;
  if (!payload || !validateThemeContrast(payload).valid) {
    document.getElementById(ACTIVE_THEME_STYLE_ID)?.remove();
    return;
  }

  const lightTokens = payload.modes?.light;
  const darkTokens = payload.modes?.dark;
  const themeDoc: Record<string, Record<string, string>> = lightTokens && darkTokens
    ? {
        light: filterValidTokens(lightTokens),
        dark: filterValidTokens(darkTokens),
      }
    : {
        [payload.baseAppearance]: filterValidTokens(payload.tokens),
      };
  try {
    validateThemeTokens(themeDoc);
  } catch {
    document.getElementById(ACTIVE_THEME_STYLE_ID)?.remove();
    return;
  }

  let styleEl = document.getElementById(ACTIVE_THEME_STYLE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = ACTIVE_THEME_STYLE_ID;
    document.head.appendChild(styleEl);
  }

  if (lightTokens && darkTokens) {
    styleEl.textContent = [
      buildTokenBlock(':root, [data-theme="light"]', "light", lightTokens),
      buildTokenBlock(':root[data-theme="dark"], [data-theme="dark"]', "dark", darkTokens),
    ].join("\n\n");
    return;
  }

  styleEl.textContent = buildTokenBlock(
    ":root, [data-theme]",
    payload.baseAppearance,
    payload.tokens,
  );
}

export function customPrefToCatalogItem(
  pref: NonNullable<PersonalPluginPreferencesState["custom_url_plugins"]>[number],
): CustomThemeCatalogItem {
  const hasLight = Boolean(pref.tokens.light && Object.keys(pref.tokens.light).length > 0);
  const hasDark = Boolean(pref.tokens.dark && Object.keys(pref.tokens.dark).length > 0);
  const lightPalette = hasLight ? normalizeThemePalette(pref.tokens.light, "light") : undefined;
  const darkPalette = hasDark ? normalizeThemePalette(pref.tokens.dark, "dark") : undefined;
  const primaryPalette =
    (pref.base_appearance === "dark" ? darkPalette : lightPalette) ??
    darkPalette ??
    lightPalette ??
    normalizeThemePalette(undefined, pref.base_appearance);
  return {
    catalogId: pref.plugin_id,
    category: "ui_theme",
    scopeTier: "personal",
    displayName: pref.display_name,
    version: pref.version,
    publisher: pref.publisher,
    license: pref.license,
    sourceTier: "third_party",
    summary: pref.description || `从 ${pref.source_url} 检出的声明式主题扩展（yoao-theme/v1）。`,
    capabilities: [
      hasLight && hasDark
        ? "明暗双色自适应"
        : pref.base_appearance === "dark"
          ? "暗色色板"
          : "亮色色板",
      "URL 声明式主题",
      "个人隔离生效",
    ],
    homepage: pref.homepage ?? undefined,
    brandIconSrc: pref.icon_url ?? undefined,
    installedFromUrl: pref.source_url,
    customReadmeMarkdown: pref.readme_markdown || undefined,
    customReadmeLocales: buildLocalizedMarkdown({
      zhCn: pref.readme_markdown_zh_cn,
      en: pref.readme_markdown_en,
      fallback: pref.readme_markdown,
    }),
    customInstallLocales: buildLocalizedMarkdown({
      zhCn: pref.install_markdown_zh_cn,
      en: pref.install_markdown_en,
      fallback: pref.install_markdown,
    }),
    customContentHash: pref.content_hash,
    themePayload: {
      baseAppearance: pref.base_appearance,
      tokens: primaryPalette,
      ...(lightPalette || darkPalette
        ? {
            modes: {
              ...(lightPalette ? { light: lightPalette } : {}),
              ...(darkPalette ? { dark: darkPalette } : {}),
            },
          }
        : {}),
      contrastSummary: "已通过服务端 yoao-theme/v1 白名单与 WCAG 2.2 AA 校验",
    },
  };
}

export function ActiveThemePluginHost(): null {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const token = useAuthStore((s) => s.token);

  const prefsQ = useQuery({
    queryKey: userPreferencesQueryKey(userId),
    queryFn: () => authApi.getPreferences(),
    select: selectPersonalPluginPreferences,
    enabled: Boolean(userId && token),
    staleTime: 5 * 60_000,
  });

  const activeId = prefsQ.data?.active_theme_plugin ?? null;

  const remoteCatalogQ = useQuery({
    queryKey: PLUGIN_REMOTE_CATALOG_QUERY_KEY,
    queryFn: () => pluginsApi.getRemoteCatalog(),
    enabled: Boolean(userId && token && activeId),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const mergedOfficialCatalog = useMemo(
    () => mergeRemoteAndStaticCatalog(remoteCatalogQ.data, OFFICIAL_PLUGIN_CATALOG),
    [remoteCatalogQ.data],
  );

  useEffect(() => {
    const prefs = prefsQ.data;
    if (!activeId) {
      applyDeclarativeThemeStyle(null);
      return;
    }

    const customMatch = (prefs?.custom_url_plugins ?? []).find(
      (item) => item.plugin_id === activeId,
    );
    if (customMatch) {
      applyDeclarativeThemeStyle(customPrefToCatalogItem(customMatch).themePayload);
      return;
    }

    const matchedOfficial = mergedOfficialCatalog.find(
      (item): item is CustomThemeCatalogItem =>
        item.category === "ui_theme" && item.catalogId === activeId,
    );
    applyDeclarativeThemeStyle(matchedOfficial?.themePayload ?? null);
  }, [activeId, prefsQ.data, mergedOfficialCatalog]);

  useEffect(() => () => applyDeclarativeThemeStyle(null), []);

  return null;
}
