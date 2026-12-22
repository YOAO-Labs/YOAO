import type { BackendPluginExtensionPoint, CustomPluginCatalogUpsertRequest } from "@/api/plugins";

export const LEGACY_CUSTOM_CATALOG_STORAGE_KEY = "yoao:plugin-market:custom-catalog:v1";

export type LegacyCatalogClassification =
  | "url"
  | "manual_with_manifest"
  | "manual_homepage_only"
  | "manual_no_manifest"
  | "invalid";

export interface LegacyCustomCatalogCandidate {
  key: string;
  rawSerialized: string;
  catalogId: string;
  displayName: string;
  extensionPoint: BackendPluginExtensionPoint | null;
  classification: LegacyCatalogClassification;
  classificationLabel: string;
  sourcePreview: string;
  warning: string | null;
  selectable: boolean;
  payload: CustomPluginCatalogUpsertRequest | null;
}

const VALID_EXTENSION_POINTS = new Set<BackendPluginExtensionPoint>([
  "inference",
  "trainer",
  "format_adapter",
  "notification_channel",
]);

function isSupportedRemoteSourceUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^github:[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_./-]+)?$/.test(trimmed)) {
    return true;
  }
  return /^https?:\/\/[^/\s]+/i.test(trimmed);
}

function normalizeManualHomepage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("manual://")) return null;
  return trimmed;
}

function stableCandidateKey(
  catalogId: string,
  rawSerialized: string,
  fallbackIndex: number,
): string {
  let hash = 2166136261;
  for (let i = 0; i < rawSerialized.length; i += 1) {
    hash ^= rawSerialized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = (hash >>> 0).toString(16).padStart(8, "0");
  return `legacy-${catalogId || fallbackIndex}-${suffix}`;
}

function classifyLegacyEntry(rawItem: unknown, index: number): LegacyCustomCatalogCandidate {
  const rawSerialized = JSON.stringify(rawItem);
  if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
    return {
      key: stableCandidateKey("invalid", rawSerialized, index),
      rawSerialized,
      catalogId: `invalid-${index + 1}`,
      displayName: `无法解析的记录 #${index + 1}`,
      extensionPoint: null,
      classification: "invalid",
      classificationLabel: "无法解析",
      sourcePreview: "非对象数据",
      warning: "本地记录结构损坏，无法自动迁移，将保留在浏览器本地供核查。",
      selectable: false,
      payload: null,
    };
  }

  const obj = rawItem as Record<string, unknown>;
  const catalogId = typeof obj.catalogId === "string" ? obj.catalogId.trim() : "";
  const displayName =
    typeof obj.displayName === "string" && obj.displayName.trim()
      ? obj.displayName.trim()
      : catalogId || `未命名记录 #${index + 1}`;
  const rawCategory = typeof obj.category === "string" ? obj.category.trim() : "";
  const extPoint = VALID_EXTENSION_POINTS.has(rawCategory as BackendPluginExtensionPoint)
    ? (rawCategory as BackendPluginExtensionPoint)
    : null;

  if (!catalogId || !extPoint) {
    return {
      key: stableCandidateKey(catalogId || "invalid", rawSerialized, index),
      rawSerialized,
      catalogId: catalogId || `invalid-${index + 1}`,
      displayName,
      extensionPoint: extPoint,
      classification: "invalid",
      classificationLabel: "结构不完整",
      sourcePreview: rawCategory || "未知分类",
      warning:
        rawCategory === "ui_theme"
          ? "主题插件属于个人账号偏好，不迁入平台共享目录。"
          : "缺少有效的 catalogId 或后端扩展点类型，无法迁移。",
      selectable: false,
      payload: null,
    };
  }

  const installedFromUrl =
    typeof obj.installedFromUrl === "string" ? obj.installedFromUrl.trim() : "";
  const homepage = normalizeManualHomepage(obj.homepage);
  const rawManifest =
    typeof obj.customRawManifestJson === "string" && obj.customRawManifestJson.trim()
      ? obj.customRawManifestJson.trim()
      : null;
  const contentHash =
    typeof obj.customContentHash === "string" && obj.customContentHash.trim()
      ? obj.customContentHash.trim()
      : null;
  const version =
    typeof obj.version === "string" && obj.version.trim() ? obj.version.trim() : "1.0.0";
  const publisher =
    typeof obj.publisher === "string" && obj.publisher.trim() ? obj.publisher.trim() : "团队自建";
  const license =
    typeof obj.license === "string" && obj.license.trim() ? obj.license.trim() : "Proprietary";
  const summary = typeof obj.summary === "string" ? obj.summary.trim().slice(0, 280) : "";
  const artifact =
    typeof obj.defaultArtifact === "string" && obj.defaultArtifact.trim()
      ? obj.defaultArtifact.trim()
      : null;
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.map(String).filter(Boolean).slice(0, 16)
    : [extPoint];

  const isExplicitManual = installedFromUrl.startsWith("manual://");
  const isHomepageOnlyManual =
    !isExplicitManual &&
    Boolean(installedFromUrl) &&
    Boolean(homepage) &&
    installedFromUrl === homepage &&
    !contentHash &&
    !rawManifest;

  if (!isExplicitManual && !isHomepageOnlyManual && isSupportedRemoteSourceUrl(installedFromUrl)) {
    const looksLikeUrlImport = Boolean(contentHash || rawManifest);
    if (looksLikeUrlImport) {
      return {
        key: stableCandidateKey(catalogId, rawSerialized, index),
        rawSerialized,
        catalogId,
        displayName,
        extensionPoint: extPoint,
        classification: "url",
        classificationLabel: "URL 仓库来源",
        sourcePreview: installedFromUrl,
        warning: null,
        selectable: true,
        payload: {
          source_type: "url",
          source_url: installedFromUrl,
          catalog_id: catalogId,
          extension_point: extPoint,
        },
      };
    }
    return {
      key: stableCandidateKey(catalogId, rawSerialized, index),
      rawSerialized,
      catalogId,
      displayName,
      extensionPoint: extPoint,
      classification: "manual_homepage_only",
      classificationLabel: "仅主页 · 无清单",
      sourcePreview: installedFromUrl,
      warning:
        "旧记录仅有主页链接且无清单校验摘要，将按手工目录信息迁移，不会将其视为可安装清单源。",
      selectable: true,
      payload: {
        source_type: "manual",
        catalog_id: catalogId,
        extension_point: extPoint,
        display_name: displayName,
        version,
        publisher,
        license,
        summary,
        homepage: normalizeManualHomepage(installedFromUrl) ?? homepage,
        artifact,
        capabilities,
      },
    };
  }

  if (rawManifest) {
    return {
      key: stableCandidateKey(catalogId, rawSerialized, index),
      rawSerialized,
      catalogId,
      displayName,
      extensionPoint: extPoint,
      classification: "manual_with_manifest",
      classificationLabel: "手工条目 · 含清单",
      sourcePreview: isExplicitManual ? installedFromUrl : homepage || "手工录入",
      warning: null,
      selectable: true,
      payload: {
        source_type: "manual",
        catalog_id: catalogId,
        extension_point: extPoint,
        display_name: displayName,
        version,
        publisher,
        license,
        summary,
        homepage,
        artifact,
        capabilities,
        raw_manifest_json: rawManifest,
      },
    };
  }

  if (isHomepageOnlyManual || homepage) {
    return {
      key: stableCandidateKey(catalogId, rawSerialized, index),
      rawSerialized,
      catalogId,
      displayName,
      extensionPoint: extPoint,
      classification: "manual_homepage_only",
      classificationLabel: "仅主页 · 无清单",
      sourcePreview: homepage || installedFromUrl,
      warning: "缺少有效 manifest.json，迁移后仅作为目录信息展示，不授予部署或安装资格。",
      selectable: true,
      payload: {
        source_type: "manual",
        catalog_id: catalogId,
        extension_point: extPoint,
        display_name: displayName,
        version,
        publisher,
        license,
        summary,
        homepage,
        artifact,
        capabilities,
      },
    };
  }

  return {
    key: stableCandidateKey(catalogId, rawSerialized, index),
    rawSerialized,
    catalogId,
    displayName,
    extensionPoint: extPoint,
    classification: "manual_no_manifest",
    classificationLabel: "手工条目 · 无清单",
    sourcePreview: installedFromUrl || "手工录入",
    warning: "缺少有效 manifest.json，迁移后仅作为目录信息展示。",
    selectable: true,
    payload: {
      source_type: "manual",
      catalog_id: catalogId,
      extension_point: extPoint,
      display_name: displayName,
      version,
      publisher,
      license,
      summary,
      homepage: null,
      artifact,
      capabilities,
    },
  };
}

