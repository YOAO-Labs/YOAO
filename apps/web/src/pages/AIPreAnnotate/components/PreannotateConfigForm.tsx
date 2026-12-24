import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { useId, useMemo } from "react";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { CatalogModelSelect } from "./CatalogModelSelect";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { VariantSelector } from "@/components/ml/VariantSelector";
import { type TextOutputMode } from "@/hooks/usePreannotation";
import { SchemaForm } from "@/pages/Workbench/components/SchemaForm";
import { useCapabilityValidation } from "@/pages/Workbench/state/useCapabilityValidation";
import { ClassWhitelistRow } from "./ClassWhitelistRow";
import type { ClassMatchEntry } from "./PreannotateClassMappingSummary";
import { PresetRow } from "./PresetRow";
import type { PreannotateConfig, useCropRecognitionConfig } from "./usePreannotateConfig";
import styles from "./ProjectDetailPanel.module.css";

const ALL_OUTPUT_MODES: readonly TextOutputMode[] = ["box", "mask", "both"];
const OUTPUT_MODE_LABELS: Record<TextOutputMode, string> = {
  box: "矩形框",
  mask: "掩膜",
  both: "全部",
};

const GEOMETRIC_TASK_LABELS: Record<string, string> = {
  detect: "检测（框）",
  segment: "分割（掩膜）",
  pose: "关键点",
  obb: "朝向框",
};

function cx(...names: Array<string | false | null | undefined>) {
  return names.filter(Boolean).join(" ");
}

export type PreannotateConfigFormLayout = "stack" | "workspace";

interface Props {
  cfg: PreannotateConfig;
  backends?: Array<{ id: string; name: string }>;
  selectedBackendId?: string | null;
  onSelectBackend?: (id: string | null) => void;
  projectMlBackendId?: string | null;
  backendSelectorLabel?: string;
  hideBackendSelector?: boolean;
  promptScope?: "batch" | "image" | "frame";
  hideModelTaskSelector?: boolean;
  hideClassWhitelist?: boolean;
  hidePrompt?: boolean;
  hideSourceWarnings?: boolean;
  stageParameters?: ReturnType<typeof useCropRecognitionConfig>;
  layout?: PreannotateConfigFormLayout;
  classMatchByIndex?: ReadonlyMap<number, ClassMatchEntry>;
}

