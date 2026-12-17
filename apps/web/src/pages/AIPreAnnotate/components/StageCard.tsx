import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Badge } from "@/components/ui/Badge";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { hasInput, INPUT_BBOX_PROMPT_ID, INPUT_CROP_ID } from "@/api/capabilityInputs";
import { useCropRecognitionConfig, usePreannotateConfig } from "./usePreannotateConfig";
import { CatalogModelSelect } from "./CatalogModelSelect";
import { PreannotateConfigForm } from "./PreannotateConfigForm";
import { ChipMultiSelect } from "./ChipMultiSelect";
import type { PipelineStagePayload, PipelineStageStat } from "@/hooks/usePreannotation";
import { SOURCE_SID, classifyDownstream, type StageCaps } from "../utils/pipelineGraph";
import styles from "./ProjectDetailPanel.module.css";

const RUN_STATE_BADGE: Record<
  string,
  { variant: "outline" | "ai" | "success" | "danger"; label: string; dot?: boolean }
> = {
  pending: { variant: "outline", label: "待运行" },
  running: { variant: "ai", label: "运行中", dot: true },
  done: { variant: "success", label: "已完成" },
  failed: { variant: "danger", label: "失败" },
};

function cx(...names: Array<string | false | null | undefined>) {
  return names.filter(Boolean).join(" ");
}

interface Props {
  id: string;
  displayIndex: number;
  projectId: string;
  backends: Array<{ id: string; name: string }>;
  projectMlBackendId?: string | null;
  sourceBackendId: string | null;
  projectClasses: string[];
  parentClassOptions?: string[];
  projectAttributeKeys: string[];
  conflictKeys?: Set<string>;
  stat?: PipelineStageStat;
  runState?: "pending" | "running" | "done";
  hidden?: boolean;
  initialSeed?: PipelineStagePayload | null;
  parentSid?: string;
  validParentOptions?: Array<{ sid: string; label: string }>;
  onReparentStage?: (newParentSid: string) => void;
  layoutMode?: "stack" | "three-col";
  hideHeader?: boolean;
  onChange: (id: string, payload: PipelineStagePayload | null) => void;
  onCaps?: (id: string, caps: StageCaps | null) => void;
  onRemove: (id: string) => void;
}

