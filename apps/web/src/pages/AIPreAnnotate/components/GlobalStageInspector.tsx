import { useEffect, useId, useMemo, useRef, useState } from "react";

import { hasInput, INPUT_BBOX_PROMPT_ID, INPUT_CROP_ID } from "@/api/capabilityInputs";
import type { MLBackendSupportedVariantGroup } from "@/api/ml-backends";
import type { CapabilityInstanceModel } from "@/api/mlCapabilities";
import { VariantSelector } from "@/components/ml/VariantSelector";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import type { PipelineStagePayload } from "@/hooks/usePreannotation";
import {
  SOURCE_SID,
  deriveDownstreamShape,
  sourceNodeShape,
  type DownstreamShape,
  type StageCaps,
} from "../utils/pipelineGraph";
import { ChipMultiSelect } from "./ChipMultiSelect";
import styles from "./ProjectDetailPanel.module.css";

export interface GlobalModelOption {
  key: string;
  backendId: string;
  backendName: string;
  model: CapabilityInstanceModel;
  disabled: boolean;
}

interface Props {
  kind: "source" | "stage";
  stageIndex: number;
  parentStageIndex?: number;
  parentSid?: string;
  validParentOptions?: Array<{ sid: string; label: string }>;
  onReparentStage?: (newParentSid: string) => void;
  pool: GlobalModelOption[];
  isLoadingPool?: boolean;
  parentClasses?: string[];
  value: PipelineStagePayload | null;
  onChange: (payload: PipelineStagePayload | null) => void;
  onCaps?: (caps: StageCaps | null) => void;
  onRemove?: () => void;
  warning?: string | null;
  conflictKeys?: Set<string>;
  hidden?: boolean;
  displayIndex: number;
  layoutMode?: "stack" | "three-col";
  hideHeader?: boolean;
}

function stageCapsFromModel(model: CapabilityInstanceModel | undefined): StageCaps | null {
  if (!model) return null;
  const supportedInputs = model.supported_inputs ?? [];
  const outputTypes = model.output_attribute_types ?? [];
  const rpBatchable = model.resource_profile?.batchable;
  return {
    hasCapabilities: true,
    knownInputs: supportedInputs.length > 0,
    acceptsCrop: hasInput(supportedInputs, INPUT_CROP_ID),
    acceptsBboxPrompt: hasInput(supportedInputs, INPUT_BBOX_PROMPT_ID),
    producesAttributes: outputTypes.length > 0 || (model.output_attribute_schema?.length ?? 0) > 0,
    producesClass: outputTypes.length > 0 ? outputTypes.includes("class") : undefined,
    batchable: typeof rpBatchable === "boolean" ? rpBatchable : undefined,
    outputClasses: (model.classes ?? []).map((c) => c.name),
  };
}