export function PreannotateConfigForm({
  cfg,
  backends,
  selectedBackendId,
  onSelectBackend,
  projectMlBackendId,
  backendSelectorLabel = "模型服务",
  hideBackendSelector = false,
  promptScope = "batch",
  hideModelTaskSelector = false,
  hideClassWhitelist = false,
  hidePrompt = false,
  hideSourceWarnings = false,
  stageParameters,
  layout = "stack",
  classMatchByIndex,
}: Props) {
  const isWorkspace = layout === "workspace";
  const backendSelectId = useId();
  const taskModelSelectId = useId();
  const promptId = useId();
  const parameters = stageParameters ?? cfg;
  const docMode = !!stageParameters || cfg.isDocMode;
  const geometric = !stageParameters && cfg.isGeometricBackend;
  const hasIncompatibleSource =
    !stageParameters &&
    !cfg.selectedCatalogId &&
    Boolean(cfg.noTrackerWarning || cfg.classifyOnlyWarning);
  const taskModels = cfg.selectableModels;
  const taskModel =
    cfg.selectableModels?.find((m) => m.id === cfg.selectedModelId) ?? cfg.selectableModels?.[0];
  const setTaskModelId = cfg.selectTaskModel;
  const taskModelLabel = (m: { id: string; task?: string; display_name?: string }) =>
    m.display_name || GEOMETRIC_TASK_LABELS[m.task ?? ""] || m.task || m.id;

  const capabilityWarnings = useCapabilityValidation({
    activeModel: stageParameters || hasIncompatibleSource ? undefined : cfg.activeCapabilityModel,
    enabledToolUnits: cfg.enabledToolUnits ?? null,
    toolBindings: cfg.toolBindings,
  });

  const classOverlap = useMemo(() => {
    if (!geometric || stageParameters) return null;
    const modelClasses = cfg.geometricModel?.classes ?? [];
    const projectClasses = cfg.projectClassNames ?? [];
    if (modelClasses.length === 0 || projectClasses.length === 0) return null;
    const projectSet = new Set(projectClasses.map((c) => c.trim().toLowerCase()));
    const activeIndices = cfg.selectedClassIdx;
    const effective =
      activeIndices.size > 0
        ? modelClasses.filter((c) => activeIndices.has(c.index))
        : modelClasses;
    let matched = 0;
    for (const c of effective) {
      const effectiveName = cfg.selectedCatalogEntry?.output_classes?.[c.index] ?? c.name;
      if (effectiveName && projectSet.has(effectiveName.trim().toLowerCase())) {
        matched += 1;
      }
    }
    return { total: effective.length, matched, projectTotal: projectClasses.length };
  }, [
    geometric,
    stageParameters,
    cfg.geometricModel?.classes,
    cfg.projectClassNames,
    cfg.selectedClassIdx,
    cfg.selectedCatalogEntry?.output_classes,
  ]);

  const fallbackThresholdText = useMemo(() => {
    if (stageParameters || parameters.hasNonVariantParams) return null;
    const parts: string[] = [];
    if (cfg.fallbackThresholds?.boxThreshold != null) {
      parts.push(`框阈值 ${cfg.fallbackThresholds.boxThreshold}`);
    }
    if (!geometric && !docMode && cfg.fallbackThresholds?.textThreshold != null) {
      parts.push(`文本阈值 ${cfg.fallbackThresholds.textThreshold}`);
    }
    return parts.length > 0
      ? `未声明模型专属阈值时自动沿用项目级默认（${parts.join(" · ")}）。`
      : null;
  }, [stageParameters, parameters.hasNonVariantParams, cfg.fallbackThresholds, geometric, docMode]);
  const showBackendSelector = Boolean(
    !hideBackendSelector && backends && backends.length > 1 && onSelectBackend,
  );
  const showCatalogSelector = !hideModelTaskSelector && !cfg.isVideoProject;
  const showTaskModelSelector = Boolean(
    cfg.backendId &&
    !hideModelTaskSelector &&
    !cfg.selectedCatalogId &&
    !hasIncompatibleSource &&
    (taskModels.length > 1 || taskModel),
  );
  const topSelectorCount =
    Number(showBackendSelector) + Number(showCatalogSelector) + Number(showTaskModelSelector);
  const paramsHintText = stageParameters
    ? "仅用于当前识别阶段。"
    : (fallbackThresholdText ?? "按模型服务保存，覆盖项目默认值。");
  const promptHintText =
    promptScope === "frame"
      ? "仅对当前帧运行单帧检测，以逗号分隔。"
      : promptScope === "image"
        ? "仅对当前图片运行检测，以逗号分隔。"
        : "同一段文本应用到所有选中批次，以逗号分隔。";

  const backendSelectorNode = showBackendSelector && backends && onSelectBackend && (
    <div className={styles.field}>
      <div className={styles.fieldHeader}>
        <label className={styles.fieldLabel} htmlFor={backendSelectId}>
          {backendSelectorLabel}
        </label>
      </div>
      <NativeSelect
        id={backendSelectId}
        size="sm"
        wrapperClassName="w-full"
        value={selectedBackendId ?? ""}
        onChange={(e) => {
          cfg.setCatalogModel?.("");
          onSelectBackend(e.target.value || null);
        }}
      >
        {!selectedBackendId && <option value="" disabled hidden />}
        {backends.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </NativeSelect>
      {selectedBackendId && selectedBackendId === projectMlBackendId && (
        <span className={styles.mutedText}>当前选用项目默认主服务。</span>
      )}
    </div>
  );

  const catalogSelectorNode = showCatalogSelector ? <CatalogModelSelect cfg={cfg} /> : null;

  const taskModelSelectorNode = !showTaskModelSelector ? null : taskModels.length > 1 ? (
    <div className={styles.field}>
      <div className={styles.fieldHeader}>
        <label className={styles.fieldLabel} htmlFor={taskModelSelectId}>
          模型任务
        </label>
      </div>
      <NativeSelect
        id={taskModelSelectId}
        size="sm"
        wrapperClassName="w-full"
        value={taskModel?.id ?? ""}
        onChange={(e) => setTaskModelId(e.target.value)}
      >
        {taskModels.map((m) => (
          <option key={m.id} value={m.id}>
            {taskModelLabel(m)}
          </option>
        ))}
      </NativeSelect>
    </div>
  ) : taskModel ? (
    <div className={styles.field}>
      <div className={styles.fieldHeader}>
        <span className={styles.fieldLabel}>当前模型</span>
      </div>
      <span className={styles.readonlyValue}>{taskModelLabel(taskModel)}</span>
    </div>
  ) : null;

  return (
    <div className={cx(styles.formStack, isWorkspace && styles.formStackWorkspace)}>
      {isWorkspace ? (
        topSelectorCount > 0 && (
          <div
            className={
              topSelectorCount >= 3
                ? "grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
                : "grid grid-cols-1 gap-3 sm:grid-cols-2"
            }
          >
            {backendSelectorNode}
            {catalogSelectorNode}
            {taskModelSelectorNode}
          </div>
        )
      ) : (
        <>
          {backendSelectorNode}
          {catalogSelectorNode}
        </>
      )}

      {!cfg.backendId ? (
        <div className={cx(styles.field, styles.docHint)}>
          <Icon name="info" size={12} />
          <span>
            {backends && backends.length > 1
              ? "请先在上方选择模型服务，再配置预标参数。"
              : "该项目尚未接入模型服务，请先在项目设置中接入模型服务后再配置预标参数。"}
          </span>
        </div>
      ) : (
        <>
          {!isWorkspace && taskModelSelectorNode}

          {!stageParameters && !hideSourceWarnings && cfg.sourceBatchableWarning && (
            <div className={styles.stageWarn} role="status">
              <Icon name="warning" size={12} />
              <span>{cfg.sourceBatchableWarning}，运行将被端点拒绝。</span>
            </div>
          )}

          {!stageParameters && !hideSourceWarnings && cfg.classifyOnlyWarning && (
            <div className={styles.stageWarn} role="status">
              <Icon name="warning" size={12} />
              <span>{cfg.classifyOnlyWarning}</span>
            </div>
          )}

          {!stageParameters && !hideSourceWarnings && cfg.noTrackerWarning && (
            <div className={styles.stageWarn} role="status">
              <Icon name="warning" size={12} />
              <span>{cfg.noTrackerWarning}</span>
            </div>
          )}

          {!hasIncompatibleSource && (
            <>
              {!stageParameters &&
                capabilityWarnings.map((w) => (
                  <div key={w.key} className={styles.stageWarn} role="status">
                    <Icon name="warning" size={12} />
                    <span className="flex-1">{w.message}</span>
                    {w.fillable && cfg.fillProjectAttributeField && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={cfg.fillingAttribute}
                        onClick={() => cfg.fillProjectAttributeField(w.fillable!)}
                      >
                        一键补全
                      </Button>
                    )}
                  </div>
                ))}

              {geometric && !hideClassWhitelist && (
                <>
                  <ClassWhitelistRow
                    classes={cfg.geometricModel?.classes}
                    selected={cfg.selectedClassIdx}
                    onChange={cfg.setSelectedClassIdx}
                    onWarm={cfg.selectedCatalogId ? undefined : () => cfg.warmMut.mutate()}
                    warming={cfg.warmMut.isPending}
                    matchByIndex={classMatchByIndex}
                    collapsible={isWorkspace}
                  />
                  {!isWorkspace && classOverlap && (
                    <p
                      className={
                        classOverlap.matched === 0
                          ? "text-xs text-status-caution tabular-nums"
                          : "text-xs text-muted-foreground tabular-nums"
                      }
                    >
                      模型候选 {classOverlap.total} 类，其中 {classOverlap.matched} 类与当前项目（共{" "}
                      {classOverlap.projectTotal} 类）同名匹配
                      {classOverlap.matched === 0
                        ? "；未匹配类别在入库时可能需在工作台改类。"
                        : "。"}
                    </p>
                  )}
                </>
              )}

              {docMode && !stageParameters && (
                <div className={cx(styles.field, styles.docHint)}>
                  <Icon name="info" size={12} />
                  <span>
                    {cfg.taskType === "ocr" ? "OCR 文字识别" : "文档版面"}
                    ：识别文本将写入 annotation 属性；若项目未配置 text 属性，文本不会入库。
                  </span>
                </div>
              )}

              {!docMode && !geometric && !hidePrompt && (
                <div className={styles.field}>
                  <div className={styles.fieldHeader}>
                    <label
                      id={`${promptId}-label`}
                      htmlFor={promptId}
                      className={styles.fieldLabel}
                    >
                      提示词
                    </label>
                    <InfoHint
                      kind="help"
                      label="提示词说明"
                      content={promptHintText}
                      className="size-5"
                    />
                  </div>
                  {cfg.aliases.length > 0 && (
                    <ScrollArea className={styles.aliasList}>
                      {cfg.aliases.map((a) => {
                        const isActive = cfg.promptTokenSet.has(a.alias.toLowerCase());
                        return (
                          <button
                            key={a.name}
                            type="button"
                            onClick={() => cfg.toggleAlias(a.alias)}
                            className={cx(styles.aliasChip, isActive && styles.aliasChipActive)}
                            title={`${isActive ? "移除" : "添加"} 类别「${a.name}」的别名${a.count > 0 ? ` · 历史 ${a.count} 次` : ""}`}
                          >
                            <span>
                              {isActive ? "✓ " : ""}
                              {a.alias}
                            </span>
                            <span className={styles.aliasName}>({a.name})</span>
                            {a.count > 0 && <span className={styles.aliasCount}>×{a.count}</span>}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() => cfg.setPrompt(cfg.aliases.map((x) => x.alias).join(", "))}
                        className={styles.refillButton}
                        title="按频率重新填入所有别名"
                      >
                        重填
                      </button>
                    </ScrollArea>
                  )}
                  <textarea
                    id={promptId}
                    aria-labelledby={`${promptId}-label`}
                    rows={2}
                    value={cfg.prompt}
                    onChange={(e) => cfg.setPrompt(e.target.value)}
                    placeholder="例：car, person, traffic light"
                    className={styles.promptInput}
                  />
                </div>
              )}

              <div className={styles.paramsGroup} role="group" aria-label="推理参数">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className={styles.fieldHeader}>
                    <span className={styles.paramsGroupTitle}>推理参数</span>
                    <InfoHint
                      kind="help"
                      label="推理参数说明"
                      content={paramsHintText}
                      className="size-5"
                    />
                  </div>
                  {isWorkspace && (
                    <PresetRow
                      variant="header-inline"
                      presets={parameters.presets}
                      onApply={(p) => parameters.applyPreset(p.values)}
                      onSave={(name) => parameters.savePreset(name, parameters.paramsValue)}
                      onRemove={parameters.removePreset}
                    />
                  )}
                </div>
                {!cfg.selectedCatalogId && !docMode && cfg.setupQ.isLoading ? (
                  <div className={styles.mutedText}>加载参数…</div>
                ) : !cfg.selectedCatalogId && !docMode && cfg.setupQ.isError ? (
                  <div className={styles.mutedText}>
                    无法获取模型服务参数，运行时使用项目级阈值。
                  </div>
                ) : docMode && !parameters.hasAnyParams && !parameters.variantGroups?.length ? (
                  <div className={styles.mutedText}>该任务无可调参数。</div>
                ) : (
                  <div className={styles.backendParamsStack}>
                    <VariantSelector
                      schema={parameters.paramsSchema}
                      supportedVariants={parameters.variantGroups}
                      variantCombinations={parameters.variantCombinations}
                      defaults={parameters.variantDefaults}
                      value={parameters.paramsValue}
                      onChange={parameters.onVariantOrParamsChange}
                      presentation={isWorkspace ? "cards" : "select"}
                    />
                    {(parameters.hasNonVariantParams ||
                      (!parameters.hasAnyParams && !parameters.variantGroups?.length)) && (
                      <SchemaForm
                        schema={parameters.paramsSchema}
                        value={parameters.paramsValue}
                        onChange={parameters.onParamsChange}
                        columns={isWorkspace ? "auto" : 1}
                      />
                    )}
                  </div>
                )}
              </div>

              {!isWorkspace && (
                <PresetRow
                  presets={parameters.presets}
                  onApply={(p) => parameters.applyPreset(p.values)}
                  onSave={(name) => parameters.savePreset(name, parameters.paramsValue)}
                  onRemove={parameters.removePreset}
                />
              )}

              {!stageParameters &&
                (cfg.isTextPath
                  ? cfg.textOutputOptions.length > 1 && (
                      <div className={styles.field}>
                        <div className={styles.fieldHeader}>
                          <span className={styles.fieldLabel}>输出形态</span>
                        </div>
                        <SegmentedControl
                          aria-label="输出形态"
                          value={cfg.outputMode}
                          onValueChange={(next) => cfg.setOutputMode(next as TextOutputMode)}
                        >
                          {cfg.textOutputOptions.map((mode) => (
                            <SegmentedControlItem key={mode} value={mode}>
                              {OUTPUT_MODE_LABELS[mode]}
                            </SegmentedControlItem>
                          ))}
                        </SegmentedControl>
                      </div>
                    )
                  : cfg.panelShape.showOutputMode && (
                      <div className={styles.field}>
                        <div className={styles.fieldHeader}>
                          <span className={styles.fieldLabel}>输出形态</span>
                        </div>
                        <SegmentedControl
                          aria-label="输出形态"
                          value={cfg.outputMode}
                          onValueChange={(next) => cfg.setOutputMode(next as TextOutputMode)}
                        >
                          {ALL_OUTPUT_MODES.map((mode) => (
                            <SegmentedControlItem key={mode} value={mode}>
                              {OUTPUT_MODE_LABELS[mode]}
                            </SegmentedControlItem>
                          ))}
                        </SegmentedControl>
                      </div>
                    ))}
            </>
          )}
        </>
      )}
    </div>
  );
}
