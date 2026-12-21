import type {
  BinPointLayoutOut,
  DatasetSourceCapabilitiesOut,
  SourceFormatPresetOut,
  SourceModalityCapabilityOut,
} from "@/api/generated/types.gen";

export type SourceDatasetType = "image" | "video" | "point_cloud" | "multimodal" | "other";

export const MAX_GLOBS_PER_LIST = 20;

export function toCaseInsensitiveGlob(extension: string): string {
  const clean = extension.trim().replace(/^\./, "").toLowerCase();
  if (!clean) return "";
  const pattern = [...clean]
    .map((ch) => (/[a-z]/.test(ch) ? `[${ch}${ch.toUpperCase()}]` : ch))
    .join("");
  return `*.${pattern}`;
}

export function normalizeGlobsForFormat(format: SourceFormatPresetOut): string[] {
  if (format.globs.length > 0) return format.globs;
  return format.extensions.map(toCaseInsensitiveGlob).filter(Boolean);
}

const FALLBACK_MODALITIES: Record<SourceDatasetType, SourceModalityCapabilityOut> = {
  image: {
    data_type: "image",
    mount_supported: true,
    scan_candidate: true,
    content_verified: true,
    registrable: { reference: true, managed_copy: true },
    renderable: { reference: true, managed_copy: true },
    supports_temporal_mount: false,
    max_bytes: 64 * 1024 * 1024,
    notes: "默认采集 JPG / JPEG / PNG / WebP，不默认包含 BMP / TIFF。",
    formats: [
      {
        id: "jpeg",
        label: "JPEG",
        file_kind: "image",
        extensions: [".jpg", ".jpeg"],
        globs: ["*.[jJ][pP][gG]", "*.[jJ][pP][eE][gG]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "png",
        label: "PNG",
        file_kind: "image",
        extensions: [".png"],
        globs: ["*.[pP][nN][gG]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "webp",
        label: "WebP",
        file_kind: "image",
        extensions: [".webp"],
        globs: ["*.[wW][eE][bB][pP]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
    ],
  },
  video: {
    data_type: "video",
    mount_supported: true,
    scan_candidate: true,
    content_verified: true,
    registrable: { reference: false, managed_copy: false },
    renderable: { reference: false, managed_copy: false },
    supports_temporal_mount: false,
    max_bytes: 5 * 1024 * 1024 * 1024,
    notes: "支持 MP4 / MOV / MKV / AVI / WebM（上限 5 GiB）；需可播放编码路径。",
    formats: [
      {
        id: "mp4",
        label: "MP4",
        file_kind: "video",
        extensions: [".mp4"],
        globs: ["*.[mM][pP]4"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "mov",
        label: "MOV",
        file_kind: "video",
        extensions: [".mov"],
        globs: ["*.[mM][oO][vV]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "mkv",
        label: "MKV",
        file_kind: "video",
        extensions: [".mkv"],
        globs: ["*.[mM][kK][vV]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "avi",
        label: "AVI",
        file_kind: "video",
        extensions: [".avi"],
        globs: ["*.[aA][vV][iI]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "webm",
        label: "WebM",
        file_kind: "video",
        extensions: [".webm"],
        globs: ["*.[wW][eE][bB][mM]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
    ],
  },
  point_cloud: {
    data_type: "point_cloud",
    mount_supported: true,
    scan_candidate: true,
    content_verified: true,
    registrable: { reference: false, managed_copy: false },
    renderable: { reference: false, managed_copy: false },
    supports_temporal_mount: true,
    max_bytes: 512 * 1024 * 1024,
    notes: "支持 PCD / PLY / BIN / LAS / LAZ（上限 512 MiB）；BIN 需明确布局与坐标系。",
    formats: [
      {
        id: "pcd",
        label: "PCD",
        file_kind: "point_cloud",
        extensions: [".pcd"],
        globs: ["*.[pP][cC][dD]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "ply",
        label: "PLY",
        file_kind: "point_cloud",
        extensions: [".ply"],
        globs: ["*.[pP][lL][yY]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "bin",
        label: "BIN",
        file_kind: "point_cloud",
        extensions: [".bin"],
        globs: ["*.[bB][iI][nN]"],
        default_selected: false,
        requires_explicit_layout: true,
      },
      {
        id: "las",
        label: "LAS",
        file_kind: "point_cloud",
        extensions: [".las"],
        globs: ["*.[lL][aA][sS]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "laz",
        label: "LAZ",
        file_kind: "point_cloud",
        extensions: [".laz"],
        globs: ["*.[lL][aA][zZ]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
    ],
  },
  multimodal: {
    data_type: "multimodal",
    mount_supported: true,
    scan_candidate: true,
    content_verified: true,
    registrable: { reference: false, managed_copy: false },
    renderable: { reference: false, managed_copy: false },
    supports_temporal_mount: true,
    max_bytes: 5 * 1024 * 1024 * 1024,
    notes: "按角色子目录解析点云、相机图像、视频与标定文件，不使用无条件通配符。",
    formats: [
      {
        id: "pcd",
        label: "PCD 点云",
        file_kind: "point_cloud",
        extensions: [".pcd"],
        globs: ["*.[pP][cC][dD]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "ply",
        label: "PLY 点云",
        file_kind: "point_cloud",
        extensions: [".ply"],
        globs: ["*.[pP][lL][yY]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "bin",
        label: "BIN 点云",
        file_kind: "point_cloud",
        extensions: [".bin"],
        globs: ["*.[bB][iI][nN]"],
        default_selected: false,
        requires_explicit_layout: true,
      },
      {
        id: "jpeg",
        label: "相机 JPEG",
        file_kind: "image",
        extensions: [".jpg", ".jpeg"],
        globs: ["*.[jJ][pP][gG]", "*.[jJ][pP][eE][gG]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "png",
        label: "相机 PNG",
        file_kind: "image",
        extensions: [".png"],
        globs: ["*.[pP][nN][gG]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "mp4",
        label: "MP4 视频",
        file_kind: "video",
        extensions: [".mp4"],
        globs: ["*.[mM][pP]4"],
        default_selected: false,
        requires_explicit_layout: false,
      },
      {
        id: "calib_json",
        label: "标定 JSON",
        file_kind: "calib",
        extensions: [".json"],
        globs: ["*.[jJ][sS][oO][nN]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "calib_txt",
        label: "标定 TXT",
        file_kind: "calib",
        extensions: [".txt"],
        globs: ["*.[tT][xX][tT]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
      {
        id: "calib_yaml",
        label: "标定 YAML",
        file_kind: "calib",
        extensions: [".yaml", ".yml"],
        globs: ["*.[yY][aA][mM][lL]", "*.[yY][mM][lL]"],
        default_selected: true,
        requires_explicit_layout: false,
      },
    ],
  },
  other: {
    data_type: "other",
    mount_supported: false,
    scan_candidate: false,
    content_verified: false,
    registrable: { reference: false, managed_copy: false },
    renderable: { reference: false, managed_copy: false },
    supports_temporal_mount: false,
    max_bytes: null,
    notes: "「其他」类型数据集仅支持本地上传，不提供持续存储源挂载。",
    formats: [],
  },
};

export function resolveModalityCapability(
  capabilities: DatasetSourceCapabilitiesOut | undefined,
  dataType: string | undefined,
): SourceModalityCapabilityOut {
  const normalized: SourceDatasetType =
    dataType === "video" ||
    dataType === "point_cloud" ||
    dataType === "multimodal" ||
    dataType === "other"
      ? dataType
      : "image";
  const fromApi = capabilities?.modalities.find((m) => m.data_type === normalized);
  return fromApi ?? FALLBACK_MODALITIES[normalized];
}

export function resolveBinPointLayouts(
  capabilities: DatasetSourceCapabilitiesOut | undefined,
): BinPointLayoutOut[] {
  return (
    capabilities?.bin_point_layouts ?? [
      { id: "xyzi_f32", fields: ["x", "y", "z", "intensity"], stride_bytes: 16 },
      { id: "xyz_f32", fields: ["x", "y", "z"], stride_bytes: 12 },
      { id: "xyzir_f32", fields: ["x", "y", "z", "intensity", "ring"], stride_bytes: 20 },
    ]
  );
}

export function defaultSelectedFormatIds(capability: SourceModalityCapabilityOut): string[] {
  return capability.formats.filter((f) => f.default_selected).map((f) => f.id);
}

export function buildIncludeGlobsFromFormats(
  capability: SourceModalityCapabilityOut,
  selectedIds: string[],
): string[] {
  const selected = new Set(selectedIds);
  const globs: string[] = [];
  const seen = new Set<string>();
  for (const format of capability.formats) {
    if (!selected.has(format.id)) continue;
    for (const pattern of normalizeGlobsForFormat(format)) {
      if (pattern === "*" || seen.has(pattern)) continue;
      seen.add(pattern);
      globs.push(pattern);
    }
  }
  return globs.slice(0, MAX_GLOBS_PER_LIST);
}

export function parseGlobList(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export interface GlobValidationResult {
  valid: boolean;
  includeGlobs: string[];
  excludeGlobs: string[];
  error: string | null;
}

export function validateGlobRules(
  includeGlobs: string[],
  excludeGlobs: string[],
  dataType: SourceDatasetType,
): GlobValidationResult {
  if (dataType === "other") {
    return {
      valid: false,
      includeGlobs: [],
      excludeGlobs: [],
      error: "「其他」类型不支持持续存储源挂载，请使用本地上传。",
    };
  }
  const cleanInclude = includeGlobs.map((s) => s.trim()).filter(Boolean);
  const cleanExclude = excludeGlobs.map((s) => s.trim()).filter(Boolean);
  if (cleanInclude.length === 0) {
    return {
      valid: false,
      includeGlobs: cleanInclude,
      excludeGlobs: cleanExclude,
      error: "请至少选择一种允许格式或填写一条包含规则。",
    };
  }
  if (cleanInclude.some((g) => g === "*" || g === "**" || g === "**/*")) {
    return {
      valid: false,
      includeGlobs: cleanInclude,
      excludeGlobs: cleanExclude,
      error: "不能使用无条件通配符（如 *）绕过模态格式校验，请指定具体后缀规则。",
    };
  }
  if (cleanInclude.length > MAX_GLOBS_PER_LIST) {
    return {
      valid: false,
      includeGlobs: cleanInclude,
      excludeGlobs: cleanExclude,
      error: `包含规则最多 ${MAX_GLOBS_PER_LIST} 条，当前为 ${cleanInclude.length} 条。`,
    };
  }
  if (cleanExclude.length > MAX_GLOBS_PER_LIST) {
    return {
      valid: false,
      includeGlobs: cleanInclude,
      excludeGlobs: cleanExclude,
      error: `排除规则最多 ${MAX_GLOBS_PER_LIST} 条，当前为 ${cleanExclude.length} 条。`,
    };
  }
  return {
    valid: true,
    includeGlobs: cleanInclude,
    excludeGlobs: cleanExclude,
    error: null,
  };
}

export function modalityDefaultSummary(
  capability: SourceModalityCapabilityOut,
  selectedIds: string[],
): string {
  const chosen = capability.formats.filter((f) => selectedIds.includes(f.id));
  if (chosen.length === 0) return "尚未选择任何采集格式";
  return `默认采集 ${chosen.map((f) => f.label).join(" / ")}（大小写无关）`;
}
