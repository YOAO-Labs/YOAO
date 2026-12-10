export type Box3DSizeTuple = [number, number, number];

const STORAGE_PREFIX = "yoao-3d-class-sizes-v1:";

const SEMANTIC_CLASS_PRESETS: ReadonlyArray<{
  patterns: readonly string[];
  size: Box3DSizeTuple;
}> = [
  { patterns: ["car", "sedan", "suv", "vehicle", "小车", "轿车", "汽车"], size: [4.5, 1.9, 1.6] },
  { patterns: ["van", "mpv", "minivan", "面包车"], size: [5.2, 2.0, 2.1] },
  { patterns: ["truck", "lorry", "pickup", "货车", "卡车"], size: [7.8, 2.5, 3.1] },
  { patterns: ["bus", "coach", "公交", "大巴", "客车"], size: [11.0, 2.6, 3.3] },
  { patterns: ["trailer", "semi", "挂车", "拖车"], size: [12.0, 2.6, 3.6] },
  {
    patterns: ["pedestrian", "person", "human", "walker", "行人", "人"],
    size: [0.7, 0.7, 1.7],
  },
  { patterns: ["bicycle", "bike", "cyclist", "自行车", "骑行"], size: [1.8, 0.7, 1.6] },
  { patterns: ["motorcycle", "motorbike", "scooter", "摩托", "电动车"], size: [2.1, 0.8, 1.5] },
  { patterns: ["barrier", "护栏", "路障"], size: [2.2, 0.5, 1.0] },
  { patterns: ["cone", "traffic_cone", "锥桶"], size: [0.4, 0.4, 0.8] },
];

export function isValidBox3DSize(value: unknown): value is Box3DSizeTuple {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((entry) => typeof entry === "number" && Number.isFinite(entry) && entry > 0)
  );
}

export function matchSemanticBox3DSize(
  className: string | null | undefined,
): Box3DSizeTuple | null {
  const normalized = className?.trim().toLowerCase();
  if (!normalized) return null;
  for (const preset of SEMANTIC_CLASS_PRESETS) {
    if (preset.patterns.some((pattern) => normalized === pattern || normalized.includes(pattern))) {
      return [...preset.size];
    }
  }
  return null;
}

export function readProjectClassSizeOverrides(
  projectId: string | null | undefined,
): Record<string, Box3DSizeTuple> {
  if (!projectId || typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${projectId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, Box3DSizeTuple> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isValidBox3DSize(value)) {
        out[key] = [value[0], value[1], value[2]];
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeProjectClassSizeOverride(
  projectId: string | null | undefined,
  className: string,
  size: Box3DSizeTuple | null,
): Record<string, Box3DSizeTuple> {
  const current = readProjectClassSizeOverrides(projectId);
  if (size && isValidBox3DSize(size)) {
    current[className] = [size[0], size[1], size[2]];
  } else {
    delete current[className];
  }
  if (projectId && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(`${STORAGE_PREFIX}${projectId}`, JSON.stringify(current));
    } catch {
      return current;
    }
  }
  return current;
}

export function resolveClassBox3DSize(
  className: string | null | undefined,
  projectDefault: Box3DSizeTuple,
  overrides?: Readonly<Record<string, Box3DSizeTuple>> | null,
): Box3DSizeTuple {
  if (className && overrides && isValidBox3DSize(overrides[className])) {
    return [...overrides[className]];
  }
  const semantic = matchSemanticBox3DSize(className);
  if (semantic) return semantic;
  return [...projectDefault];
}
