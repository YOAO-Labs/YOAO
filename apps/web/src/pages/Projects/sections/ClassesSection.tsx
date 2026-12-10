import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { ChevronDown, Download, Sparkles, Upload } from "lucide-react";
import { useCapabilityInstances } from "@/api/mlCapabilities";
import { projectsApi, type AttributeField, type ProjectResponse } from "@/api/projects";
import { PageSection } from "@/components/layout/PageSection";
import { Button } from "@/components/shadcn/ui/button";
import { Switch as ShadcnSwitch } from "@/components/shadcn/ui/switch";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { confirmDialog } from "@/components/ui/decisionDialog";
import {
  dataTypeFromLegacy,
  getToolUnitGroup,
  type ProjectDataType,
  type ToolUnitId,
} from "@/constants/toolUnits";
import { useRenameClass, useUpdateProject } from "@/hooks/useProjects";
import { useUnsavedSettingsGuard } from "@/hooks/useUnsavedSettingsGuard";
import { useUnsavedWarning } from "@/hooks/useUnsavedWarning";
import { cn } from "@/lib/utils";
import { classColorForCanvas } from "@/pages/Workbench/stage/colors";
import type { KeypointSchema } from "@/types";
import { AttributeSchemaEditor, validateAttributeFields } from "./AttributeSchemaEditor";
import { ClassEditor, type ClassRow, type ClassRowEditPayload } from "./ClassEditor";
import { KeypointSchemaEditor } from "./KeypointSchemaEditor";
import {
  PrefillFromBackendDialog,
  itemToField,
  type PrefillPicked,
} from "./PrefillFromBackendDialog";
import { ToolUnitTabs } from "./ToolUnitTabs";
import { resolveClassVisual, type ClassRefLite } from "./resolveClassVisual";
import {
  FORM_HINT_CLASS,
  FORM_LABEL_CLASS,
  SettingsSaveBar,
  type SaveBarStatus,
} from "./settingsPrimitives";
import {
  applyClassRenameToBindings,
  unitBindingsToPayload,
  useProjectToolBindings,
} from "./useProjectToolBindings";

type VideoModeOption = "both" | "box" | "track";

function videoModesToOption(modes: { box: boolean; track: boolean }): VideoModeOption {
  if (modes.box && modes.track) return "both";
  return modes.track ? "track" : "box";
}