export function readLegacyCustomCatalogCandidates(): LegacyCustomCatalogCandidate[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(LEGACY_CUSTOM_CATALOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [classifyLegacyEntry(parsed, 0)];
    }
    return parsed.map((item, idx) => classifyLegacyEntry(item, idx));
  } catch {
    return [
      {
        key: "legacy-corrupt-json",
        rawSerialized: "",
        catalogId: "corrupt-storage",
        displayName: "本地旧目录 JSON 无法解析",
        extensionPoint: null,
        classification: "invalid",
        classificationLabel: "JSON 损坏",
        sourcePreview: LEGACY_CUSTOM_CATALOG_STORAGE_KEY,
        warning: "浏览器本地旧目录数据无法解析，未做删除或上传。",
        selectable: false,
        payload: null,
      },
    ];
  }
}

export function removeConfirmedLegacyEntries(
  confirmedRawSnapshots: ReadonlySet<string>,
): LegacyCustomCatalogCandidate[] {
  if (typeof window === "undefined" || confirmedRawSnapshots.size === 0) {
    return readLegacyCustomCatalogCandidates();
  }
  try {
    const raw = window.localStorage.getItem(LEGACY_CUSTOM_CATALOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return readLegacyCustomCatalogCandidates();
    }
    const remaining: unknown[] = [];
    const consumed = new Set<string>();
    for (const item of parsed) {
      const serialized = JSON.stringify(item);
      if (confirmedRawSnapshots.has(serialized) && !consumed.has(serialized)) {
        consumed.add(serialized);
        continue;
      }
      remaining.push(item);
    }
    if (remaining.length === 0) {
      window.localStorage.removeItem(LEGACY_CUSTOM_CATALOG_STORAGE_KEY);
      return [];
    }
    window.localStorage.setItem(LEGACY_CUSTOM_CATALOG_STORAGE_KEY, JSON.stringify(remaining));
    return remaining.map((item, idx) => classifyLegacyEntry(item, idx));
  } catch {
    return readLegacyCustomCatalogCandidates();
  }
}