export function StageCard({
  id,
  displayIndex,
  projectId,
  backends,
  projectMlBackendId,
  sourceBackendId,
  projectClasses,
  parentClassOptions,
  projectAttributeKeys,
  conflictKeys,
  stat,
  runState = "pending",
  hidden = false,
  initialSeed,
  parentSid,
  validParentOptions,
  onReparentStage,
  layoutMode = "stack",
  hideHeader = false,
  onChange,
  onCaps,
  onRemove,
}: Props) {
  const padInputId = useId();
  const padHintId = useId();
  const prefixInputId = useId();
  const prefixHintId = useId();
  const parentSelectId = useId();
  const parentHintId = useId();

  const [backendId, setBackendId] = useState<string | null>(() => {
    if (initialSeed?.ml_backend_id) return initialSeed.ml_backend_id;
    const other = backends.find((b) => b.id !== sourceBackendId);
    return (other ?? backends[0])?.id ?? null;
  });
  const cfg = usePreannotateConfig({ projectId, backendId, inputMode: "crop" });

  const [classFilter, setClassFilter] = useState<Set<string>>(
    () => new Set(initialSeed?.parent_class_filter ?? []),
  );
  const [pad, setPad] = useState(() => initialSeed?.roi?.pad ?? 0.05);
  const [writeKeys, setWriteKeys] = useState<Set<string>>(
    () => new Set(initialSeed?.write?.keys ?? []),
  );
  const [label, setLabel] = useState(() => initialSeed?.label ?? "");
  const [geomWriteTarget, setGeomWriteTarget] = useState<"geometry" | "intermediate">(() =>
    initialSeed?.write?.target === "intermediate" ? "intermediate" : "geometry",
  );
  const [onFailure, setOnFailure] = useState<"keep_parent" | "drop_box">(() =>
    initialSeed?.on_failure === "drop_box" ? "drop_box" : "keep_parent",
  );

  const backendAttrOptions = useMemo(() => {
    const models = cfg.capabilitiesQ.data?.models ?? [];
    const seen = new Map<string, string>();
    for (const m of models) {
      for (const a of m.output_attribute_schema ?? []) {
        if (a?.key && !seen.has(a.key)) seen.set(a.key, a.label || a.key);
      }
    }
    return Array.from(seen, ([value, label]) => ({ value, label }));
  }, [cfg.capabilitiesQ.data]);

  const attrKeyOptions =
    backendAttrOptions.length > 0
      ? backendAttrOptions
      : projectAttributeKeys.map((k) => ({ value: k, label: k }));

  const capabilitiesReady = !cfg.capabilitiesQ.isLoading && cfg.capabilitiesQ.data != null;
  const producesAttributes = useMemo(() => {
    const models = cfg.capabilitiesQ.data?.models ?? [];
    return models.some(
      (m) =>
        (m.output_attribute_schema?.length ?? 0) > 0 || (m.output_attribute_types?.length ?? 0) > 0,
    );
  }, [cfg.capabilitiesQ.data]);
  const showNoAttrWarning = backendId != null && capabilitiesReady && !producesAttributes;

  const downstreamModels = useMemo(() => {
    const models = cfg.capabilitiesQ.data?.models ?? [];
    return models.filter((m) => {
      if (m.composition === "composite" || m.is_interactive) return false;
      const prompts = m.supported_prompts ?? [];
      const requiresTextOnly = prompts.includes("text") && !prompts.includes("none");
      return (
        m.task === "classify" ||
        (m.task === "detect" && !requiresTextOnly) ||
        (m.task === "ocr" && hasInput(m.supported_inputs, INPUT_CROP_ID)) ||
        (m.task === "segment" && prompts.includes("bbox"))
      );
    });
  }, [cfg.capabilitiesQ.data]);

  const [selectedModelId, setSelectedModelId] = useState<string | null>(
    () => initialSeed?.model_id ?? null,
  );
  useEffect(() => {
    setSelectedModelId((prev) => {
      if (prev && downstreamModels.some((m) => m.id === prev)) return prev;
      if (initialSeed?.model_id && downstreamModels.some((m) => m.id === initialSeed.model_id)) {
        return initialSeed.model_id;
      }
      const classify = downstreamModels.find((m) => m.task === "classify");
      return classify?.id ?? downstreamModels[0]?.id ?? null;
    });
  }, [backendId, downstreamModels, initialSeed?.model_id]);
  const selectedModel = cfg.selectedCatalogId
    ? (cfg.geometricModel ?? null)
    : (downstreamModels.find((m) => m.id === selectedModelId) ?? null);

  const { isBoxSegGeometry, isCropDetectGeometry, isGeometryDownstream, isOcrRecognize } =
    classifyDownstream(selectedModel);

  const cropConfig = useCropRecognitionConfig(
    projectId,
    cfg.backendId,
    !isGeometryDownstream ? selectedModel : null,
  );

  const appliedSeedRef = useRef<string>("");
  const seedKey = initialSeed ? JSON.stringify(initialSeed) : "";
  useEffect(() => {
    if (!initialSeed || !seedKey || appliedSeedRef.current === seedKey) return;
    appliedSeedRef.current = seedKey;
    if (initialSeed.ml_backend_id) setBackendId(initialSeed.ml_backend_id);
    if (initialSeed.model_id === "project-release") {
      cfg.applyStageSeed(initialSeed);
    } else {
      cfg.setCatalogModel("");
      if (initialSeed.model_id) setSelectedModelId(initialSeed.model_id);
    }
    setClassFilter(new Set(initialSeed.parent_class_filter ?? []));
    setPad(initialSeed.roi?.pad ?? 0.05);
    setWriteKeys(new Set(initialSeed.write?.keys ?? []));
    setLabel(initialSeed.label ?? "");
    setGeomWriteTarget(initialSeed.write?.target === "intermediate" ? "intermediate" : "geometry");
    setOnFailure(initialSeed.on_failure === "drop_box" ? "drop_box" : "keep_parent");
    const mergedParams = {
      ...(initialSeed.params ?? {}),
      ...(initialSeed.model_variants ?? {}),
    };
    cfg.onParamsChange(mergedParams);
    cropConfig.onParamsChange(mergedParams);
    cfg.setSelectedClassIdx(new Set(initialSeed.class_filter ?? []));
  }, [initialSeed, seedKey, cfg, cropConfig]);

  const allowDropBox = !parentSid || parentSid === SOURCE_SID;
  const effectiveOnFailure = allowDropBox ? onFailure : "keep_parent";
  const stageArgs = !isGeometryDownstream
    ? cropConfig.buildArgs("skip_predicted")
    : cfg.configReady
      ? cfg.buildArgs("skip_predicted")
      : null;
  const stageArgsKey = JSON.stringify(stageArgs);
  const paramsKey = JSON.stringify(cfg.paramsValue);
  const variantSliceKey = JSON.stringify(cfg.currentVariantSlice);
  const payload = useMemo<Omit<PipelineStagePayload, "stage" | "parent_stage"> | null>(() => {
    const classArr = Array.from(classFilter);
    if (cfg.selectedCatalogId && !stageArgs) return null;
    if (isGeometryDownstream && cfg.backendId && selectedModel) {
      const axisKeys = new Set((selectedModel.supported_variants ?? []).map((g) => g.key));
      const variantSlice: Record<string, string> = {};
      for (const [k, v] of Object.entries(cfg.currentVariantSlice)) {
        if (axisKeys.has(k)) variantSlice[k] = v;
      }
      return {
        ml_backend_id: cfg.backendId,
        model_id:
          stageArgs?.model_id && cfg.selectedCatalogId ? stageArgs.model_id : selectedModel.id,
        task: selectedModel.task,
        model_variants: cfg.selectedCatalogId ? stageArgs?.model_variants : variantSlice,
        params: cfg.selectedCatalogId
          ? (stageArgs?.params ?? {})
          : Object.fromEntries(
              Object.entries(cfg.paramsValue).filter(
                ([key]) => key in (selectedModel.params?.properties ?? {}),
              ),
            ),
        ...(isCropDetectGeometry && cfg.selectedClassIdx.size
          ? { class_filter: [...cfg.selectedClassIdx].sort((a, b) => a - b) }
          : {}),
        parent_class_filter: classArr.length > 0 ? classArr : undefined,
        ...(effectiveOnFailure === "drop_box" ? { on_failure: "drop_box" as const } : {}),
        ...(isCropDetectGeometry
          ? {
              roi: { mode: "crop" as const, pad },
              input: { mode: "crop" as const },
              write: { target: geomWriteTarget },
            }
          : { roi: { mode: "geometry" as const, pad }, write: { target: geomWriteTarget } }),
      };
    }
    if (!stageArgs || (!selectedModel && stageArgs.task === "ocr")) return null;
    const keyArr = Array.from(writeKeys);
    const labelTrim = label.trim();
    const downstreamAxisKeys = new Set((selectedModel?.supported_variants ?? []).map((g) => g.key));
    const downstreamVariants: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.currentVariantSlice)) {
      if (downstreamAxisKeys.has(k)) downstreamVariants[k] = v;
    }
    return {
      ml_backend_id: stageArgs.ml_backend_id,
      model_id: selectedModel?.id ?? stageArgs.model_id,
      task: selectedModel?.task ?? stageArgs.task,
      model_variants: !isGeometryDownstream ? stageArgs.model_variants : downstreamVariants,
      params: stageArgs.params,
      parent_class_filter: classArr.length > 0 ? classArr : undefined,
      roi: { mode: "crop", pad },
      ...(effectiveOnFailure === "drop_box" ? { on_failure: "drop_box" as const } : {}),
      ...(labelTrim ? { label: labelTrim } : {}),
      write: {
        target: "attributes",
        ...(keyArr.length > 0 ? { keys: keyArr } : {}),
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    stageArgsKey,
    isGeometryDownstream,
    isCropDetectGeometry,
    isOcrRecognize,
    backendId,
    selectedModel?.id,
    variantSliceKey,
    cfg.selectedCatalogId,
    cfg.backendId,
    cfg.selectedClassIdx,
    paramsKey,
    classFilter,
    pad,
    writeKeys,
    label,
    geomWriteTarget,
    effectiveOnFailure,
  ]);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    onChangeRef.current(id, payload as PipelineStagePayload | null);
  }, [id, payload]);
  useEffect(() => {
    return () => onChangeRef.current(id, null);
  }, [id]);

  const selectedModelTypes = selectedModel?.output_attribute_types ?? [];
  const producesClass =
    selectedModelTypes.length > 0 ? selectedModelTypes.includes("class") : undefined;
  const showNoClassWarning =
    !isGeometryDownstream && !isOcrRecognize && capabilitiesReady && producesClass === false;
  const schemaKeySet = new Set(
    (selectedModel?.output_attribute_schema ?? [])
      .map((a) => a?.key)
      .filter((k): k is string => !!k),
  );
  const unknownWriteKeys =
    schemaKeySet.size > 0 ? Array.from(writeKeys).filter((k) => !schemaKeySet.has(k)) : [];

  const rpBatchable = selectedModel?.resource_profile?.batchable;
  const batchable = typeof rpBatchable === "boolean" ? rpBatchable : undefined;
  const showNotBatchableWarning = capabilitiesReady && batchable === false;

  const supportedInputs = selectedModel?.supported_inputs ?? [];
  const supportedInputsKey = supportedInputs.join(",");
  const outputClassesKey = JSON.stringify(
    (selectedModel?.classes ?? [])
      .filter((c) => !cfg.selectedClassIdx.size || cfg.selectedClassIdx.has(c.index))
      .map((c) => cfg.selectedCatalogEntry?.output_classes?.[c.index] ?? c.name),
  );
  const caps = useMemo<StageCaps>(
    () => ({
      hasCapabilities: capabilitiesReady,
      knownInputs: supportedInputs.length > 0,
      acceptsCrop: hasInput(supportedInputs, INPUT_CROP_ID),
      acceptsBboxPrompt: hasInput(supportedInputs, INPUT_BBOX_PROMPT_ID),
      producesAttributes,
      producesClass,
      batchable,
      outputClasses: JSON.parse(outputClassesKey) as string[],
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      supportedInputsKey,
      capabilitiesReady,
      producesAttributes,
      producesClass,
      batchable,
      outputClassesKey,
    ],
  );
  const onCapsRef = useRef(onCaps);
  onCapsRef.current = onCaps;
  useEffect(() => {
    onCapsRef.current?.(id, caps);
  }, [id, caps]);
  useEffect(() => {
    return () => onCapsRef.current?.(id, null);
  }, [id]);

  const badge = RUN_STATE_BADGE[runState] ?? RUN_STATE_BADGE.pending;
  const targeted = stat?.targeted ?? 0;
  const okPct = targeted > 0 ? ((stat?.ok ?? 0) / targeted) * 100 : 0;

  const upstreamColumn = (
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
            切换本阶段消费哪一上游几何阶段的检出框。
          </span>
        </div>
      )}

      <div className={styles.field}>
        <ChipMultiSelect
          label="父框类别筛选"
          options={(parentClassOptions?.length ? parentClassOptions : projectClasses).map((c) => ({
            value: c,
            label: c,
          }))}
          selected={classFilter}
          onChange={setClassFilter}
          createPlaceholder="搜索或添加类名"
        />
        <span className={styles.mutedText}>
          留空时处理父阶段产出的全部框；选择后仅对匹配类别执行。
        </span>
      </div>

      {!isBoxSegGeometry && (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor={padInputId}>
            ROI 外扩比例
          </label>
          <input
            id={padInputId}
            aria-describedby={padHintId}
            className={styles.textInput}
            type="number"
            min={0}
            max={0.5}
            step={0.01}
            value={pad}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (!Number.isNaN(v)) setPad(Math.min(0.5, Math.max(0, v)));
            }}
          />
          <span id={padHintId} className={styles.mutedText}>
            裁剪父框时向四周扩展的比例（0 ~ 0.5），适度留白有助于分类与文字识别。
          </span>
        </div>
      )}
    </div>
  );

  const modelColumn = (
    <div className="flex flex-col gap-3">
      {layoutMode === "three-col" && (
        <span className="text-xs font-medium text-muted-foreground">2. 下游模型与参数</span>
      )}
      {backends.length > 1 && (
        <label className={styles.field}>
          <span className={styles.fieldLabel}>模型服务</span>
          <select
            value={backendId ?? ""}
            onChange={(e) => {
              cfg.setCatalogModel?.("");
              setBackendId(e.target.value || null);
            }}
            className={styles.selectInput}
          >
            {backends.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      )}

      <CatalogModelSelect cfg={cfg} />
      {!cfg.selectedCatalogId && downstreamModels.length > 1 && (
        <label className={styles.field}>
          <span className={styles.fieldLabel}>下游模型</span>
          <select
            className={styles.selectInput}
            value={selectedModelId ?? ""}
            onChange={(e) => setSelectedModelId(e.target.value || null)}
          >
            {downstreamModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.display_name || m.id}
              </option>
            ))}
          </select>
        </label>
      )}

      {isCropDetectGeometry ? (
        <span className={styles.mutedText}>
          {selectedModel?.display_name || selectedModel?.id}
          ：在父框裁剪图上检测子目标并回映原图坐标。
        </span>
      ) : isBoxSegGeometry ? (
        <span className={styles.mutedText}>
          {selectedModel?.display_name || selectedModel?.id}：以父框作为几何提示生成分割掩膜。
        </span>
      ) : isOcrRecognize ? (
        <span className={styles.mutedText}>
          {selectedModel?.display_name || selectedModel?.id}：在父框裁剪图上识别文本并写回父框属性。
        </span>
      ) : (
        selectedModel && (
          <span className={styles.mutedText}>
            {selectedModel.display_name || selectedModel.id}：对父框裁剪图执行分类并写回属性。
          </span>
        )
      )}

      {!isGeometryDownstream && showNoAttrWarning && (
        <div className={styles.stageWarn} role="status">
          <Icon name="warning" size={12} />
          <span>
            该模型未声明输出属性，作下游分类只会重新检测、属性恒空。请改选会产属性的模型。
          </span>
        </div>
      )}

      {showNotBatchableWarning && (
        <div className={styles.stageWarn} role="status">
          <Icon name="warning" size={12} />
          <span>
            该模型为交互/有状态模型（batchable=false），不能用于批量预标流水线，运行将被端点拒绝。
          </span>
        </div>
      )}

      {showNoClassWarning && (
        <div className={styles.stageWarn} role="status">
          <Icon name="warning" size={12} />
          <span>
            该模型不产类别属性（output_attribute_types 不含
            class），作分类下游属性恒空，运行将被端点拒绝。
          </span>
        </div>
      )}

      <PreannotateConfigForm
        cfg={cfg}
        projectMlBackendId={projectMlBackendId}
        hideModelTaskSelector
        hidePrompt
        hideClassWhitelist={!isCropDetectGeometry}
        stageParameters={!isGeometryDownstream ? cropConfig : undefined}
      />
    </div>
  );

  const writeColumn = (
    <div className="flex flex-col gap-3">
      {layoutMode === "three-col" && (
        <span className="text-xs font-medium text-muted-foreground">3. 落库与异常策略</span>
      )}
      {isGeometryDownstream ? (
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
              ? "中间层框仅作为第三层阶段的裁剪输入，本身不写入任务预测结果。"
              : "检出的子框或分割掩膜作为独立预测标注写入当前任务。"}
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
              type="text"
              placeholder="例如 hat"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <span id={prefixHintId} className={styles.mutedText}>
              可选。填写后按前缀拼接属性键（如 <span className="font-mono">hat_color</span>
              ），避免多分支冲突。
            </span>
          </div>

          <div className={styles.field}>
            <ChipMultiSelect
              label="写回属性键"
              options={attrKeyOptions}
              selected={writeKeys}
              onChange={setWriteKeys}
              conflictKeys={conflictKeys}
              emptyHint="下游模型未声明输出属性，且项目无属性字段；留空时接收全部返回键。"
            />
            <span className={styles.mutedText}>
              留空时接收模型返回的全部属性键
              {backendAttrOptions.length === 0 && attrKeyOptions.length > 0
                ? "（当前候选来自项目属性定义）。"
                : "。"}
            </span>
            {unknownWriteKeys.length > 0 && (
              <div className={styles.stageWarn} role="status">
                <Icon name="warning" size={12} />
                <span>
                  属性键 {unknownWriteKeys.join("、")} 不在该模型声明的输出属性中，可能不会被产出。
                </span>
              </div>
            )}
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
                ? "当本阶段推理失败或未产出有效结果时，直接过滤掉对应源阶段父框。"
                : "即使本阶段未命中或报错，仍保留源阶段检出的父框几何。"}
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
    <section
      aria-label={`阶段 ${displayIndex}`}
      hidden={hidden}
      className={cx(
        layoutMode === "three-col" ? "flex flex-col gap-3" : styles.stageCard,
        hidden && styles.stageHidden,
      )}
    >
      {!hideHeader && (
        <div className={styles.stageCardHeader}>
          <span className={styles.stageRole}>
            <Icon name="brain" size={13} />
            <Badge variant="accent">
              {isCropDetectGeometry
                ? geomWriteTarget === "intermediate"
                  ? "中间检测"
                  : "检测"
                : isBoxSegGeometry
                  ? geomWriteTarget === "intermediate"
                    ? "中间分割"
                    : "分割"
                  : isOcrRecognize
                    ? "识别"
                    : "分类"}
            </Badge>
            <strong className={styles.sectionTitle}>阶段 {displayIndex}</strong>
          </span>
          <span className={styles.stageHeaderRight}>
            <Badge variant={badge.variant} dot={badge.dot}>
              {badge.label}
            </Badge>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`移除阶段 ${displayIndex}`}
              onClick={() => onRemove(id)}
              title="移除该阶段"
            >
              <Icon name="trash" size={11} />
            </Button>
          </span>
        </div>
      )}

      {stat && (
        <div className={styles.stageRun}>
          <ProgressBar value={okPct} />
          <div className={styles.stageCounts}>
            <span className={styles.stageCount}>
              <span className={styles.stageCountLabel}>目标</span>
              <span className={styles.stageCountValue}>{targeted}</span>
            </span>
            <span className={styles.stageCount}>
              <span className={styles.stageCountLabel}>成功</span>
              <span className="text-status-positive">{stat.ok ?? 0}</span>
            </span>
            {(stat.failed ?? 0) > 0 && (
              <span className={styles.stageCount}>
                <span className={styles.stageCountLabel}>失败</span>
                <span className="text-status-caution">{stat.failed}</span>
              </span>
            )}
            {(stat.skipped_geometry ?? 0) > 0 && (
              <span className={cx(styles.stageCount, styles.mutedText)}>
                <span className={styles.stageCountLabel}>几何跳过</span>
                <span>{stat.skipped_geometry}</span>
              </span>
            )}
          </div>
        </div>
      )}

      {layoutMode === "three-col" ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-start">
          {upstreamColumn}
          {modelColumn}
          {writeColumn}
        </div>
      ) : (
        <>
          {upstreamColumn}
          {modelColumn}
          {writeColumn}
        </>
      )}
    </section>
  );
}
