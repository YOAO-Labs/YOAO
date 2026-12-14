import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";

import { authApi } from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";

import { OFFICIAL_PLUGIN_CATALOG } from "./officialPluginCatalog";
import {
  PERSONAL_PLUGIN_PREFS_QUERY_KEY,
  validateThemeContrast,
  type CustomThemeCatalogItem,
  type DeclarativeThemePayload,
  type PersonalPluginPreferencesState,
} from "./pluginMarketTypes";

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

export function applyDeclarativeThemeStyle(payload: DeclarativeThemePayload | null): void {
  if (typeof document === "undefined") return;
  if (!payload || !validateThemeContrast(payload).valid) {
    document.getElementById(ACTIVE_THEME_STYLE_ID)?.remove();
    return;
  }

  let styleEl = document.getElementById(ACTIVE_THEME_STYLE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = ACTIVE_THEME_STYLE_ID;
    document.head.appendChild(styleEl);
  }

  const lightTokens = payload.modes?.light;
  const darkTokens = payload.modes?.dark;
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

function normalizePalette(
  raw: Record<string, string> | undefined,
  appearance: "light" | "dark",
): DeclarativeThemePayload["tokens"] {
  const fallback =
    appearance === "dark"
      ? {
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
        }
      : {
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
  return {
    ...fallback,
    ...(raw ?? {}),
  };
}

export function customPrefToCatalogItem(
  pref: NonNullable<PersonalPluginPreferencesState["custom_url_plugins"]>[number],
): CustomThemeCatalogItem {
  const hasLight = Boolean(pref.tokens.light && Object.keys(pref.tokens.light).length > 0);
  const hasDark = Boolean(pref.tokens.dark && Object.keys(pref.tokens.dark).length > 0);
  const lightPalette = hasLight ? normalizePalette(pref.tokens.light, "light") : undefined;
  const darkPalette = hasDark ? normalizePalette(pref.tokens.dark, "dark") : undefined;
  const primaryPalette =
    (pref.base_appearance === "dark" ? darkPalette : lightPalette) ??
    darkPalette ??
    lightPalette ??
    normalizePalette(undefined, pref.base_appearance);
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
    brandIconSrc: pref.icon_data_url ?? undefined,
    installedFromUrl: pref.source_url,
    customReadmeMarkdown: pref.readme_markdown || undefined,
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
    queryKey: PERSONAL_PLUGIN_PREFS_QUERY_KEY(userId),
    queryFn: async (): Promise<PersonalPluginPreferencesState> => {
      const prefs = await authApi.getPreferences();
      return {
        active_theme_plugin: prefs.ui?.active_theme_plugin ?? null,
        installed_frontend_plugins: prefs.ui?.installed_frontend_plugins ?? [],
        custom_url_plugins: prefs.ui?.custom_url_plugins ?? [],
      };
    },
    enabled: Boolean(userId && token),
    staleTime: 60_000,
  });

  useEffect(() => {
    const prefs = prefsQ.data;
    const activeId = prefs?.active_theme_plugin;
    if (!activeId) {
      applyDeclarativeThemeStyle(null);
      return;
    }

    const customMatch = (prefs?.custom_url_plugins ?? []).find(
      (item) => item.plugin_id === activeId,
    );
    if (customMatch) {
      applyDeclarativeThemeStyle(customPrefToCatalogItem(customMatch).themePayload);
      return () => applyDeclarativeThemeStyle(null);
    }

    const builtIn = OFFICIAL_PLUGIN_CATALOG.find(
      (item): item is Extract<(typeof OFFICIAL_PLUGIN_CATALOG)[number], { category: "ui_theme" }> =>
        item.category === "ui_theme" && item.catalogId === activeId,
    );
    applyDeclarativeThemeStyle(builtIn?.themePayload ?? null);
    return () => applyDeclarativeThemeStyle(null);
  }, [prefsQ.data]);

  return null;
}
