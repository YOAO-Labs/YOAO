import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";

import {
  adminFormatAdaptersApi,
  type FormatAdapterPluginRecord,
  type StagedFormatAdapterBundleOut,
} from "@/api/adminFormatAdapters";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import { FormatMediaBadges } from "./BuiltinFormatVariants";
import { BUILTIN_CAPABILITY_LABELS, type PlatformRegisterPrefill } from "./pluginMarketTypes";
import {
  REGISTER_FIELD_ERROR_CLASS,
  REGISTER_HINT_CLASS,
  REGISTER_LABEL_CLASS,
  RegisterPrefillSourceBanner,
  RegisterSubmitErrorAlert,
} from "./pluginRegisterFormHelpers";

type InstallSourceMode = "upload" | "url";

const ISOLATION_BACKEND_LABELS: Readonly<
  Record<StagedFormatAdapterBundleOut["isolation_backend"], string>
> = {
  official_unshare_net: "官方无网命名空间子进程 (unshare)",
  official_macos_sandbox: "官方 macOS Seatbelt 沙箱 (sandbox-exec)",
  official_windows_appcontainer: "官方 Windows AppContainer 沙箱",
  official_restricted_subprocess: "官方受限子进程 (stdio)",
  third_party_bwrap: "第三方 Bubblewrap 沙箱 (bwrap)",
  third_party_macos_sandbox: "第三方 macOS Seatbelt 沙箱 (sandbox-exec)",
  third_party_windows_appcontainer: "第三方 Windows AppContainer 沙箱",
  third_party_runner_container: "第三方隔离执行容器",
  unavailable: "当前环境无可用隔离后端",
};

const ACCEPTED_ARCHIVE_EXTENSIONS = [".zip", ".tar.gz", ".tgz"] as const;

function hasAcceptedArchiveExtension(filename: string): boolean {
  const lower = filename.trim().toLowerCase();
  return ACCEPTED_ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function validateBundleUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "请填写插件压缩包或 GitHub 仓库/子目录链接。";
  }
  if (/\s/.test(trimmed)) {
    return "链接不能包含空白字符。";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "仅支持 http:// 或 https:// 协议的插件包链接。";
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return "链接必须包含有效主机名且不能内嵌用户名或凭据。";
    }
    return null;
  } catch {
    return "链接格式无效，请输入完整的归档直链或 GitHub 仓库链接。";
  }
}

