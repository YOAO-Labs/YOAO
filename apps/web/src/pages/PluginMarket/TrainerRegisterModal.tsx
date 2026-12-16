import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";

import type { RegisterTrainerPluginRequest } from "@/api/adminTrainerPlugins";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";

import { parseStrictJsonObject } from "./pluginCanonicalHash";
import type {
  ExternalPluginSourceTier,
  PlatformRegisterPrefill,
  TrainerRegistrationPayload,
} from "./pluginMarketTypes";
import {
  OCI_DIGEST_RE,
  REGISTER_FIELD_ERROR_CLASS,
  REGISTER_HINT_CLASS,
  REGISTER_LABEL_CLASS,
  REGISTER_TEXTAREA_CLASS,
  RegisterPrefillSourceBanner,
  RegisterSubmitErrorAlert,
  SourceTierField,
  readUploadedTextFile,
} from "./pluginRegisterFormHelpers";

export interface TrainerRegisterModalProps {
  open: boolean;
  prefill?: PlatformRegisterPrefill | null;
  onClose: () => void;
  onSubmit: (payload: TrainerRegistrationPayload) => Promise<void> | void;
}

export function TrainerRegisterModal({
  open,
  prefill = null,
  onClose,
  onSubmit,
}: TrainerRegisterModalProps): ReactNode {
  const formId = useId();
  const idPrefix = useId();

  const [execMode, setExecMode] = useState<"container" | "local_process">("container");
  const [artifact, setArtifact] = useState("");
  const [manifestJson, setManifestJson] = useState("");
  const [capsJson, setCapsJson] = useState("");
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>("third_party");

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const artifactRef = useRef<HTMLInputElement | null>(null);
  const manifestRef = useRef<HTMLTextAreaElement | null>(null);
  const capsRef = useRef<HTMLTextAreaElement | null>(null);
  const manifestFileRef = useRef<HTMLInputElement | null>(null);
  const capsFileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setExecMode("container");
    setArtifact(prefill?.artifact ?? "");
    setManifestJson(prefill?.rawManifestJson ?? "");
    setCapsJson("");
    setSourceTier(prefill?.sourceTier ?? "third_party");
    setSubmitError(null);
    setErrors({});
  }, [open, prefill]);

  const manifestPreview = useMemo(() => {
    if (!manifestJson.trim()) return null;
    const parsed = parseStrictJsonObject(manifestJson, "manifest.json");
    if (!parsed.ok) return null;
    const obj = parsed.value;
    const extObj =
      obj.extension && typeof obj.extension === "object" && !Array.isArray(obj.extension)
        ? (obj.extension as Record<string, unknown>)
        : null;
    return {
      pluginId: typeof obj.plugin_id === "string" ? obj.plugin_id : null,
      displayName: typeof obj.display_name === "string" ? obj.display_name : null,
      version: typeof obj.version === "string" ? obj.version : null,
      frameworkId: typeof extObj?.framework_id === "string" ? extObj.framework_id : null,
    };
  }, [manifestJson]);

  const handleFileUpload =
    (setter: (text: string) => void, errorKey: string) =>
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      try {
        const text = await readUploadedTextFile(file);
        setter(text);
        setErrors((prev) => {
          if (!prev[errorKey]) return prev;
          const next = { ...prev };
          delete next[errorKey];
          return next;
        });
      } catch {
        setErrors((prev) => ({
          ...prev,
          [errorKey]: "无法读取所选 JSON 文件，请检查文件编码。",
        }));
      }
    };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};

    const manifestParsed = parseStrictJsonObject(manifestJson, "manifest.json");
    if (!manifestParsed.ok) {
      nextErrors.manifestJson = manifestParsed.error;
    } else if (manifestParsed.value.manifest_schema !== "yoao-extension-manifest/v1") {
      nextErrors.manifestJson = "manifest_schema 必须为 yoao-extension-manifest/v1。";
    } else if (manifestParsed.value.extension_point !== "trainer") {
      nextErrors.manifestJson = "extension_point 必须为 trainer。";
    } else if ("artifact" in manifestParsed.value && manifestParsed.value.artifact !== null) {
      nextErrors.manifestJson =
        "manifest.json 内禁止预填 artifact，请移除该字段并在上方「不可变 OCI 镜像摘要」中绑定。";
    }

    const capsParsed = parseStrictJsonObject(capsJson, "capabilities.json");
    if (!capsParsed.ok) {
      nextErrors.capsJson = capsParsed.error;
    } else if (capsParsed.value.protocol_version !== "yoao-trainer/v1") {
      nextErrors.capsJson =
        "capabilities_snapshot.protocol_version 必须为 yoao-trainer/v1（请由训练器 entrypoint describe 命令产出）。";
    }

    const trimmedArtifact = artifact.trim();
    if (execMode === "container") {
      if (!trimmedArtifact) {
        nextErrors.artifact = "容器模式必须填写带 @sha256: 的不可变 OCI 镜像摘要。";
      } else if (!OCI_DIGEST_RE.test(trimmedArtifact)) {
        nextErrors.artifact = "镜像摘要格式无效，须为 <registry>/<repo>@sha256:<64位小写hex>。";
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      if (nextErrors.artifact) artifactRef.current?.focus();
      else if (nextErrors.manifestJson) manifestRef.current?.focus();
      else if (nextErrors.capsJson) capsRef.current?.focus();
      return;
    }

    if (!manifestParsed.ok || !capsParsed.ok) return;
    const manifestObj = manifestParsed.value;
    const resolvedLabel =
      (typeof manifestObj.display_name === "string" && manifestObj.display_name.trim()) ||
      (typeof manifestObj.plugin_id === "string" && manifestObj.plugin_id.trim()) ||
      prefill?.displayName ||
      "训练器插件";

    const request: RegisterTrainerPluginRequest = {
      manifest: manifestObj,
      capabilities_snapshot:
        capsParsed.value as unknown as RegisterTrainerPluginRequest["capabilities_snapshot"],
      execution_mode: execMode,
      source_tier: sourceTier,
      artifact: execMode === "container" ? trimmedArtifact : null,
    };

    setErrors({});
    setSubmitError(null);
    setSubmitting(true);
    void Promise.resolve(
      onSubmit({
        extensionPoint: "trainer",
        displayName: resolvedLabel,
        request,
      }),
    )
      .catch((err) => {
        setSubmitError(
          err instanceof Error ? err.message : "训练器登记失败，请检查清单与能力快照后重试",
        );
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const artifactId = `${idPrefix}-artifact`;
  const manifestId = `${idPrefix}-manifest`;
  const capsId = `${idPrefix}-caps`;
  const tierId = `${idPrefix}-tier`;

  const modalTitle = prefill?.displayName
    ? `手动登记训练器 · ${prefill.displayName}`
    : "手动登记训练器清单";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      width={660}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" form={formId} variant="primary" disabled={submitting}>
            {submitting ? (
              <>
                <Spinner className="size-3.5" />
                正在校验并登记…
              </>
            ) : (
              "登记训练器清单"
            )}
          </Button>
        </div>
      }
    >
      <form id={formId} noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
        <RegisterPrefillSourceBanner sourceUrl={prefill?.sourceUrl} />
        <RegisterSubmitErrorAlert message={submitError} />

        <div>
          <div className={REGISTER_LABEL_CLASS}>训练器执行模式</div>
          <SegmentedControl
            aria-label="选择训练器执行模式"
            value={execMode}
            onValueChange={(next) => {
              if (next === "container" || next === "local_process") {
                setExecMode(next);
                setErrors((prev) => {
                  const copy = { ...prev };
                  delete copy.artifact;
                  return copy;
                });
              }
            }}
          >
            <SegmentedControlItem value="container">受管容器 (container)</SegmentedControlItem>
            <SegmentedControlItem value="local_process">
              本地隔离进程 (local_process)
            </SegmentedControlItem>
          </SegmentedControl>
          <p className={REGISTER_HINT_CLASS}>
            {execMode === "container"
              ? "生产默认模式：断网容器沙箱运行，必须绑定带 @sha256: 的不可变镜像摘要。"
              : "裸机 venv/conda 模式：无需 Docker，宿主机训练执行器须在 TRAINING_LOCAL_PLUGINS 白名单中登记同名插件与入口命令。"}
          </p>
        </div>

        {execMode === "container" && (
          <div>
            <label htmlFor={artifactId} className={REGISTER_LABEL_CLASS}>
              不可变 OCI 镜像摘要
            </label>
            <Input
              id={artifactId}
              ref={artifactRef}
              value={artifact}
              placeholder="ghcr.io/yoao-labs/trainer-ultralytics@sha256:..."
              aria-invalid={Boolean(errors.artifact)}
              aria-describedby={
                errors.artifact ? `${artifactId}-hint ${artifactId}-err` : `${artifactId}-hint`
              }
              onChange={(e) => setArtifact(e.target.value)}
              className="font-mono"
            />
            <p id={`${artifactId}-hint`} className={REGISTER_HINT_CLASS}>
              必须锁定 64 位小写 SHA-256 镜像摘要（禁止使用浮动标签）；manifest.json 内不得重复预填
              artifact。
            </p>
            {errors.artifact && (
              <p id={`${artifactId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                {errors.artifact}
              </p>
            )}
          </div>
        )}

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor={manifestId} className="text-xs font-medium text-foreground">
              训练器主清单 (<span className="font-mono">manifest.json</span>)
            </label>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => manifestFileRef.current?.click()}
            >
              <Icon name="upload" size={12} />
              导入 JSON 文件
            </Button>
            <input
              ref={manifestFileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => void handleFileUpload(setManifestJson, "manifestJson")(e)}
            />
          </div>
          <textarea
            id={manifestId}
            ref={manifestRef}
            rows={4}
            value={manifestJson}
            placeholder='{"manifest_schema":"yoao-extension-manifest/v1","extension_point":"trainer","protocol_version":"yoao-trainer/v1",...}'
            aria-invalid={Boolean(errors.manifestJson)}
            aria-describedby={
              errors.manifestJson ? `${manifestId}-hint ${manifestId}-err` : `${manifestId}-hint`
            }
            onChange={(e) => setManifestJson(e.target.value)}
            className={cn(REGISTER_TEXTAREA_CLASS, "font-mono text-xs")}
          />
          {manifestPreview && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge variant="outline">已解析清单</Badge>
              {manifestPreview.displayName && (
                <span className="text-foreground">{manifestPreview.displayName}</span>
              )}
              {manifestPreview.pluginId && (
                <span className="font-mono">{manifestPreview.pluginId}</span>
              )}
              {manifestPreview.version && (
                <span className="font-mono">v{manifestPreview.version}</span>
              )}
              {manifestPreview.frameworkId && (
                <span className="font-mono">{manifestPreview.frameworkId}</span>
              )}
            </div>
          )}
          <p id={`${manifestId}-hint`} className={REGISTER_HINT_CLASS}>
            遵循 yoao-extension-manifest/v1 规范，禁止自报 source_tier 或预填 artifact。
          </p>
          {errors.manifestJson && (
            <p id={`${manifestId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.manifestJson}
            </p>
          )}
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor={capsId} className="text-xs font-medium text-foreground">
              能力快照 (<span className="font-mono">capabilities.json</span>)
            </label>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => capsFileRef.current?.click()}
            >
              <Icon name="upload" size={12} />
              导入 JSON 文件
            </Button>
            <input
              ref={capsFileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => void handleFileUpload(setCapsJson, "capsJson")(e)}
            />
          </div>
          <textarea
            id={capsId}
            ref={capsRef}
            rows={4}
            value={capsJson}
            placeholder='{"protocol_version":"yoao-trainer/v1","framework_id":"ultralytics",...}'
            aria-invalid={Boolean(errors.capsJson)}
            aria-describedby={errors.capsJson ? `${capsId}-hint ${capsId}-err` : `${capsId}-hint`}
            onChange={(e) => setCapsJson(e.target.value)}
            className={cn(REGISTER_TEXTAREA_CLASS, "font-mono text-xs")}
          />
          <p id={`${capsId}-hint`} className={REGISTER_HINT_CLASS}>
            由训练器 <span className="font-mono">entrypoint describe</span> 输出的
            TrainerCapabilitiesV1 快照。登记后须在详情弹窗上传断网冒烟报告完成资格核验方可启用。
          </p>
          {errors.capsJson && (
            <p id={`${capsId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
              {errors.capsJson}
            </p>
          )}
        </div>

        <div className="border-t border-border pt-4">
          <SourceTierField id={tierId} value={sourceTier} onChange={setSourceTier} />
        </div>
      </form>
    </Modal>
  );
}
