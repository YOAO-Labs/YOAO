import { CopyableError } from "@/components/ui/CopyableError";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  maskFormatsApi,
  type FormatDescriptor,
  type MaskFormatImportPreflight,
} from "@/api/maskFormats";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import {
  SchemaForm,
  deriveDefaults,
  hasSchemaProperties,
  missingRequiredFields,
  toJsonSchemaObject,
} from "@/pages/Workbench/components/SchemaForm";

async function sha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function uploadFile(url: string, file: File): Promise<void> {
  const response = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!response.ok) throw new Error(`上传失败 (${response.status})`);
}

function supportsAnnotationImport(format: FormatDescriptor): boolean {
  return (
    format.import_capability != null && format.import_capability.targets.includes("annotations")
  );
}

export function MaskFormatImportWizard({
  open,
  projectId,
  onClose,
  onQueued,
}: {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onQueued?: () => void;
}) {
  const pushToast = useToastStore((state) => state.push);
  const [formats, setFormats] = useState<FormatDescriptor[]>([]);
  const [formatId, setFormatId] = useState("");
  const [optionValues, setOptionValues] = useState<Record<string, unknown>>({});
  const [file, setFile] = useState<File | null>(null);
  const [preflight, setPreflight] = useState<MaskFormatImportPreflight | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [lossyConfirmed, setLossyConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(false);
  const [staged, setStaged] = useState<{ objectKey: string; digest: string } | null>(null);
  const [fileInputKey, setFileInputKey] = useState(0);
  const sessionGenRef = useRef(0);
  const busyRef = useRef(false);
  const seededFormatRef = useRef<string | null>(null);

  const availableFormats = useMemo(() => formats.filter(supportsAnnotationImport), [formats]);
  const selectedFormat = useMemo(
    () => availableFormats.find((format) => format.format_id === formatId),
    [availableFormats, formatId],
  );
  const optionSchema = useMemo(
    () => toJsonSchemaObject(selectedFormat?.import_capability?.options),
    [selectedFormat],
  );
  const showOptions = hasSchemaProperties(optionSchema);
  const missingRequired = useMemo(
    () => missingRequiredFields(optionSchema, optionValues),
    [optionSchema, optionValues],
  );
  const acceptAttr = useMemo(() => {
    const accept = selectedFormat?.import_capability?.accept ?? [];
    return accept.length > 0 ? accept.join(",") : undefined;
  }, [selectedFormat]);

  useEffect(() => {
    sessionGenRef.current += 1;
    busyRef.current = false;
    setFile(null);
    setStaged(null);
    setPreflight(null);
    setMapping({});
    setLossyConfirmed(false);
    setBusy(false);
    setQueued(false);
    setOptionValues({});
    seededFormatRef.current = null;
    setFileInputKey((current) => current + 1);
  }, [open, projectId]);

  useEffect(() => {
    if (!open || !selectedFormat || seededFormatRef.current === selectedFormat.format_id) return;
    seededFormatRef.current = selectedFormat.format_id;
    setOptionValues(deriveDefaults(optionSchema));
  }, [open, optionSchema, selectedFormat]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    maskFormatsApi
      .list(projectId, { direction: "import", target: "annotations" })
      .then((rows) => {
        if (!active) return;
        const available = rows.filter(supportsAnnotationImport);
        setFormats(rows);
        setFormatId((current) =>
          available.some((format) => format.format_id === current)
            ? current
            : available[0]?.format_id || "",
        );
      })
      .catch((error) => {
        if (!active) return;
        pushToast({
          msg: "无法加载标注导入格式",
          sub: error instanceof Error ? error.message : undefined,
          kind: "error",
        });
      });
    return () => {
      active = false;
    };
  }, [open, projectId, pushToast]);

  const resetPlan = () => {
    setPreflight(null);
    setMapping({});
    setLossyConfirmed(false);
    setQueued(false);
  };

  const runPreflight = async () => {
    if (busyRef.current || !file || !formatId || missingRequired.length > 0) return;
    const gen = sessionGenRef.current;
    busyRef.current = true;
    setBusy(true);
    try {
      let uploaded = staged;
      if (!uploaded) {
        const [upload, digest] = await Promise.all([
          maskFormatsApi.initImportUpload(projectId, file),
          sha256(file),
        ]);
        if (sessionGenRef.current !== gen) return;
        await uploadFile(upload.upload_url, file);
        if (sessionGenRef.current !== gen) return;
        uploaded = { objectKey: upload.object_key, digest };
        setStaged(uploaded);
      }
      const result = await maskFormatsApi.preflightImport(projectId, {
        format_id: formatId,
        staged_object_key: uploaded.objectKey,
        staged_sha256: uploaded.digest,
        mapping: {
          labels: Object.fromEntries(Object.entries(mapping).filter(([, target]) => target.trim())),
        },
        options: {
          ...(showOptions ? optionValues : {}),
          overwrite: false,
        },
      });
      if (sessionGenRef.current !== gen) return;
      setPreflight(result);
      setLossyConfirmed(false);
      setMapping((current) => ({
        ...Object.fromEntries(
          result.plan.unknown_labels.map((label) => [label, current[label] ?? ""]),
        ),
        ...current,
      }));
    } catch (error) {
      if (sessionGenRef.current !== gen) return;
      pushToast({
        msg: "格式预检失败",
        sub: error instanceof Error ? error.message : undefined,
        kind: "error",
      });
    } finally {
      if (sessionGenRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const execute = async () => {
    if (busyRef.current || !preflight) return;
    const gen = sessionGenRef.current;
    busyRef.current = true;
    setBusy(true);
    try {
      await maskFormatsApi.executeImport(
        projectId,
        preflight.receipt,
        preflight.plan.plan_digest,
        lossyConfirmed,
      );
      if (sessionGenRef.current !== gen) return;
      setQueued(true);
      pushToast({ msg: "标注导入已入队", sub: "可在任务铃查看进度", kind: "success" });
      onQueued?.();
    } catch (error) {
      if (sessionGenRef.current !== gen) return;
      pushToast({
        msg: "导入发起失败",
        sub: error instanceof Error ? error.message : undefined,
        kind: "error",
      });
    } finally {
      if (sessionGenRef.current === gen) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title="导入 Mask 标注"
      width={600}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="mask-import-format" className="text-xs font-semibold text-foreground">
              格式
            </label>
            <select
              id="mask-import-format"
              value={formatId}
              aria-describedby={selectedFormat?.description ? "mask-import-format-desc" : undefined}
              onChange={(event) => {
                setFormatId(event.target.value);
                setFile(null);
                setStaged(null);
                setFileInputKey((current) => current + 1);
                resetPlan();
              }}
              className="h-(--sc-ctrl-h-md) rounded-sm border border-border bg-card px-(--sc-ctrl-px-sm) text-xs leading-none text-foreground"
            >
              {availableFormats.map((format) => (
                <option key={format.format_id} value={format.format_id}>
                  {format.label}
                </option>
              ))}
            </select>
            {selectedFormat?.description && (
              <p
                id="mask-import-format-desc"
                className="text-xs leading-relaxed text-muted-foreground"
              >
                {selectedFormat.description}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="mask-import-file" className="text-xs font-semibold text-foreground">
              文件
            </label>
            <input
              key={fileInputKey}
              id="mask-import-file"
              type="file"
              accept={acceptAttr}
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setStaged(null);
                resetPlan();
              }}
              className="text-xs text-foreground file:mr-3 file:h-(--sc-ctrl-h-sm) file:rounded-sm file:border file:border-border file:bg-card file:px-(--sc-ctrl-px-sm) file:text-xs file:leading-none file:text-foreground"
            />
          </div>
        </div>

        {showOptions && (
          <section
            data-testid="mask-import-format-options"
            className="flex flex-col gap-2 border-t border-border pt-3"
          >
            <div className="text-xs font-semibold text-foreground">格式选项</div>
            <SchemaForm
              schema={optionSchema}
              value={optionValues}
              onChange={(next) => {
                setOptionValues(next);
                resetPlan();
              }}
              disabled={busy}
            />
          </section>
        )}

        {preflight && (
          <div
            data-testid="mask-import-preflight"
            className={`flex flex-col gap-2 rounded-md border px-3 py-3 text-xs ${
              preflight.plan.loss_class === "unsupported"
                ? "border-status-danger/40 bg-status-danger-soft"
                : preflight.plan.loss_class === "lossy"
                  ? "border-status-caution/40 bg-status-caution-soft"
                  : "border-status-positive/40 bg-status-positive-soft"
            }`}
          >
            <div className="flex justify-between gap-3 font-semibold text-foreground">
              <span>
                {preflight.plan.loss_class === "lossless"
                  ? "无损，可执行"
                  : preflight.plan.loss_class === "lossy"
                    ? "有损，需确认"
                    : "存在阻断项"}
              </span>
              <span className="tabular-nums">{preflight.plan.estimated_objects} 个实例</span>
            </div>
            {[...preflight.plan.losses, ...preflight.plan.skips, ...preflight.plan.warnings].map(
              (entry, index) => (
                <div key={`${entry.code}-${index}`} className="text-muted-foreground">
                  <CopyableError message={`${entry.code} · ${entry.message}`} />
                </div>
              ),
            )}
            {preflight.plan.unknown_labels.length > 0 && (
              <div className="flex flex-col gap-2 border-t border-border pt-2">
                <div className="font-semibold text-foreground">类别映射</div>
                {preflight.plan.unknown_labels.map((label) => (
                  <label key={label} className="grid grid-cols-[1fr_1fr] items-center gap-2">
                    <span className="truncate text-muted-foreground">{label}</span>
                    <input
                      value={mapping[label] ?? ""}
                      onChange={(event) =>
                        setMapping((current) => ({ ...current, [label]: event.target.value }))
                      }
                      placeholder="项目类别名"
                      className="h-(--sc-ctrl-h-sm) rounded-sm border border-border bg-card px-(--sc-ctrl-px-sm) text-xs leading-none text-foreground"
                    />
                  </label>
                ))}
                <Button size="sm" onClick={runPreflight} disabled={busy}>
                  应用映射并重新预检
                </Button>
              </div>
            )}
            {preflight.plan.loss_class === "lossy" && (
              <label className="flex items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  checked={lossyConfirmed}
                  onChange={(event) => setLossyConfirmed(event.target.checked)}
                />
                我已了解上述像素或结构损失
              </label>
            )}
          </div>
        )}

        {queued && (
          <div className="rounded-md border border-status-positive/40 bg-status-positive-soft px-3 py-2 text-xs text-foreground">
            任务已入队，可关闭窗口。
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            关闭
          </Button>
          {!queued && !preflight && (
            <Button
              onClick={runPreflight}
              disabled={busy || !file || !formatId || missingRequired.length > 0}
            >
              {busy ? "上传并检查中…" : "上传并预检"}
            </Button>
          )}
          {!queued && preflight && preflight.plan.unknown_labels.length === 0 && (
            <Button
              onClick={execute}
              disabled={
                busy ||
                preflight.plan.loss_class === "unsupported" ||
                (preflight.plan.loss_class === "lossy" && !lossyConfirmed)
              }
            >
              {busy ? "提交中…" : "确认导入"}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
