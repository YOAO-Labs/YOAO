import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { FileInput, FileInputDropzone, FileInputTrigger } from "@ui-sdk/react/file-input";
import { CopyableError } from "@/components/ui/CopyableError";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { maskFormatsApi } from "@/api/maskFormats";
import {
  predictionsApi,
  type PredictionImportFormat,
  type PredictionImportOptions,
  type PredictionImportResult,
} from "@/api/predictions";
import {
  SchemaForm,
  deriveDefaults,
  hasSchemaProperties,
  missingRequiredFields,
  toJsonSchemaObject,
} from "@/pages/Workbench/components/SchemaForm";

import styles from "./PredictionImportWizard.module.css";

type WizardStep = "select" | "preview" | "done";

export type ImportTarget = "predictions" | "annotations";

interface Props {
  open: boolean;
  onClose: () => void;
  projectId: string;
  initialTarget?: ImportTarget;
  onComplete?: (result: PredictionImportResult) => void;
}

interface FileImportPreview {
  fileName: string;
  result: PredictionImportResult;
}

function mergeFileResults(items: FileImportPreview[]): PredictionImportResult {
  return {
    imported: items.reduce((sum, item) => sum + item.result.imported, 0),
    skipped: items.reduce((sum, item) => sum + item.result.skipped, 0),
    errors: items.flatMap((item) =>
      item.result.errors.map((err) => ({
        ...err,
        reason: `${item.fileName}: ${err.reason}`,
      })),
    ),
    dry_run: items[0]?.result.dry_run ?? false,
  };
}

function failedFileResult(fileName: string, err: unknown, dryRun: boolean): PredictionImportResult {
  return {
    imported: 0,
    skipped: 1,
    errors: [
      {
        task_match: { file_name: fileName },
        reason: err instanceof Error ? err.message : "导入失败",
      },
    ],
    dry_run: dryRun,
  };
}