function resolveInitialPrefillUrl(prefill: PlatformRegisterPrefill | null | undefined): string {
  const candidate = prefill?.sourceUrl?.trim() || prefill?.homepage?.trim() || "";
  if (/^https?:\/\//i.test(candidate)) return candidate;
  return "";
}

export interface FormatAdapterInstallModalProps {
  open: boolean;
  prefill?: PlatformRegisterPrefill | null;
  existingRecords?: readonly FormatAdapterPluginRecord[];
  onClose: () => void;
  onInstalled: (record: FormatAdapterPluginRecord) => Promise<void> | void;
}

export function FormatAdapterInstallModal({
  open,
  prefill = null,
  existingRecords = [],
  onClose,
  onInstalled,
}: FormatAdapterInstallModalProps): ReactNode {
  const idPrefix = useId();
  const stageFormId = useId();

  const initialPrefillUrl = resolveInitialPrefillUrl(prefill);
  const [sourceMode, setSourceMode] = useState<InstallSourceMode>(
    initialPrefillUrl ? "url" : "upload",
  );
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [urlInput, setUrlInput] = useState(initialPrefillUrl);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [staging, setStaging] = useState(false);
  const [staged, setStaged] = useState<StagedFormatAdapterBundleOut | null>(null);
  const [installing, setInstalling] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const prefillUrl = resolveInitialPrefillUrl(prefill);
    setSourceMode(prefillUrl ? "url" : "upload");
    setSelectedFile(null);
    setUrlInput(prefillUrl);
    setFieldError(null);
    setRequestError(null);
    setStaging(false);
    setStaged(null);
    setInstalling(false);
  }, [open, prefill]);

  const existingAdapter = staged
    ? (existingRecords.find(
        (record) => record.format_id === staged.format_id && record.status !== "retired",
      ) ?? null)
    : null;

  const busy = staging || installing;

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    setSelectedFile(file);
    setStaged(null);
    setRequestError(null);
    if (file && !hasAcceptedArchiveExtension(file.name)) {
      setFieldError("仅支持 .zip、.tar.gz 或 .tgz 格式的插件包。");
    } else {
      setFieldError(null);
    }
  };

  const handleStage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFieldError(null);
    setRequestError(null);

    if (sourceMode === "upload") {
      if (!selectedFile) {
        setFieldError("请先选择 .zip、.tar.gz 或 .tgz 插件包文件。");
        fileInputRef.current?.focus();
        return;
      }
      if (!hasAcceptedArchiveExtension(selectedFile.name)) {
        setFieldError("仅支持 .zip、.tar.gz 或 .tgz 格式的插件包。");
        fileInputRef.current?.focus();
        return;
      }
      setStaging(true);
      try {
        const result = await adminFormatAdaptersApi.uploadBundle(selectedFile);
        setStaged(result);
      } catch (err) {
        setRequestError(
          err instanceof Error ? err.message : "插件包上传与校验失败，请检查包结构后重试。",
        );
      } finally {
        setStaging(false);
      }
      return;
    }

    const urlErr = validateBundleUrl(urlInput);
    if (urlErr) {
      setFieldError(urlErr);
      urlInputRef.current?.focus();
      return;
    }
    setStaging(true);
    try {
      const result = await adminFormatAdaptersApi.stageBundleUrl(urlInput.trim());
      setStaged(result);
    } catch (err) {
      setRequestError(
        err instanceof Error ? err.message : "从链接拉取并校验插件包失败，请检查地址与网络。",
      );
    } finally {
      setStaging(false);
    }
  };

  const handleConfirmInstall = async () => {
    if (!staged) return;
    setRequestError(null);
    setInstalling(true);
    try {
      const record = await adminFormatAdaptersApi.installBundle({
        bundle_id: staged.bundle_id,
        confirmation_digest: staged.confirmation_digest,
        activate: true,
        ...(existingAdapter
          ? {
              replace_existing: true,
              expected_installation_id: existingAdapter.installation_id ?? null,
              expected_revision: existingAdapter.revision,
            }
          : {}),
      });
      await Promise.resolve(onInstalled(record));
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : "格式插件安装失败，请刷新状态后重试。");
    } finally {
      setInstalling(false);
    }
  };

  const fileInputId = `${idPrefix}-bundle-file`;
  const urlInputId = `${idPrefix}-bundle-url`;
  const modalTitle = prefill?.displayName
    ? `安装格式插件包 · ${prefill.displayName}`
    : "安装格式插件包";

  const stagedPermissions = staged?.permissions ?? [];
  const stagedMediaTypes = staged?.media_types ?? [];
  const stagedCapabilities = staged?.capabilities ?? [];
  const stagedEntrypoint = staged?.entrypoint ?? [];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      width={640}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {staged
              ? "核对清单摘要、宿主权限与隔离状态后再确认安装。"
              : "插件包通过 yoao-format-adapter/stdio-v1 离线预检，暂存阶段不会执行插件代码。"}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
              取消
            </Button>
            {staged ? (
              <Button
                type="button"
                variant="primary"
                disabled={busy}
                onClick={() => void handleConfirmInstall()}
              >
                {installing ? (
                  <>
                    <Spinner className="size-3.5" />
                    正在安装…
                  </>
                ) : existingAdapter ? (
                  "确认替换并启用"
                ) : (
                  "确认安装并启用"
                )}
              </Button>
            ) : (
              <Button type="submit" form={stageFormId} variant="primary" disabled={busy}>
                {staging ? (
                  <>
                    <Spinner className="size-3.5" />
                    正在校验插件包…
                  </>
                ) : sourceMode === "upload" ? (
                  "上传并预检"
                ) : (
                  "拉取并预检"
                )}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <RegisterPrefillSourceBanner sourceUrl={prefill?.sourceUrl} />
        <RegisterSubmitErrorAlert message={requestError} />

        <div className="flex items-center justify-between gap-2">
          <SegmentedControl
            aria-label="选择格式插件包来源"
            value={sourceMode}
            onValueChange={(next) => {
              if (next !== "upload" && next !== "url") return;
              setSourceMode(next);
              setFieldError(null);
              setRequestError(null);
              setStaged(null);
            }}
          >
            <SegmentedControlItem value="upload">上传插件包</SegmentedControlItem>
            <SegmentedControlItem value="url">从链接安装</SegmentedControlItem>
          </SegmentedControl>
        </div>

        <form
          id={stageFormId}
          noValidate
          onSubmit={(event) => void handleStage(event)}
          className="flex flex-col gap-3"
        >
          {sourceMode === "upload" ? (
            <div>
              <label htmlFor={fileInputId} className={REGISTER_LABEL_CLASS}>
                插件归档文件（.zip / .tar.gz / .tgz）
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  id={fileInputId}
                  ref={fileInputRef}
                  type="file"
                  accept=".zip,.tar.gz,.tgz,application/zip,application/gzip"
                  disabled={busy}
                  aria-invalid={Boolean(fieldError)}
                  aria-describedby={
                    fieldError ? `${fileInputId}-hint ${fileInputId}-err` : `${fileInputId}-hint`
                  }
                  onChange={handleFileChange}
                  className="block min-w-0 flex-1 text-sm text-foreground file:mr-3 file:h-(--sc-ctrl-h-sm) file:cursor-pointer file:rounded-md file:border file:border-border file:bg-secondary file:px-(--sc-ctrl-px-sm) file:text-xs file:font-medium file:text-foreground hover:file:bg-accent"
                />
                {staged && (
                  <Button type="submit" size="sm" variant="default" disabled={busy}>
                    重新预检
                  </Button>
                )}
              </div>
              <p id={`${fileInputId}-hint`} className={REGISTER_HINT_CLASS}>
                选择包含 <span className="font-mono text-foreground">manifest.json</span> 的{" "}
                <span className="font-mono text-foreground">yoao-format-adapter/stdio-v1</span>{" "}
                格式插件归档包，无需 Docker 或独立 HTTP 服务。
              </p>
              {fieldError && (
                <p id={`${fileInputId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                  {fieldError}
                </p>
              )}
            </div>
          ) : (
            <div>
              <label htmlFor={urlInputId} className={REGISTER_LABEL_CLASS}>
                插件包归档链接或 GitHub 仓库 / 子目录链接
              </label>
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <Input
                    id={urlInputId}
                    ref={urlInputRef}
                    type="url"
                    value={urlInput}
                    disabled={busy}
                    placeholder="https://github.com/owner/repo/tree/main/plugins/my-format 或 .tar.gz 归档直链"
                    aria-invalid={Boolean(fieldError)}
                    aria-describedby={
                      fieldError ? `${urlInputId}-hint ${urlInputId}-err` : `${urlInputId}-hint`
                    }
                    onChange={(event) => {
                      setUrlInput(event.target.value);
                      setStaged(null);
                      setRequestError(null);
                      if (fieldError) setFieldError(null);
                    }}
                    className="font-mono"
                  />
                </div>
                {staged && (
                  <Button type="submit" size="sm" variant="default" disabled={busy}>
                    重新预检
                  </Button>
                )}
              </div>
              <p id={`${urlInputId}-hint`} className={REGISTER_HINT_CLASS}>
                支持公开压缩包链接或 GitHub 仓库/子路径链接；服务端将下载至暂存区校验摘要与{" "}
                <span className="font-mono text-foreground">manifest.json</span>。
              </p>
              {fieldError && (
                <p id={`${urlInputId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                  {fieldError}
                </p>
              )}
            </div>
          )}
        </form>

        {staged && (
          <section
            aria-label="已预检的格式插件包详情"
            className="flex flex-col gap-3 border-t border-border pt-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="success" dot>
                    预检通过
                  </Badge>
                  <span className="text-sm font-semibold text-foreground">
                    {staged.display_name}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">v{staged.version}</span>
                </div>
                {staged.description && (
                  <p className="m-0 text-xs text-muted-foreground">{staged.description}</p>
                )}
              </div>
              <Badge variant="outline" className="font-mono">
                {staged.protocol_version}
              </Badge>
            </div>

            <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs max-sm:grid-cols-1">
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="text-muted-foreground">插件标识 (plugin_id)</dt>
                <dd className="m-0 break-all font-mono text-foreground">{staged.plugin_id}</dd>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="text-muted-foreground">格式标识 (format_id)</dt>
                <dd className="m-0 break-all font-mono text-foreground">{staged.format_id}</dd>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="text-muted-foreground">执行入口 (entrypoint)</dt>
                <dd className="m-0 break-all font-mono text-foreground">
                  {stagedEntrypoint.length > 0 ? stagedEntrypoint.join(" ") : "—"}
                </dd>
              </div>
              <div className="flex min-w-0 flex-col gap-0.5">
                <dt className="text-muted-foreground">数据访问范围 (data_scope)</dt>
                <dd className="m-0 break-all text-foreground">{staged.data_scope}</dd>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <dt className="text-muted-foreground">支持模态</dt>
                <dd className="m-0">
                  {stagedMediaTypes.length > 0 ? (
                    <FormatMediaBadges mediaTypes={stagedMediaTypes} />
                  ) : (
                    <span className="text-muted-foreground">未声明</span>
                  )}
                </dd>
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <dt className="text-muted-foreground">声明能力</dt>
                <dd className="m-0 flex flex-wrap gap-1">
                  {stagedCapabilities.length > 0 ? (
                    stagedCapabilities.map((cap) => (
                      <Badge key={cap} variant="outline">
                        {BUILTIN_CAPABILITY_LABELS[cap] ?? cap}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-muted-foreground">未声明</span>
                  )}
                </dd>
              </div>
              <div className="col-span-2 flex min-w-0 flex-col gap-0.5 max-sm:col-span-1">
                <dt className="text-muted-foreground">源码内容摘要 (source_digest)</dt>
                <dd className="m-0 flex items-center gap-1.5">
                  <span className="min-w-0 break-all font-mono text-foreground">
                    {staged.source_digest}
                  </span>
                  <CopyValueButton value={staged.source_digest} kind="hash" label="复制源码摘要" />
                </dd>
              </div>
            </dl>

            <div className="flex flex-col gap-1.5 border-t border-border pt-3">
              <div className="text-xs font-medium text-foreground">宿主执行权限声明</div>
              {stagedPermissions.length > 0 ? (
                <ul className="m-0 list-disc space-y-1 pl-4 text-xs text-body">
                  {stagedPermissions.map((permission) => (
                    <li key={permission}>{permission}</li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 text-xs text-muted-foreground">无额外宿主权限声明。</p>
              )}
            </div>

            <div className="flex flex-col gap-1.5 border-t border-border pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">沙箱隔离状态</span>
                <Badge variant={staged.isolation_available ? "success" : "warning"} dot>
                  {ISOLATION_BACKEND_LABELS[staged.isolation_backend]}
                </Badge>
              </div>
              {!staged.isolation_available && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-status-caution bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
                >
                  <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="font-medium">当前宿主机隔离执行后端不可用</span>
                    <span>
                      {staged.isolation_unavailable_reason ||
                        "当前环境缺少第三方格式插件隔离执行后端，导入导出运行将在隔离后端就绪前被阻断。"}
                    </span>
                    <span className="text-muted-foreground">
                      你仍可完成插件包暂存或安装登记，但在隔离后端就绪前无法实际执行该第三方插件。
                    </span>
                  </div>
                </div>
              )}
            </div>

            {existingAdapter && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-md border border-status-caution bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
              >
                <Icon name="info" size={14} className="mt-0.5 shrink-0" />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium">
                    格式「{existingAdapter.display_name}」（
                    <span className="font-mono">{existingAdapter.format_id}</span> · r
                    {existingAdapter.revision}）已存在未退役实例
                  </span>
                  <span>确认安装将按当前修订版本原子替换现有安装并生成新的安装身份。</span>
                </div>
              </div>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}
