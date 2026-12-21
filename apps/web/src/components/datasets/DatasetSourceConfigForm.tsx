import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { datasetSourcesApi } from "@/api/datasetSources";
import type {
  DatasetSourceCreate,
  StorageLocationOut,
  StorageScanNodesOut,
} from "@/api/generated/types.gen";
import { InlineCreateStorageLocationModal } from "@/components/connections/InlineCreateStorageLocationModal";
import { Button } from "@/components/ui/Button";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";
import { cachePolicyLabels, type CachePolicy } from "@/utils/cachePolicy";
import {
  MAX_GLOBS_PER_LIST,
  buildIncludeGlobsFromFormats,
  defaultSelectedFormatIds,
  modalityDefaultSummary,
  parseGlobList,
  resolveBinPointLayouts,
  resolveModalityCapability,
  validateGlobRules,
  type SourceDatasetType,
} from "./datasetSourcePresets";
import { ScanNodeSelector, validateManualScanNode } from "./ScanNodeSelector";
import { StorageLocationDirectoryBrowser } from "./StorageLocationDirectoryBrowser";

const fieldClass =
  "h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-md) py-0 font-mono text-sm leading-none text-foreground placeholder:font-sans placeholder:text-muted-foreground";
const labelClass = "block text-xs font-medium text-muted-foreground";

export interface DatasetSourceFormDraft {
  locationId: string;
  relativePath: string;
  nodeId: string;
  ownershipMode: "reference" | "managed_copy";
  cachePolicy: CachePolicy;
  recursive: boolean;
  includeGlobs: string[];
  excludeGlobs: string[];
  binLayout?: Exclude<DatasetSourceCreate["bin_layout"], null>;
  enablePeriodicSyncAfterConfirm: boolean;
}

export interface DatasetSourceConfigFormProps {
  dataType: SourceDatasetType;
  value: DatasetSourceFormDraft;
  onChange: (next: DatasetSourceFormDraft) => void;
  disabled?: boolean;
  showPeriodicIntent?: boolean;
  canCreateLocation?: boolean;
  onScanNodesStatusChange?: (status: StorageScanNodesOut | undefined) => void;
  onValidationChange?: (error: string | null) => void;
}

export function createInitialSourceDraft(dataType: SourceDatasetType): DatasetSourceFormDraft {
  const capability = resolveModalityCapability(undefined, dataType);
  const defaultIds = defaultSelectedFormatIds(capability);
  return {
    locationId: "",
    relativePath: "",
    nodeId: "",
    ownershipMode: "reference",
    cachePolicy: dataType === "image" ? "preview" : "none",
    recursive: true,
    includeGlobs: buildIncludeGlobsFromFormats(capability, defaultIds),
    excludeGlobs: [],
    binLayout: undefined,
    enablePeriodicSyncAfterConfirm: false,
  };
}