export function PredictionImportWizard({
  open,
  onClose,
  projectId,
  initialTarget = "predictions",
  onComplete,
}: Props) {
  const pushToast = useToastStore((s) => s.push);

  const [step, setStep] = useState<WizardStep>("select");
  const [target, setTarget] = useState<ImportTarget>(initialTarget);
  const [format, setFormat] = useState<PredictionImportFormat>("");
  const [formatOptions, setFormatOptions] = useState<Record<string, unknown>>({});
  const [files, setFiles] = useState<File[]>([]);
  const [modelVersion, setModelVersion] = useState("");
  const [overwriteExisting, setOverwriteExisting] = useState(initialTarget === "predictions");
  const [imageWidth, setImageWidth] = useState("");
  const [imageHeight, setImageHeight] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState<PredictionImportResult | null>(null);
  const [fileResults, setFileResults] = useState<FileImportPreview[]>([]);
  const submittingRef = useRef(false);
  const sessionGenRef = useRef(0);
  const seededFormatRef = useRef<string | null>(null);

  const reset = useCallback(() => {
    sessionGenRef.current += 1;
    submittingRef.current = false;
    setSubmitting(false);
    setStep("select");
    setTarget(initialTarget);
    setFormat("");
    setFormatOptions({});
    seededFormatRef.current = null;
    setFiles([]);
    setModelVersion("");
    setOverwriteExisting(initialTarget === "predictions");
    setImageWidth("");
    setImageHeight("");
    setPreview(null);
    setFileResults([]);
  }, [initialTarget]);

  useEffect(() => {
    reset();
  }, [open, projectId, reset]);

  const formatsQuery = useQuery({
    queryKey: ["projects", projectId, "formats", "import", "predictions"],
    queryFn: () => maskFormatsApi.list(projectId, { direction: "import", target: "predictions" }),
    enabled: open && target === "predictions",
  });

  const predictionFormats = useMemo(
    () =>
      (formatsQuery.data ?? []).filter(
        (item) =>
          item.import_capability != null && item.import_capability.targets.includes("predictions"),
      ),
    [formatsQuery.data],
  );

  useEffect(() => {
    if (
      !open ||
      target !== "predictions" ||
      formatsQuery.isLoading ||
      predictionFormats.length === 0
    ) {
      setFormat("");
      return;
    }
    setFormat((current) =>
      predictionFormats.some((item) => item.format_id === current)
        ? current
        : predictionFormats[0].format_id,
    );
  }, [formatsQuery.isLoading, open, predictionFormats, target]);

  const selectedFormat = useMemo(
    () => predictionFormats.find((item) => item.format_id === format),
    [format, predictionFormats],
  );
  const optionSchema = useMemo(
    () => toJsonSchemaObject(selectedFormat?.import_capability?.options),
    [selectedFormat],
  );
  const showOptions = target === "predictions" && hasSchemaProperties(optionSchema);
  const missingRequired = useMemo(
    () => (target === "predictions" ? missingRequiredFields(optionSchema, formatOptions) : []),
    [formatOptions, optionSchema, target],
  );
  const showDefaultImageSize =
    target === "predictions" &&
    (selectedFormat?.import_capability?.host_panels ?? []).includes(
      "prediction_default_image_size",
    );

  useEffect(() => {
    if (!open || target !== "predictions" || !selectedFormat) {
      seededFormatRef.current = null;
      return;
    }
    if (seededFormatRef.current === selectedFormat.format_id) return;
    seededFormatRef.current = selectedFormat.format_id;
    setFormatOptions(deriveDefaults(optionSchema));
  }, [open, optionSchema, selectedFormat, target]);

  const acceptList = useMemo(
    () =>
      target === "annotations" ? [".json"] : (selectedFormat?.import_capability?.accept ?? []),
    [selectedFormat, target],
  );
  const acceptAttr = acceptList.length > 0 ? acceptList.join(",") : undefined;
  const allowMultiple = !(acceptList.length === 1 && acceptList[0] === ".zip");
  const acceptLabel = acceptList.length > 0 ? acceptList.join(" / ") : "支持的文件";

  const close = () => {
    if (submitting) return;
    reset();
    onClose();
  };

  const handleFiles = (nextFiles: FileList | File[] | null) => {
    const selected = Array.from(nextFiles ?? []);
    const normalized = allowMultiple ? selected : selected.slice(0, 1);
    setFiles(normalized);
    const extensions = acceptList
      .filter((entry) => entry.startsWith("."))
      .map((entry) => entry.toLowerCase());
    if (
      extensions.length > 0 &&
      normalized.some((f) => !extensions.some((ext) => f.name.toLowerCase().endsWith(ext)))
    ) {
      pushToast({ msg: `请选择 ${extensions.join(" / ")} 文件`, kind: "warning" });
    }
  };

  const importOptions = (): PredictionImportOptions | null => {
    const base: PredictionImportOptions = {
      modelVersion: modelVersion || undefined,
      overwriteExisting,
    };
    if (target !== "predictions") return base;
    const withFormatOptions: PredictionImportOptions = {
      ...base,
      ...(showOptions && Object.keys(formatOptions).length > 0 ? { formatOptions } : {}),
    };
    if (!showDefaultImageSize) return withFormatOptions;

    const widthText = imageWidth.trim();
    const heightText = imageHeight.trim();
    if (!widthText && !heightText) return withFormatOptions;
    if (!widthText || !heightText) {
      pushToast({ msg: "请同时填写默认宽度和高度", kind: "warning" });
      return null;
    }

    const width = Number(widthText);
    const height = Number(heightText);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      pushToast({ msg: "默认宽高必须是正整数", kind: "warning" });
      return null;
    }
    return { ...withFormatOptions, imageWidth: width, imageHeight: height };
  };

  const runImportBatch = async (
    dryRun: boolean,
    gen: number,
  ): Promise<{ result: PredictionImportResult; failedFiles: number } | null> => {
    const options = importOptions();
    if (!options) return null;

    if (target === "predictions") {
      if (!format) return null;
      const result = await predictionsApi.import(
        projectId,
        format,
        files.length === 1 ? files[0] : files,
        options,
        dryRun,
      );
      if (sessionGenRef.current !== gen) return null;
      setFileResults([]);
      setPreview(result);
      return { result, failedFiles: 0 };
    }

    const results: FileImportPreview[] = [];
    let failedFiles = 0;
    let firstError: unknown;
    for (const [index, selectedFile] of files.entries()) {
      const firstFile = index === 0;
      try {
        const result = await predictionsApi.importAnnotations(
          projectId,
          selectedFile,
          { overwrite: firstFile && overwriteExisting },
          dryRun,
        );
        results.push({ fileName: selectedFile.name, result });
      } catch (err) {
        failedFiles += 1;
        if (firstError === undefined) firstError = err;
        results.push({
          fileName: selectedFile.name,
          result: failedFileResult(selectedFile.name, err, dryRun),
        });
      }
    }

    if (sessionGenRef.current !== gen) return null;
    if (failedFiles === files.length && firstError !== undefined) {
      throw firstError;
    }

    const merged = mergeFileResults(results);
    setFileResults(results);
    setPreview(merged);
    return { result: merged, failedFiles };
  };

  const doDryRun = async () => {
    if (submittingRef.current) return;
    if (files.length === 0) {
      pushToast({ msg: "请先选择文件", kind: "warning" });
      return;
    }
    if (target === "predictions" && (!format || missingRequired.length > 0)) return;
    const gen = sessionGenRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const batch = await runImportBatch(true, gen);
      if (sessionGenRef.current !== gen) return;
      if (batch) setStep("preview");
    } catch (err) {
      if (sessionGenRef.current !== gen) return;
      pushToast({
        msg: err instanceof Error ? err.message : "解析失败",
        kind: "error",
      });
    } finally {
      if (sessionGenRef.current === gen) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  const doConfirm = async () => {
    if (submittingRef.current || files.length === 0) return;
    const gen = sessionGenRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const batch = await runImportBatch(false, gen);
      if (sessionGenRef.current !== gen) return;
      if (batch) {
        const { result: res, failedFiles } = batch;
        setStep("done");
        pushToast({
          msg:
            failedFiles > 0
              ? `部分文件导入失败: 写入 ${res.imported} 条, 跳过 ${res.skipped} 条`
              : `导入完成: 写入 ${res.imported} 条, 跳过 ${res.skipped} 条`,
          kind: failedFiles > 0 ? "warning" : "success",
        });
        onComplete?.(res);
      }
    } catch (err) {
      if (sessionGenRef.current !== gen) return;
      pushToast({
        msg: err instanceof Error ? err.message : "导入失败",
        kind: "error",
      });
    } finally {
      if (sessionGenRef.current === gen) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title={target === "annotations" ? "导入外部标注" : "导入外部预测"}
      width={560}
    >
      <div className={styles.wizard}>
        <StepBar step={step} />

        {step === "select" && (
          <>
            {target === "predictions" && (
              <div className={styles.formRow}>
                <label htmlFor="pi-format" className={styles.formLabel}>
                  格式
                </label>
                <select
                  id="pi-format"
                  className={styles.input}
                  value={format}
                  disabled={formatsQuery.isLoading || predictionFormats.length === 0}
                  aria-describedby={selectedFormat?.description ? "pi-format-desc" : undefined}
                  onChange={(e) => {
                    setFormat(e.target.value);
                    setFiles([]);
                    setImageWidth("");
                    setImageHeight("");
                  }}
                >
                  {format === "" && <option value="" disabled hidden />}
                  {predictionFormats.map((item) => (
                    <option key={item.format_id} value={item.format_id}>
                      {item.label}
                    </option>
                  ))}
                </select>
                {formatsQuery.isError && (
                  <p className="text-xs leading-relaxed text-status-danger">
                    无法加载预测导入格式，请稍后重试。
                  </p>
                )}
                {selectedFormat?.description && (
                  <p id="pi-format-desc" className="text-xs leading-relaxed text-muted-foreground">
                    {selectedFormat.description}
                  </p>
                )}
              </div>
            )}

            {showOptions && (
              <section
                data-testid="prediction-import-format-options"
                className="flex flex-col gap-2 border-t border-border pt-3"
              >
                <SchemaForm
                  schema={optionSchema}
                  value={formatOptions}
                  onChange={setFormatOptions}
                  disabled={submitting}
                />
              </section>
            )}

            <div className={styles.formRow}>
              <span className={styles.formLabel}>文件</span>
              <FileInput
                value={files}
                onValueChange={(next) => handleFiles(next)}
                onReject={() =>
                  pushToast({
                    msg: `请选择 ${acceptLabel} 文件`,
                    kind: "warning",
                  })
                }
                accept={acceptAttr}
                multiple={allowMultiple}
              >
                <FileInputDropzone className={styles.fileDrop}>
                  {files.length > 0 ? (
                    <>
                      <div>已选 {files.length} 个文件</div>
                      <div className={styles.fileName}>{files.map((f) => f.name).join(", ")}</div>
                    </>
                  ) : (
                    <div>
                      {allowMultiple
                        ? `拖入 ${acceptLabel} 文件或点击选择，可多选`
                        : `拖入 ${acceptLabel} 文件或点击选择`}
                    </div>
                  )}
                  <FileInputTrigger className="mt-2 inline-flex h-(--sc-ctrl-h-sm) cursor-pointer items-center rounded-md border border-border bg-card px-(--sc-ctrl-px-sm) text-xs font-medium leading-none text-foreground hover:bg-accent">
                    {files.length > 0 ? "重新选择文件" : "选择文件"}
                  </FileInputTrigger>
                </FileInputDropzone>
              </FileInput>
            </div>

            {showDefaultImageSize && (
              <div className={styles.formRow} data-testid="prediction-default-image-size">
                <label className={styles.formLabel}>默认图像尺寸（可选）</label>
                <div className={styles.inlineFields}>
                  <input
                    className={styles.input}
                    type="number"
                    min="1"
                    step="1"
                    inputMode="numeric"
                    value={imageWidth}
                    onChange={(e) => setImageWidth(e.target.value)}
                    placeholder="宽度"
                  />
                  <input
                    className={styles.input}
                    type="number"
                    min="1"
                    step="1"
                    inputMode="numeric"
                    value={imageHeight}
                    onChange={(e) => setImageHeight(e.target.value)}
                    placeholder="高度"
                  />
                </div>
              </div>
            )}

            {target === "predictions" && (
              <div className={styles.formRow}>
                <label htmlFor="pi-mv" className={styles.formLabel}>
                  默认模型版本（可选）
                </label>
                <input
                  id="pi-mv"
                  aria-describedby="pi-mv-hint"
                  className={styles.input}
                  value={modelVersion}
                  onChange={(e) => setModelVersion(e.target.value)}
                  placeholder="例如 ext-yolov8-v1"
                />
                <p id="pi-mv-hint" className="text-xs leading-relaxed text-muted-foreground">
                  当导入文件未自带模型版本时使用此处填写的版本。
                </p>
              </div>
            )}

            <div className={styles.formRow}>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={overwriteExisting}
                  onChange={(e) => setOverwriteExisting(e.target.checked)}
                  aria-describedby="pi-overwrite-hint"
                />
                {target === "annotations" ? "替换已有导入标注" : "替换已有外部导入预测"}
              </label>
              <p id="pi-overwrite-hint" className="text-xs leading-relaxed text-muted-foreground">
                {target === "annotations"
                  ? "替换涉及任务中已有的导入标注，不影响人工标注。"
                  : "替换本次导入涉及任务的已有外部导入预测，不影响模型服务预测或正式标注。取消勾选则追加。"}
              </p>
            </div>

            <div className={styles.actions}>
              <Button variant="ghost" onClick={close} disabled={submitting}>
                取消
              </Button>
              <Button
                variant="primary"
                onClick={doDryRun}
                disabled={
                  files.length === 0 ||
                  submitting ||
                  (target === "predictions" && (!format || missingRequired.length > 0))
                }
              >
                {submitting ? "解析中..." : "预览"}
              </Button>
            </div>
          </>
        )}

        {step === "preview" && preview && (
          <>
            <PreviewBox preview={preview} fileResults={fileResults} />
            <div className={styles.actions}>
              <Button variant="ghost" onClick={() => setStep("select")} disabled={submitting}>
                返回修改
              </Button>
              <Button
                variant="primary"
                onClick={doConfirm}
                disabled={submitting || preview.imported === 0}
              >
                {submitting ? "导入中..." : `确认导入 ${preview.imported} 条`}
              </Button>
            </div>
          </>
        )}

        {step === "done" && preview && (
          <>
            <PreviewBox preview={preview} fileResults={fileResults} />
            <div className={styles.actions}>
              <Button variant="primary" onClick={close}>
                完成
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function StepBar({ step }: { step: WizardStep }) {
  const items: { key: WizardStep; label: string }[] = [
    { key: "select", label: "选择文件" },
    { key: "preview", label: "预览" },
    { key: "done", label: "完成" },
  ];
  const activeIdx = items.findIndex((it) => it.key === step);
  return (
    <div className={styles.stepBar}>
      {items.map((it, i) => (
        <span key={it.key}>
          <span className={clsx(styles.stepDot, i <= activeIdx && styles.stepDotActive)}>
            {i + 1}
          </span>
          <span className={styles.stepLabel}>{it.label}</span>
          {i < items.length - 1 && <span className={styles.stepSeparator}>›</span>}
        </span>
      ))}
    </div>
  );
}

function PreviewBox({
  preview,
  fileResults,
}: {
  preview: PredictionImportResult;
  fileResults: FileImportPreview[];
}) {
  return (
    <div className={styles.previewBox}>
      <div className={styles.previewStats}>
        <div className={styles.previewStat}>
          <span className={styles.previewStatLabel}>将写入</span>
          <span className={styles.previewStatValue}>{preview.imported}</span>
        </div>
        <div className={styles.previewStat}>
          <span className={styles.previewStatLabel}>跳过</span>
          <span className={styles.previewStatValue}>{preview.skipped}</span>
        </div>
        <div className={styles.previewStat}>
          <span className={styles.previewStatLabel}>错误</span>
          <span className={styles.previewStatValue}>{preview.errors.length}</span>
        </div>
      </div>

      {preview.errors.length > 0 && (
        <ScrollArea className={styles.errors}>
          {preview.errors.slice(0, 50).map((err, idx) => (
            <div key={idx} className={styles.errorRow}>
              <CopyableError
                message={`${JSON.stringify(err.task_match)} · ${err.reason}`}
                className={styles.errorReason}
              />
            </div>
          ))}
          {preview.errors.length > 50 && (
            <div className={styles.errorRow}>
              ... 还有 {preview.errors.length - 50} 条错误未展示
            </div>
          )}
        </ScrollArea>
      )}

      {fileResults.length > 1 && (
        <div className={styles.fileDetails}>
          {fileResults.map((item, idx) => (
            <div key={`${item.fileName}-${idx}`} className={styles.fileDetailRow}>
              <span className={styles.fileDetailName}>{item.fileName}</span>
              <span>
                写入 {item.result.imported} · 跳过 {item.result.skipped} · 错误{" "}
                {item.result.errors.length}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