function optionToVideoModes(option: VideoModeOption): { box: boolean; track: boolean } {
  if (option === "both") return { box: true, track: true };
  if (option === "box") return { box: true, track: false };
  return { box: false, track: true };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isValidAttributeField(v: unknown): v is AttributeField {
  return (
    isRecord(v) &&
    typeof v.key === "string" &&
    typeof v.label === "string" &&
    ["text", "number", "boolean", "select", "multiselect", "range"].some((t) => t === v.type) &&
    (v.options == null ||
      (Array.isArray(v.options) &&
        v.options.every(
          (o: unknown) => isRecord(o) && typeof o.value === "string" && typeof o.label === "string",
        ))) &&
    (v.applies_to == null ||
      v.applies_to === "*" ||
      (Array.isArray(v.applies_to) && v.applies_to.every((s: unknown) => typeof s === "string"))) &&
    [v.min, v.max].every((n) => n == null || typeof n === "number") &&
    [v.mutable, v.required, v.style_occluded].every((b) => b == null || typeof b === "boolean") &&
    [v.regex, v.description, v.hotkey].every((s) => s == null || typeof s === "string") &&
    (v.visible_if == null || (isRecord(v.visible_if) && typeof v.visible_if.key === "string"))
  );
}

export function ClassesSection({ project }: { project: ProjectResponse }) {
  const enableSwitchId = useId();
  const pushToast = useToastStore((s) => s.push);
  const update = useUpdateProject(project.id);
  const rename = useRenameClass(project.id);
  const {
    bindings,
    setBindings,
    activeUnit,
    setActiveUnit,
    dirty,
    initial,
    discardDraft,
    markSaved,
    applyConfirmedRename,
  } = useProjectToolBindings(project);

  const dataType = projectDataType(project);
  const isVideoGeoUnit =
    dataType === "video" &&
    (activeUnit === "bbox" || activeUnit === "region" || activeUnit === "polyline");

  const [prefillOpen, setPrefillOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [classesOpen, setClassesOpen] = useState(true);
  const [attributesOpen, setAttributesOpen] = useState(true);
  const [saveError, setSaveError] = useState("");
  const [didSave, setDidSave] = useState(false);

  useUnsavedWarning(dirty);
  useUnsavedSettingsGuard(dirty, "类别与属性有未保存修改，确定离开吗？");

  const activeBinding = bindings[activeUnit];
  const unitLabel = getToolUnitGroup(activeUnit)?.label ?? activeUnit;
  const persistedNames = useMemo(
    () => new Set((initial[activeUnit]?.classRows ?? []).map((r) => r.name)),
    [initial, activeUnit],
  );

  const { data: capInstances } = useCapabilityInstances();
  const recommendedAttrFields = useMemo(() => {
    const LANDING = new Set(["text", "language", "orientation"]);
    const byKey = new Map<string, AttributeField>();
    for (const inst of capInstances?.instances ?? []) {
      for (const m of inst.models) {
        for (const item of m.output_attribute_schema ?? []) {
          if (LANDING.has(item.key) && !byKey.has(item.key)) byKey.set(item.key, itemToField(item));
        }
      }
    }
    const existing = new Set(
      (activeBinding?.attributeFields ?? []).map((f) => f.key).filter(Boolean),
    );
    return [...byKey.values()].filter((f) => !existing.has(f.key));
  }, [capInstances, activeBinding]);

  const linkTargets = useMemo(
    () =>
      (Object.keys(bindings) as ToolUnitId[])
        .filter(
          (u) =>
            u !== activeUnit && bindings[u]?.enabled && (bindings[u]?.classRows.length ?? 0) > 0,
        )
        .map((u) => ({
          unitId: u,
          unitLabel: getToolUnitGroup(u)?.label ?? u,
          classRows: bindings[u]!.classRows,
        })),
    [bindings, activeUnit],
  );

  const resolveLinked = (ref: ClassRefLite) => resolveClassVisual(bindings, { aliasTo: ref });

  const patchUnit = (
    unit: ToolUnitId,
    changes: Partial<{
      enabled: boolean;
      classRows: ClassRow[];
      attributeFields: AttributeField[];
      keypointSchema: KeypointSchema | null;
      videoModes: { box: boolean; track: boolean } | null;
    }>,
  ) => {
    setBindings((b) => ({
      ...b,
      [unit]: {
        enabled: b[unit]?.enabled ?? true,
        classRows: b[unit]?.classRows ?? [],
        attributeFields: b[unit]?.attributeFields ?? [],
        keypointSchema: b[unit]?.keypointSchema ?? null,
        videoModes: b[unit]?.videoModes ?? null,
        ...changes,
      },
    }));
    setSaveError("");
    setDidSave(false);
    if (update.isError) update.reset();
  };

  const onLink = (rowName: string, ref: ClassRefLite | null) => {
    patchUnit(activeUnit, {
      classRows: (activeBinding?.classRows ?? []).map((r) =>
        r.name === rowName ? { ...r, aliasTo: ref ?? undefined } : r,
      ),
    });
  };

  const handleSaveClassRow = async (
    index: number,
    payload: ClassRowEditPayload,
  ): Promise<boolean> => {
    const current = activeBinding?.classRows[index];
    if (!current) return false;
    const from = current.name;
    const to = payload.name;

    if (from === to) {
      patchUnit(activeUnit, {
        classRows: (activeBinding?.classRows ?? []).map((r, idx) =>
          idx === index
            ? { ...r, color: payload.color, alias: payload.alias, aliasTo: payload.aliasTo }
            : r,
        ),
      });
      return true;
    }

    const isPersisted = persistedNames.has(from);
    if (!isPersisted) {
      const localIds = new Set<string>([activeUnit]);
      setBindings((prev) => {
        const renamed = applyClassRenameToBindings(prev, localIds, from, to);
        const cur = renamed[activeUnit];
        if (!cur) return renamed;
        return {
          ...renamed,
          [activeUnit]: {
            ...cur,
            classRows: cur.classRows.map((r, idx) =>
              idx === index
                ? { ...r, color: payload.color, alias: payload.alias, aliasTo: payload.aliasTo }
                : r,
            ),
          },
        };
      });
      setSaveError("");
      setDidSave(false);
      return true;
    }

    const ids = new Set<string>([activeUnit]);
    if (payload.syncAllUnits) {
      for (const target of linkTargets) {
        if (target.classRows.some((r) => r.name === from)) ids.add(target.unitId);
      }
    }

    const confirmed = await confirmDialog({
      title: `重命名「${from}」为「${to}」？`,
      description: payload.syncAllUnits
        ? `将立即同步更新 ${ids.size} 个启用工具单位的同名类别及历史标注。放弃其他草稿不会撤销此次迁移。`
        : `将立即迁移「${unitLabel}」中的历史标注。放弃其他草稿不会撤销此次迁移。`,
      confirmLabel: "确认重命名并迁移",
    });
    if (!confirmed) return false;

    try {
      await rename.mutateAsync({
        old_name: from,
        new_name: to,
        tool_unit_id: payload.syncAllUnits ? undefined : activeUnit,
      });
      applyConfirmedRename(ids, from, to);
      setBindings((prev) => {
        const cur = prev[activeUnit];
        if (!cur) return prev;
        return {
          ...prev,
          [activeUnit]: {
            ...cur,
            classRows: cur.classRows.map((r, idx) =>
              idx === index
                ? { ...r, color: payload.color, alias: payload.alias, aliasTo: payload.aliasTo }
                : r,
            ),
          },
        };
      });
      pushToast({
        msg: `已重命名「${from}」→「${to}」`,
        sub: payload.syncAllUnits
          ? "已同步所有启用工具单位的同名类别与历史标注"
          : `已同步迁移「${unitLabel}」历史标注`,
        kind: "success",
      });
      return true;
    } catch (err) {
      pushToast({
        msg: "重命名失败",
        sub: (err as Error).message,
        kind: "error",
      });
      return false;
    }
  };

  const confirmClassDelete = async (row: ClassRow) => {
    if (!persistedNames.has(row.name)) return true;
    try {
      const usage = await projectsApi.classUsage(project.id);
      const count = usage.classes[row.name] ?? 0;
      return await confirmDialog({
        tone: "danger",
        title: `删除类别「${row.name}」`,
        description:
          count > 0
            ? "删除后引用该类别的标注将变为孤儿；暂不影响标注数据，加回同名类别即可恢复。"
            : "该类别暂无标注引用，可放心删除。",
        details: count > 0 ? `已被 ${count} 条标注使用` : undefined,
        confirmLabel: "删除",
      });
    } catch (err) {
      pushToast({
        msg: "删除前用量统计失败",
        sub: (err as Error).message,
        kind: "error",
      });
      return false;
    }
  };

  const confirmAttributeDelete = async (field: AttributeField) => {
    const key = field.key.trim();
    if (!key) return true;
    const isPersistedAttr = (initial[activeUnit]?.attributeFields ?? []).some((f) => f.key === key);
    if (!isPersistedAttr) return true;
    try {
      const usage = await projectsApi.classUsage(project.id);
      const count = usage.attributes[key] ?? 0;
      return await confirmDialog({
        tone: "danger",
        title: `删除属性「${field.label || key}」`,
        description:
          count > 0
            ? "删除后引用该属性的标注值将变为孤儿；暂不影响标注数据，加回相同字段标识即可恢复。"
            : "该属性暂无标注引用，可放心删除。",
        details: count > 0 ? `已被 ${count} 条标注使用` : undefined,
        confirmLabel: "删除",
      });
    } catch (err) {
      pushToast({
        msg: "删除前用量统计失败",
        sub: (err as Error).message,
        kind: "error",
      });
      return false;
    }
  };

  const onSave = () => {
    for (const k of Object.keys(bindings) as ToolUnitId[]) {
      const ub = bindings[k];
      if (!ub) continue;
      const willPersist =
        ub.enabled ||
        ub.classRows.length > 0 ||
        ub.attributeFields.length > 0 ||
        !!ub.keypointSchema;
      if (!willPersist) continue;
      const err = validateAttributeFields(ub.attributeFields);
      if (err) {
        setActiveUnit(k);
        setSaveError(`${getToolUnitGroup(k)?.label ?? k}：${err}。请修改后重试保存。`);
        return;
      }
    }
    const snapshotToSave = bindings;
    const tool_bindings = unitBindingsToPayload(snapshotToSave);
    setSaveError("");
    update.mutate(
      { tool_bindings },
      {
        onSuccess: () => {
          markSaved(snapshotToSave);
          setDidSave(true);
          pushToast({ msg: "类别与属性配置已保存", kind: "success" });
        },
        onError: (err) => setSaveError((err as Error).message),
      },
    );
  };

  const onExportJson = () => {
    const fields = activeBinding?.attributeFields ?? [];
    const blob = new Blob([JSON.stringify({ fields }, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${project.display_id}-${activeUnit}-attribute-schema.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const onPrefillFromBackend = ({ classes, attributes }: PrefillPicked) => {
    const curAttrs = activeBinding?.attributeFields ?? [];
    let nextAttrs = curAttrs;
    if (attributes.length > 0) {
      const importedByKey = new Map(attributes.filter((f) => f.key).map((f) => [f.key, f]));
      const merged = curAttrs.map((f) =>
        f.key && importedByKey.has(f.key) ? importedByKey.get(f.key)! : f,
      );
      const existingKeys = new Set(curAttrs.filter((f) => f.key).map((f) => f.key));
      const additions = attributes.filter((f) => !existingKeys.has(f.key));
      nextAttrs = [...merged, ...additions];
    }

    const curClasses = activeBinding?.classRows ?? [];
    let nextClasses = curClasses;
    let addedClasses = 0;
    if (classes.length > 0) {
      const existing = new Set(curClasses.map((r) => r.name));
      const newRows = classes
        .filter((n) => !existing.has(n))
        .map((n) => ({ name: n, color: classColorForCanvas(n) }));
      addedClasses = newRows.length;
      if (newRows.length > 0) nextClasses = [...curClasses, ...newRows];
    }

    patchUnit(activeUnit, { classRows: nextClasses, attributeFields: nextAttrs });
    const parts: string[] = [];
    if (addedClasses > 0) parts.push(`${addedClasses} 个类别`);
    if (attributes.length > 0) parts.push(`${attributes.length} 个属性`);
    pushToast({
      msg: `已预填${parts.join(" + ")}到「${unitLabel}」`,
      sub: "预填仅更新当前草稿，点击底部「保存更改」后生效",
      kind: "success",
    });
  };

  const errorMessage = saveError || (update.isError ? update.error.message : undefined);
  const saveStatus: SaveBarStatus = update.isPending
    ? "saving"
    : errorMessage
      ? "error"
      : dirty
        ? "dirty"
        : didSave
          ? "saved"
          : "idle";

  const modes = activeBinding?.videoModes ?? { box: true, track: true };

  return (
    <div className="w-full min-w-0 space-y-6">
      <ToolUnitTabs
        bindings={bindings}
        activeUnit={activeUnit}
        onSelect={setActiveUnit}
        dataType={dataType}
      />

      {activeBinding && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <label
                htmlFor={enableSwitchId}
                className="inline-flex h-(--sc-ctrl-h-sm) cursor-pointer items-center gap-2 text-sm leading-none text-foreground select-none"
              >
                <ShadcnSwitch
                  id={enableSwitchId}
                  size="sm"
                  checked={activeBinding.enabled}
                  onCheckedChange={(enabled) => patchUnit(activeUnit, { enabled })}
                  data-testid="unit-enabled-switch"
                />
                <span className="font-medium">启用{unitLabel}</span>
              </label>

              {isVideoGeoUnit && (
                <>
                  <span aria-hidden="true" className="hidden h-4 w-px bg-border sm:inline-block" />
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground">标注方式</span>
                    <SegmentedControl<VideoModeOption>
                      aria-label={`${unitLabel}标注方式`}
                      size="sm"
                      disabled={!activeBinding.enabled}
                      value={videoModesToOption(modes)}
                      onValueChange={(next) => {
                        if (next) patchUnit(activeUnit, { videoModes: optionToVideoModes(next) });
                      }}
                      className={cn(!activeBinding.enabled && "opacity-50")}
                    >
                      <SegmentedControlItem value="both" disabled={!activeBinding.enabled}>
                        单帧与轨迹
                      </SegmentedControlItem>
                      <SegmentedControlItem value="box" disabled={!activeBinding.enabled}>
                        仅单帧
                      </SegmentedControlItem>
                      <SegmentedControlItem value="track" disabled={!activeBinding.enabled}>
                        仅轨迹
                      </SegmentedControlItem>
                    </SegmentedControl>
                  </div>
                </>
              )}
            </div>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!activeBinding.enabled}
              onClick={() => setPrefillOpen(true)}
            >
              <Sparkles aria-hidden="true" />
              从模型服务预填
            </Button>
          </div>

          {!activeBinding.enabled && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-muted-foreground"
            >
              <span>
                「{unitLabel}」已停用，以下配置已保留但不会在工作台中生效；重新开启后可继续编辑。
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => patchUnit(activeUnit, { enabled: true })}
              >
                启用{unitLabel}
              </Button>
            </div>
          )}

          <div
            inert={!activeBinding.enabled || undefined}
            className={cn(
              "space-y-6 transition-opacity",
              !activeBinding.enabled && "pointer-events-none opacity-45 grayscale-[30%]",
            )}
          >
            <CollapsibleSection
              title="类别"
              open={classesOpen}
              onOpenChange={setClassesOpen}
              badge={
                <Badge variant="outline" className="tabular-nums">
                  {activeBinding.classRows.length}
                </Badge>
              }
              description={
                dataType === "video"
                  ? "单帧与轨迹共用同一套类别；点击类别名或「编辑」可修改名称、英文别名与继承来源。"
                  : "不同工具单位的类别相互隔离；点击类别名或「编辑」可修改名称、英文别名与继承来源。"
              }
            >
              <ClassEditor
                key={activeUnit}
                value={activeBinding.classRows}
                persistedNames={persistedNames}
                onChange={(classRows) => patchUnit(activeUnit, { classRows })}
                onSaveRow={handleSaveClassRow}
                renaming={rename.isPending}
                onConfirmDelete={confirmClassDelete}
                linkTargets={linkTargets}
                resolveLinked={resolveLinked}
                onLink={onLink}
              />
            </CollapsibleSection>

            {activeUnit === "keypoint" && (
              <PageSection
                title="关键点骨骼"
                badge={
                  <Badge variant="outline" className="tabular-nums">
                    {activeBinding.keypointSchema?.nodes.length ?? 0}
                  </Badge>
                }
                description="定义关键点节点顺序与骨骼连线，标注画布将按此骨架模板渲染。"
              >
                <KeypointSchemaEditor
                  value={activeBinding.keypointSchema}
                  onChange={(keypointSchema) => patchUnit("keypoint", { keypointSchema })}
                />
              </PageSection>
            )}

            <CollapsibleSection
              title="对象属性"
              open={attributesOpen}
              onOpenChange={setAttributesOpen}
              badge={
                <Badge variant="outline" className="tabular-nums">
                  {activeBinding.attributeFields.length}
                </Badge>
              }
              description="为标注目标附加结构化字段；点击属性名或「编辑」配置类型、选项和适用类别。"
              actions={
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setImportOpen(true)}
                  >
                    <Upload aria-hidden="true" />
                    导入 JSON
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={onExportJson}>
                    <Download aria-hidden="true" />
                    导出 JSON
                  </Button>
                </>
              }
            >
              <AttributeSchemaEditor
                value={activeBinding.attributeFields}
                classRows={activeBinding.classRows}
                onChange={(attributeFields) => patchUnit(activeUnit, { attributeFields })}
                onConfirmDelete={confirmAttributeDelete}
                recommendedFields={recommendedAttrFields}
              />
            </CollapsibleSection>
          </div>
        </div>
      )}

      <SettingsSaveBar
        status={saveStatus}
        errorMessage={errorMessage}
        onSave={onSave}
        onRetry={onSave}
        onDiscard={() => {
          discardDraft();
          setSaveError("");
          setDidSave(false);
          update.reset();
        }}
      />

      <PrefillFromBackendDialog
        open={prefillOpen}
        onClose={() => setPrefillOpen(false)}
        projectId={project.id}
        onPrefill={onPrefillFromBackend}
        targetUnitLabel={unitLabel}
        existingClassNames={prefillOpen ? activeBinding?.classRows.map((r) => r.name) : undefined}
        existingAttrKeys={
          prefillOpen ? activeBinding?.attributeFields.map((f) => f.key).filter(Boolean) : undefined
        }
      />

      {importOpen && (
        <ImportAttributesModal
          targetLabel={unitLabel}
          onClose={() => setImportOpen(false)}
          onApply={(fields) => {
            patchUnit(activeUnit, { attributeFields: fields });
            setImportOpen(false);
            pushToast({
              msg: `已导入 ${fields.length} 个属性到「${unitLabel}」草稿`,
              sub: "点击底部「保存更改」后生效",
              kind: "success",
            });
          }}
        />
      )}
    </div>
  );
}

function ImportAttributesModal({
  targetLabel,
  onApply,
  onClose,
}: {
  targetLabel: string;
  onApply: (fields: AttributeField[]) => void;
  onClose: () => void;
}) {
  const inputId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [fields, setFields] = useState<AttributeField[] | null>(null);
  const [error, setError] = useState("");

  const loadFile = async (file?: File) => {
    setFields(null);
    setError("");
    if (!file) return;
    try {
      const json: unknown = JSON.parse(await file.text());
      if (
        !isRecord(json) ||
        !Array.isArray(json.fields) ||
        !json.fields.every(isValidAttributeField)
      ) {
        throw new Error("需要 fields 数组，每项必须包含有效的 key、label、type 和字段配置。");
      }
      const validation = validateAttributeFields(json.fields);
      if (validation) throw new Error(validation);
      if (fileRef.current?.files?.[0] === file) setFields(json.fields);
    } catch (e) {
      if (fileRef.current?.files?.[0] === file) {
        setError(`${e instanceof Error ? e.message : "读取文件失败。"} 请修正文件后重新选择。`);
      }
    }
  };

  const handleConfirm = () => {
    if (!fields) {
      setError("请先选择一个格式正确的属性 JSON 文件。");
      fileRef.current?.focus();
      return;
    }
    onApply(fields);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="导入属性 JSON"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button type="button" size="sm" onClick={handleConfirm}>
            确认替换属性
          </Button>
        </div>
      }
    >
      <p className="mb-4 text-sm text-foreground">
        将替换「{targetLabel}」的对象属性草稿，不会影响类别配置；点击页面底部「保存更改」后生效。
      </p>

      <div>
        <label htmlFor={inputId} className={FORM_LABEL_CLASS}>
          选择属性 JSON 文件
        </label>
        <input
          ref={fileRef}
          id={inputId}
          type="file"
          accept="application/json,.json"
          aria-describedby={`${inputId}-hint`}
          onChange={(e) => void loadFile(e.target.files?.[0])}
          className="block h-(--sc-ctrl-h-lg) w-full cursor-pointer rounded-md border border-input bg-card px-2.5 text-sm leading-(--sc-ctrl-h-lg) text-foreground file:me-3 file:h-(--sc-ctrl-h-xs) file:cursor-pointer file:rounded-sm file:border-0 file:bg-muted file:px-2.5 file:text-xs file:font-medium file:text-foreground hover:file:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        />
        <p id={`${inputId}-hint`} className={FORM_HINT_CLASS}>
          支持通过「导出 JSON」生成的属性配置文件（包含 fields 数组）。
        </p>
      </div>

      {error && (
        <p role="alert" className="mt-3 text-xs text-status-danger">
          {error}
        </p>
      )}

      {fields && (
        <div
          role="status"
          className="mt-4 rounded-md border border-border bg-muted/40 px-(--sc-pad-box-x) py-(--sc-pad-box-y)"
        >
          <p className="text-sm font-medium text-foreground tabular-nums">
            校验通过，将替换导入 {fields.length} 个属性：
          </p>
          {fields.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {fields.map((f) => (
                <Badge key={f.key} variant="outline">
                  <span>{f.label || f.key}</span>
                  <span className="ms-1 font-mono text-muted-foreground">{f.key}</span>
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function CollapsibleSection({
  title,
  badge,
  description,
  actions,
  open,
  onOpenChange,
  children,
}: {
  title: string;
  badge?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <section aria-labelledby={headingId} className="min-w-0">
        <div
          className={cn(
            "flex min-h-9 flex-wrap items-center justify-between gap-3",
            open && "mb-3",
          )}
        >
          <div className="min-w-0">
            <h2 id={headingId} className="text-sm font-semibold">
              <CollapsibleTrigger className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-start text-sm font-semibold text-foreground transition-colors hover:text-foreground/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <ChevronDown
                  aria-hidden="true"
                  className={cn(
                    "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                    !open && "-rotate-90",
                  )}
                />
                <span>{title}</span>
                {badge}
              </CollapsibleTrigger>
            </h2>
            {open && description && (
              <p className="mt-1 ps-5.5 text-xs text-muted-foreground">{description}</p>
            )}
          </div>
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </div>
        <CollapsiblePanel>{children}</CollapsiblePanel>
      </section>
    </Collapsible>
  );
}

function projectDataType(project: ProjectResponse): ProjectDataType {
  if (
    project.data_type === "image" ||
    project.data_type === "video" ||
    project.data_type === "lidar"
  ) {
    return project.data_type;
  }
  return dataTypeFromLegacy(project.type_key);
}