export function DatasetSourceConfigForm({
  dataType,
  value,
  onChange,
  disabled = false,
  showPeriodicIntent = true,
  canCreateLocation = true,
  onScanNodesStatusChange,
  onValidationChange,
}: DatasetSourceConfigFormProps) {
  const id = useId();
  const session = useAuthStore((s) => `${s.user?.id ?? ""}/${s.sessionId ?? ""}`);
  const createBtnRef = useRef<HTMLButtonElement>(null);

  const [inlineModalOpen, setInlineModalOpen] = useState(false);
  const [extraLocations, setExtraLocations] = useState<StorageLocationOut[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customGlobsMode, setCustomGlobsMode] = useState(false);
  const [includeText, setIncludeText] = useState(() => value.includeGlobs.join(", "));
  const [excludeText, setExcludeText] = useState(() => value.excludeGlobs.join(", "));
  const [scanNodesData, setScanNodesData] = useState<StorageScanNodesOut | undefined>(undefined);

  const capabilitiesQuery = useQuery({
    queryKey: ["dataset-source-capabilities", session],
    queryFn: ({ signal }) => datasetSourcesApi.capabilities(signal),
    staleTime: 60_000,
  });

  const locationsQuery = useQuery({
    queryKey: ["storage-locations", session],
    queryFn: ({ signal }) => datasetSourcesApi.locations(signal),
  });

  const capability = useMemo(
    () => resolveModalityCapability(capabilitiesQuery.data, dataType),
    [capabilitiesQuery.data, dataType],
  );
  const binLayouts = useMemo(
    () => resolveBinPointLayouts(capabilitiesQuery.data),
    [capabilitiesQuery.data],
  );

  const [selectedFormatIds, setSelectedFormatIds] = useState<string[]>(() =>
    defaultSelectedFormatIds(capability),
  );

  const prevDataTypeRef = useRef<SourceDatasetType>(dataType);
  useEffect(() => {
    if (prevDataTypeRef.current === dataType) return;
    prevDataTypeRef.current = dataType;
    const nextIds = defaultSelectedFormatIds(capability);
    const nextGlobs = buildIncludeGlobsFromFormats(capability, nextIds);
    setSelectedFormatIds(nextIds);
    setCustomGlobsMode(false);
    setIncludeText(nextGlobs.join(", "));
    onChange({
      ...value,
      cachePolicy: dataType === "image" ? "preview" : "none",
      includeGlobs: nextGlobs,
      binLayout: undefined,
    });
  }, [dataType, capability, onChange, value]);

  const referenceLocations = useMemo(() => {
    const merged = new Map<string, StorageLocationOut>();
    for (const loc of locationsQuery.data?.items ?? []) {
      if (loc.declared_capabilities.reference && loc.enabled) {
        merged.set(loc.id, loc);
      }
    }
    for (const extra of extraLocations) {
      if (extra.declared_capabilities.reference && extra.enabled) {
        merged.set(extra.id, extra);
      }
    }
    return [...merged.values()];
  }, [locationsQuery.data?.items, extraLocations]);

  const selectedLocation = referenceLocations.find((l) => l.id === value.locationId);
  const binSelected = selectedFormatIds.includes("bin");

  const globValidation = useMemo(
    () => validateGlobRules(value.includeGlobs, value.excludeGlobs, dataType),
    [value.includeGlobs, value.excludeGlobs, dataType],
  );

  const formValidationError = useMemo(() => {
    if (!capability.mount_supported) {
      return capability.notes ?? "该数据类型不支持持续存储源挂载。";
    }
    if (!value.locationId) return "请选择已注册且启用的存储位置。";
    if (scanNodesData?.status === "location_not_qualified") {
      return "所选存储位置不具备持续接入资格。";
    }
    if (scanNodesData?.status === "access_endpoint_offline") {
      return "站点 Agent 当前离线，请恢复连接后重试。";
    }
    const nodeErr = validateManualScanNode(value.nodeId);
    if (nodeErr) return nodeErr;
    if (!globValidation.valid) return globValidation.error;
    if (binSelected && !value.binLayout) {
      return "已选择 BIN 点云格式，请明确指定二进制点云字段布局。";
    }
    return null;
  }, [
    capability.mount_supported,
    capability.notes,
    value.locationId,
    value.nodeId,
    value.binLayout,
    scanNodesData?.status,
    globValidation.valid,
    globValidation.error,
    binSelected,
  ]);

  useEffect(() => {
    onValidationChange?.(formValidationError);
  }, [formValidationError, onValidationChange]);

  const handleToggleFormat = (formatId: string) => {
    const nextIds = selectedFormatIds.includes(formatId)
      ? selectedFormatIds.filter((item) => item !== formatId)
      : [...selectedFormatIds, formatId];
    setSelectedFormatIds(nextIds);
    setCustomGlobsMode(false);
    const nextGlobs = buildIncludeGlobsFromFormats(capability, nextIds);
    setIncludeText(nextGlobs.join(", "));
    const needsBinLayout = nextIds.includes("bin");
    onChange({
      ...value,
      includeGlobs: nextGlobs,
      binLayout: needsBinLayout
        ? ((value.binLayout ?? binLayouts[0]?.id) as DatasetSourceFormDraft["binLayout"])
        : undefined,
    });
  };

  const handleLocationChange = (nextLocationId: string) => {
    if (nextLocationId === value.locationId) return;
    onChange({
      ...value,
      locationId: nextLocationId,
      relativePath: "",
      nodeId: "",
    });
  };

  const handleInlineCreated = (location: StorageLocationOut) => {
    setExtraLocations((prev) => [location, ...prev.filter((item) => item.id !== location.id)]);
    onChange({
      ...value,
      locationId: location.id,
      relativePath: "",
      nodeId: "",
    });
  };

  if (!capability.mount_supported) {
    return (
      <div
        role="alert"
        className="rounded-md border border-border bg-status-warning-soft p-(--sc-pad-box) text-sm text-status-warning"
      >
        {capability.notes ?? "当前数据集类型仅支持本地上传，不提供存储源挂载。"}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={`${id}-location`} className={labelClass}>
                存储位置
              </label>
              {canCreateLocation && (
                <Button
                  ref={createBtnRef}
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => setInlineModalOpen(true)}
                >
                  <Plus className="size-3.5" aria-hidden />
                  新建连接 / 目录
                </Button>
              )}
            </div>
            <NativeSelect
              id={`${id}-location`}
              aria-label="存储位置"
              aria-describedby={`${id}-location-hint`}
              wrapperClassName="w-full"
              disabled={disabled}
              value={value.locationId}
              onChange={(e) => handleLocationChange(e.target.value)}
            >
              <option value="" disabled hidden>
                选择已启用的存储位置…
              </option>
              {referenceLocations.map((loc) => (
                <option key={loc.id} value={loc.id}>
                  {loc.name}（
                  {loc.kind === "filesystem"
                    ? "服务器目录"
                    : loc.kind === "agent"
                      ? "站点 Agent"
                      : loc.kind.toUpperCase()}
                  ）
                </option>
              ))}
            </NativeSelect>
            <p id={`${id}-location-hint`} className="text-xs leading-relaxed text-muted-foreground">
              支持已启用的受控目录、S3 兼容存储、合格 SFTP 与站点 Agent。
            </p>
          </div>

          <ScanNodeSelector
            locationId={value.locationId}
            value={value.nodeId}
            onChange={(nodeId) => onChange({ ...value, nodeId })}
            disabled={disabled}
            onStatusChange={(status) => {
              setScanNodesData(status);
              onScanNodesStatusChange?.(status);
            }}
          />

          <div className="grid items-start gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor={`${id}-ownership`} className={labelClass}>
                原件策略
              </label>
              <NativeSelect
                id={`${id}-ownership`}
                aria-label="原件策略"
                aria-describedby={`${id}-ownership-hint`}
                wrapperClassName="w-full"
                disabled={disabled}
                value={value.ownershipMode}
                onChange={(e) =>
                  onChange({
                    ...value,
                    ownershipMode: e.target.value as "reference" | "managed_copy",
                  })
                }
              >
                <option value="reference">原地引用</option>
                <option value="managed_copy">托管复制</option>
              </NativeSelect>
              <p
                id={`${id}-ownership-hint`}
                className="text-xs leading-relaxed text-muted-foreground"
              >
                {value.ownershipMode === "reference"
                  ? "原件留在外部源，不写平台原件桶；读取时逐次核验摘要。"
                  : "核验后复制到平台独立托管，完成后不依赖外部源继续在线。"}
              </p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor={`${id}-cache`} className={labelClass}>
                缓存策略
              </label>
              <NativeSelect
                id={`${id}-cache`}
                aria-label="缓存策略"
                aria-describedby={`${id}-cache-hint`}
                wrapperClassName="w-full"
                disabled={disabled}
                value={value.cachePolicy}
                onChange={(e) => onChange({ ...value, cachePolicy: e.target.value as CachePolicy })}
              >
                {Object.entries(cachePolicyLabels).map(([policyKey, label]) => (
                  <option key={policyKey} value={policyKey}>
                    {label}
                  </option>
                ))}
              </NativeSelect>
              <p id={`${id}-cache-hint`} className="text-xs leading-relaxed text-muted-foreground">
                {dataType === "image"
                  ? "请求策略受位置上限约束；按需原图需由位置管理员配置额度。"
                  : "WebP 缩略图仅用于图像；视频海报与点云派生由各自流水线管理。"}
              </p>
            </div>
          </div>

          <div className="space-y-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={labelClass}>采集格式预设</span>
              <span className="text-xs text-muted-foreground">
                {customGlobsMode
                  ? `自定义规则（${value.includeGlobs.length}/${MAX_GLOBS_PER_LIST}）`
                  : modalityDefaultSummary(capability, selectedFormatIds)}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="采集格式预设">
              {capability.formats.map((format) => {
                const active = !customGlobsMode && selectedFormatIds.includes(format.id);
                return (
                  <button
                    key={format.id}
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    onClick={() => handleToggleFormat(format.id)}
                    className={cn(
                      "inline-flex h-(--sc-ctrl-h-xs) items-center rounded-md border px-(--sc-ctrl-px-xs) text-xs font-medium leading-none transition-colors",
                      active
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {format.label}
                  </button>
                );
              })}
            </div>
            {binSelected && (
              <div className="space-y-1.5 pt-1">
                <label htmlFor={`${id}-bin-layout`} className={labelClass}>
                  BIN 点云字段布局
                </label>
                <NativeSelect
                  id={`${id}-bin-layout`}
                  aria-label="BIN 点云字段布局"
                  aria-describedby={`${id}-bin-layout-hint`}
                  wrapperClassName="w-full"
                  disabled={disabled}
                  value={value.binLayout ?? ""}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      binLayout: (e.target.value ||
                        undefined) as DatasetSourceFormDraft["binLayout"],
                    })
                  }
                >
                  <option value="" disabled hidden>
                    选择 BIN 布局…
                  </option>
                  {binLayouts.map((layout) => (
                    <option key={layout.id} value={layout.id}>
                      {layout.id}（{layout.fields.join(", ")} · {layout.stride_bytes}B/点）
                    </option>
                  ))}
                </NativeSelect>
                <p
                  id={`${id}-bin-layout-hint`}
                  className="text-xs leading-relaxed text-muted-foreground"
                >
                  无自描述头的二进制点云须明确字段布局，不按文件大小猜测。
                </p>
              </div>
            )}
          </div>

          <div className="border-t border-border pt-3">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              {advancedOpen ? (
                <ChevronDown className="size-3.5" aria-hidden />
              ) : (
                <ChevronRight className="size-3.5" aria-hidden />
              )}
              <span>高级过滤规则</span>
            </button>
            {advancedOpen && (
              <div className="mt-3 space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor={`${id}-include`} className={labelClass}>
                    包含规则（include_globs，最多 {MAX_GLOBS_PER_LIST} 条）
                  </label>
                  <input
                    id={`${id}-include`}
                    aria-describedby={`${id}-include-hint`}
                    className={fieldClass}
                    disabled={disabled}
                    value={includeText}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setIncludeText(raw);
                      setCustomGlobsMode(true);
                      onChange({ ...value, includeGlobs: parseGlobList(raw) });
                    }}
                    placeholder="逗号分隔，例如 *.[pP][nN][gG],*.[jJ][pP][gG]"
                  />
                  <p id={`${id}-include-hint`} className="text-xs text-muted-foreground">
                    使用 fnmatchcase 字符类实现大小写无关匹配；禁止填写无条件通配符 *。
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label htmlFor={`${id}-exclude`} className={labelClass}>
                    排除规则（exclude_globs，最多 {MAX_GLOBS_PER_LIST} 条）
                  </label>
                  <input
                    id={`${id}-exclude`}
                    className={fieldClass}
                    disabled={disabled}
                    value={excludeText}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setExcludeText(raw);
                      onChange({ ...value, excludeGlobs: parseGlobList(raw) });
                    }}
                    placeholder="逗号分隔，例如 temp/*,*.tmp"
                  />
                </div>
                <label className="flex items-center gap-2 text-sm text-foreground">
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={value.recursive}
                    onChange={(e) => onChange({ ...value, recursive: e.target.checked })}
                  />
                  <span>包含子目录</span>
                </label>
              </div>
            )}
            {!globValidation.valid && globValidation.error && (
              <p role="alert" className="mt-2 text-xs text-status-danger">
                {globValidation.error}
              </p>
            )}
          </div>

          {showPeriodicIntent && (
            <div className="border-t border-border pt-3">
              <label className="flex items-start gap-2 text-sm text-foreground">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  disabled={disabled}
                  checked={value.enablePeriodicSyncAfterConfirm}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      enablePeriodicSyncAfterConfirm: e.target.checked,
                    })
                  }
                />
                <span className="space-y-0.5">
                  <span className="block font-medium">
                    首次确认入库后，每 24 小时同步并自动入库纯新增项
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    仅记录意图，首次扫描仍由人工确认；登记全部完成后生效，存在冲突或变更时自动暂停等待人工复核。
                  </span>
                </span>
              </label>
            </div>
          )}
        </div>

        <div className="min-w-0 border-t border-border pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
          <StorageLocationDirectoryBrowser
            locationId={value.locationId}
            locationKind={selectedLocation?.kind}
            relativePath={value.relativePath}
            onRelativePathChange={(relativePath) => onChange({ ...value, relativePath })}
            disabled={disabled}
          />
        </div>
      </div>

      <InlineCreateStorageLocationModal
        open={inlineModalOpen}
        onClose={() => setInlineModalOpen(false)}
        onLocationReady={handleInlineCreated}
        returnFocusRef={createBtnRef}
      />
    </div>
  );
}