export function GlobalStageInspector({
  kind,
  stageIndex,
  parentStageIndex,
  parentSid,
  validParentOptions,
  onReparentStage,
  pool,
  isLoadingPool = false,
  parentClasses,
  value,
  onChange,
  onCaps,
  onRemove,
  warning,
  conflictKeys,
  hidden,
  displayIndex,
  layoutMode = "stack",
  hideHeader = false,
}: Props) {
  const modelSelectId = useId();
  const modelHintId = useId();
  const parentSelectId = useId();
  const parentHintId = useId();
  const padInputId = useId();
  const padHintId = useId();
  const prefixInputId = useId();
  const prefixHintId = useId();

  const [modelKey, setModelKey] = useState<string>("");
  const [roiPad, setRoiPad] = useState<string>("0.05");
  const [writeKeysSet, setWriteKeysSet] = useState<Set<string>>(new Set());
  const [label, setLabel] = useState<string>("");
  const [parentClassSet, setParentClassSet] = useState<Set<string>>(new Set());
  const [sourceClassIdxSet, setSourceClassIdxSet] = useState<Set<string>>(new Set());
  const [variantValue, setVariantValue] = useState<Record<string, unknown>>({});
  const [geomWriteTarget, setGeomWriteTarget] = useState<"geometry" | "intermediate">("geometry");
  const [onFailure, setOnFailure] = useState<"keep_parent" | "drop_box">("keep_parent");

  const optionByKey = useMemo(() => new Map(pool.map((o) => [o.key, o])), [pool]);
  const selectedOption = modelKey ? (optionByKey.get(modelKey) ?? null) : null;

  const shape = useMemo<DownstreamShape | null>(
    () => (kind === "stage" && selectedOption ? deriveDownstreamShape(selectedOption.model) : null),
    [kind, selectedOption],
  );

  const variantGroups = useMemo<MLBackendSupportedVariantGroup[]>(
    () => (selectedOption?.model.supported_variants ?? []) as MLBackendSupportedVariantGroup[],
    [selectedOption],
  );
  const variantAxisKeys = useMemo(() => variantGroups.map((g) => g.key), [variantGroups]);
  const defaultVariants = useMemo(
    () => selectedOption?.model.default_variants ?? {},
    [selectedOption],
  );

  const sourceClassOptions = useMemo(() => {
    if (kind !== "source") return [];
    const classes = selectedOption?.model.classes ?? [];
    return classes.map((c) => ({
      value: String(c.index),
      label: `[${c.index}] ${c.name}`,
    }));
  }, [kind, selectedOption]);

  const writeKeyOptions = useMemo(() => {
    if (kind !== "stage") return [];
    const schema = selectedOption?.model.output_attribute_schema ?? [];
    return schema.filter((a) => !!a?.key).map((a) => ({ value: a.key, label: a.label || a.key }));
  }, [kind, selectedOption]);

  const parentClassChipOptions = useMemo(() => {
    if (kind !== "stage") return [];
    return (parentClasses ?? []).map((name) => ({ value: name, label: name }));
  }, [kind, parentClasses]);

  const allowDropBox =
    kind === "stage" && (!parentSid || parentSid === SOURCE_SID) && (parentStageIndex ?? 0) === 0;
  const effectiveOnFailure = allowDropBox ? onFailure : "keep_parent";

  useEffect(() => {
    if (!selectedOption || selectedOption.disabled) {
      onChange(null);
      onCaps?.(null);
      return;
    }
    onCaps?.(stageCapsFromModel(selectedOption.model));

    const modelVariants: Record<string, string> = {};
    for (const k of variantAxisKeys) {
      const picked =
        typeof variantValue[k] === "string" && variantValue[k]
          ? (variantValue[k] as string)
          : defaultVariants[k];
      if (typeof picked === "string" && picked) modelVariants[k] = picked;
    }
    const hasVariants = Object.keys(modelVariants).length > 0;

    if (kind === "source") {
      const clsIdx = Array.from(sourceClassIdxSet)
        .map((t) => Number(t))
        .filter((n) => Number.isInteger(n) && n >= 0);
      onChange({
        stage: stageIndex,
        ml_backend_id: selectedOption.backendId,
        model_id: selectedOption.model.id,
        task: selectedOption.model.task,
        ...(hasVariants ? { model_variants: modelVariants } : {}),
        ...(clsIdx.length > 0
          ? { class_filter: Array.from(new Set(clsIdx)).sort((a, b) => a - b) }
          : {}),
      });
      return;
    }
    if (!shape) return;
    const parsedPad = Number(roiPad);
    const pad = Number.isFinite(parsedPad) ? Math.min(0.5, Math.max(0, parsedPad)) : 0.05;
    const writeKeys = Array.from(writeKeysSet);
    const parentClassesArr = Array.from(parentClassSet);
    const effectiveTarget = shape.isAttributes ? "attributes" : geomWriteTarget;

    onChange({
      stage: stageIndex,
      ml_backend_id: selectedOption.backendId,
      model_id: selectedOption.model.id,
      task: selectedOption.model.task,
      parent_stage: parentStageIndex ?? 0,
      ...(hasVariants ? { model_variants: modelVariants } : {}),
      roi: { mode: shape.roiMode, ...(shape.roiMode === "crop" ? { pad } : {}) },
      ...(shape.inputMode ? { input: { mode: shape.inputMode } } : {}),
      ...(effectiveOnFailure === "drop_box" ? { on_failure: "drop_box" as const } : {}),
      write: {
        target: effectiveTarget,
        ...(shape.isAttributes && writeKeys.length > 0 ? { keys: writeKeys } : {}),
      },
      ...(shape.isAttributes && label.trim() ? { label: label.trim() } : {}),
      ...(parentClassesArr.length > 0 ? { parent_class_filter: parentClassesArr } : {}),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    modelKey,
    selectedOption,
    kind,
    stageIndex,
    parentStageIndex,
    shape,
    roiPad,
    writeKeysSet,
    label,
    parentClassSet,
    sourceClassIdxSet,
    variantValue,
    variantAxisKeys,
    defaultVariants,
    geomWriteTarget,
    effectiveOnFailure,
  ]);

  const appliedSeedKeyRef = useRef<string>("");
  const seedIdentity = value
    ? `${value.ml_backend_id}::${value.model_id ?? ""}::${value.stage}`
    : "";
  useEffect(() => {
    if (!value?.ml_backend_id || !value?.model_id) return;
    const key = `${value.ml_backend_id}::${value.model_id}`;
    if (!optionByKey.has(key)) return;
    if (modelKey && appliedSeedKeyRef.current === seedIdentity) return;
    appliedSeedKeyRef.current = seedIdentity;
    setModelKey(key);
    if (value.model_variants && Object.keys(value.model_variants).length > 0) {
      setVariantValue({ ...value.model_variants });
    } else {
      setVariantValue({});
    }
    if (kind === "stage") {
      setRoiPad(String(value.roi?.pad ?? 0.05));
      setWriteKeysSet(new Set(value.write?.keys ?? []));
      setLabel(value.label ?? "");
      setParentClassSet(new Set(value.parent_class_filter ?? []));
      setGeomWriteTarget(value.write?.target === "intermediate" ? "intermediate" : "geometry");
      setOnFailure(value.on_failure === "drop_box" ? "drop_box" : "keep_parent");
    } else {
      setSourceClassIdxSet(new Set((value.class_filter ?? []).map((n) => String(n))));
    }
  }, [modelKey, seedIdentity, value, optionByKey, kind]);

  const roleLabel =
    kind === "source"
      ? `源阶段 · ${sourceNodeShape(undefined, selectedOption?.model).role.label}`
      : `阶段 #${displayIndex} · 下游参数`;

  const modelSelectControl = (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={modelSelectId}>
        {kind === "source" ? "源阶段模型" : `阶段 ${displayIndex} 模型`}
      </label>
      <select
        id={modelSelectId}
        aria-describedby={modelHintId}
        className={styles.selectInput}
        value={modelKey}
        disabled={pool.length === 0}
        onChange={(e) => setModelKey(e.target.value)}
      >
        {modelKey && !pool.some((option) => option.key === modelKey) && (
          <option value={modelKey} disabled hidden>
            当前已选模型不可用
          </option>
        )}
        {pool.length === 0 ? (
          <option value="" disabled hidden>
            {isLoadingPool ? "正在加载全局推理实例…" : "暂无可用推理模型"}
          </option>
        ) : (
          <>
            <option value="" disabled hidden>
              请选择推理模型
            </option>
            {pool.map((opt) => (
              <option key={opt.key} value={opt.key} disabled={opt.disabled}>
                {opt.backendName} · {opt.model.display_name}
              </option>
            ))}
          </>
        )}
      </select>
      <span id={modelHintId} className={styles.mutedText}>
        {kind === "source"
          ? "从平台已注册推理实例中选择整图或序列源模型。"
          : "仅展示支持父框裁剪图（crop）或框提示（bbox）的非交互原子模型。"}
      </span>
    </div>
  );

  const variantControl =
    variantGroups.length > 0 ? (
      <div className={styles.field}>
        <span className={styles.fieldLabel}>模型变体配置</span>
        <VariantSelector
          supportedVariants={variantGroups}
          variantCombinations={selectedOption?.model.variant_combinations}
          defaults={defaultVariants}
          value={variantValue}
          onChange={setVariantValue}
        />
      </div>
    ) : (
      <div className={styles.field}>
        <span className={styles.fieldLabel}>模型变体配置</span>
        <span className={styles.mutedText}>
          {selectedOption
            ? "当前模型采用固定默认权重变体，无需额外切换。"
            : "选择模型后展示可选权重变体。"}
        </span>
      </div>
    );

  if (kind === "source") {
    const sourceClassControl = (
      <div className={styles.field}>
        <ChipMultiSelect
          label="原生类别白名单"
          options={sourceClassOptions}
          selected={sourceClassIdxSet}
          onChange={setSourceClassIdxSet}
          emptyHint={
            selectedOption
              ? "该模型为开集提示模型或尚未上报静态类别表，运行时按项目提示词或全类输出。"
              : "请先在左侧选择源阶段模型以查看原生类别。"
          }
        />
        <span className={styles.mutedText}>
          留空时保留模型输出的全部类别；选择后仅保留对应类别索引。
        </span>
      </div>
    );

    return (
      <div hidden={hidden} className="flex flex-col gap-3">
        {!hideHeader && (
          <div className={styles.stageCardHeader}>
            <strong className={styles.sectionTitle}>{roleLabel}</strong>
          </div>
        )}
        {warning && (
          <div className={styles.stageWarn} role="status">
            <Icon name="warning" size={12} />
            <span>{warning}</span>
          </div>
        )}
        {layoutMode === "three-col" ? (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-start">
            <div className="flex flex-col gap-3">
              <span className="text-xs font-medium text-muted-foreground">1. 模型服务与源模型</span>
              {modelSelectControl}
            </div>
            <div className="flex flex-col gap-3">
              <span className="text-xs font-medium text-muted-foreground">2. 权重变体与规格</span>
              {variantControl}
            </div>
            <div className="flex flex-col gap-3">
              <span className="text-xs font-medium text-muted-foreground">3. 原生类别筛选</span>
              {sourceClassControl}
            </div>
          </div>
        ) : (
          <>
            {modelSelectControl}
            {variantControl}
            {sourceClassControl}
          </>
        )}
      </div>
    );
  }

  const upstreamCol = (
    <div className="flex flex-col gap-3">
      {layoutMode === "three-col" && (
        <span className="text-xs font-medium text-muted-foreground">1. 上游承接与裁剪</span>
      )}
      {validParentOptions && validParentOptions.length > 1 && onReparentStage && parentSid && (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={parentSelectId}>
            挂载父阶段
          </label>
          <select
            id={parentSelectId}
            aria-describedby={parentHintId}
            className={styles.selectInput}
            value={parentSid}
            onChange={(e) => onReparentStage(e.target.value)}
          >
            {validParentOptions.map((opt) => (
              <option key={opt.sid} value={opt.sid}>
                {opt.label}
              </option>
            ))}
          </select>
          <span id={parentHintId} className={styles.mutedText}>
            调整本分支消费哪一上游几何阶段的检出框。
          </span>
        </div>
      )}

      <div className={styles.field}>
        <ChipMultiSelect
          label="父框类别筛选"
          options={parentClassChipOptions}
          selected={parentClassSet}
          onChange={setParentClassSet}
          createPlaceholder="输入或选择父框类名"
        />
        <span className={styles.mutedText}>
          留空时处理父阶段产出的全部框；填写后仅对匹配类名执行。
        </span>
      </div>

      {shape?.roiMode !== "geometry" && (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={padInputId}>
            ROI 外扩比例
          </label>
          <input
            id={padInputId}
            aria-describedby={padHintId}
            className={styles.textInput}
            type="number"
            min="0"
            max="0.5"
            step="0.01"
            value={roiPad}
            onChange={(e) => setRoiPad(e.target.value)}
          />
          <span id={padHintId} className={styles.mutedText}>
            裁剪父框时向四周外扩的比例（0 ~ 0.5）。
          </span>
        </div>
      )}
    </div>
  );

  const modelCol = (
    <div className="flex flex-col gap-3">
      {layoutMode === "three-col" && (
        <span className="text-xs font-medium text-muted-foreground">2. 下游模型与变体</span>
      )}
      {modelSelectControl}
      {shape && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>派生契约：</span>
          <Badge variant="accent">{shape.role}</Badge>
          <Badge variant="outline">
            {shape.roiMode === "crop" ? "父框裁剪图输入" : "整图框提示输入"}
          </Badge>
        </div>
      )}
      {variantControl}
    </div>
  );

  const writeCol = (
    <div className="flex flex-col gap-3">
      {layoutMode === "three-col" && (
        <span className="text-xs font-medium text-muted-foreground">3. 落库与异常策略</span>
      )}
      {shape && !shape.isAttributes ? (
        <div className={styles.field}>
          <span className={styles.fieldLabel}>几何产物落库</span>
          <SegmentedControl
            aria-label="几何产物落库方式"
            value={geomWriteTarget}
            onValueChange={(v) =>
              setGeomWriteTarget((v as "geometry" | "intermediate") || "geometry")
            }
          >
            <SegmentedControlItem value="geometry" className="h-(--sc-ctrl-h-sm)">
              独立几何落库
            </SegmentedControlItem>
            <SegmentedControlItem value="intermediate" className="h-(--sc-ctrl-h-sm)">
              仅作中间层
            </SegmentedControlItem>
          </SegmentedControl>
          <span className={styles.mutedText}>
            {geomWriteTarget === "intermediate"
              ? "中间层框仅作为第三层阶段的输入，本身不落入任务最终预测。"
              : "检出的子框或分割掩膜作为独立预测标注写入任务。"}
          </span>
        </div>
      ) : (
        <>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor={prefixInputId}>
              属性键前缀
            </label>
            <input
              id={prefixInputId}
              aria-describedby={prefixHintId}
              className={styles.textInput}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="例如 hat"
            />
            <span id={prefixHintId} className={styles.mutedText}>
              可选。填写后按前缀拼接写回键（如 <span className="font-mono">hat_color</span>）。
            </span>
          </div>

          <div className={styles.field}>
            <ChipMultiSelect
              label="写回属性键"
              options={writeKeyOptions}
              selected={writeKeysSet}
              onChange={setWriteKeysSet}
              createPlaceholder="输入或选择属性键"
              conflictKeys={conflictKeys}
            />
            <span className={styles.mutedText}>留空时写入下游模型返回的全部属性键。</span>
          </div>
        </>
      )}

      <div className={styles.field}>
        <span className={styles.fieldLabel}>未命中或失败处置</span>
        {allowDropBox ? (
          <>
            <SegmentedControl
              aria-label="未命中或失败处置"
              value={effectiveOnFailure}
              onValueChange={(v) =>
                setOnFailure((v as "keep_parent" | "drop_box") || "keep_parent")
              }
            >
              <SegmentedControlItem value="keep_parent" className="h-(--sc-ctrl-h-sm)">
                保留父框
              </SegmentedControlItem>
              <SegmentedControlItem value="drop_box" className="h-(--sc-ctrl-h-sm)">
                丢弃父框
              </SegmentedControlItem>
            </SegmentedControl>
            <span className={styles.mutedText}>
              {effectiveOnFailure === "drop_box"
                ? "本阶段未命中或推理失败时直接过滤掉对应源阶段父框。"
                : "即使本阶段未命中，仍保留源阶段检出的父框几何。"}
            </span>
          </>
        ) : (
          <span className={styles.mutedText}>
            第三层深层阶段固定保留父框（仅直接挂载在源阶段下的第二层阶段支持丢弃父框）。
          </span>
        )}
      </div>
    </div>
  );

  return (
    <div hidden={hidden} className="flex flex-col gap-3">
      {!hideHeader && (
        <div className={styles.stageCardHeader}>
          <strong className={styles.sectionTitle}>{roleLabel}</strong>
          {onRemove && (
            <span className={styles.stageHeaderRight}>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`移除阶段 ${displayIndex}`}
                onClick={onRemove}
                title="移除该阶段"
              >
                <Icon name="trash" size={11} />
              </Button>
            </span>
          )}
        </div>
      )}

      {warning && (
        <div className={styles.stageWarn} role="status">
          <Icon name="warning" size={12} />
          <span>{warning}</span>
        </div>
      )}

      {layoutMode === "three-col" ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-start">
          {upstreamCol}
          {modelCol}
          {writeCol}
        </div>
      ) : (
        <>
          {upstreamCol}
          {modelCol}
          {writeCol}
        </>
      )}
    </div>
  );
}
