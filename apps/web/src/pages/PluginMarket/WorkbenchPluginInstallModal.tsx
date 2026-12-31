import { useEffect, useId, useState } from "react";
import { ShieldAlert } from "lucide-react";

import {
  workbenchPluginsApi,
  type WorkbenchPluginInstallationOut,
  type WorkbenchPluginPreflightOut,
  type WorkbenchPluginSource,
} from "@/api/workbenchPlugins";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";

export interface WorkbenchPluginInstallModalProps {
  open: boolean;
  upgradeTarget?: WorkbenchPluginInstallationOut | null;
  initialSource?: WorkbenchPluginSource;
  onClose: () => void;
  onInstalled: (installation: WorkbenchPluginInstallationOut) => void;
}

type BundleRequest = { file: File } | WorkbenchPluginSource;
type CheckedBundle = {
  file: File;
  source: string;
  preflight: WorkbenchPluginPreflightOut;
};

export function WorkbenchPluginInstallModal(props: WorkbenchPluginInstallModalProps) {
  if (!props.open) return null;
  return (
    <InstallForm
      key={JSON.stringify([props.upgradeTarget?.installation_id, props.initialSource])}
      {...props}
    />
  );
}

function InstallForm({
  upgradeTarget,
  initialSource,
  onClose,
  onInstalled,
}: WorkbenchPluginInstallModalProps) {
  const inputId = useId();
  const installationId = upgradeTarget?.installation_id;
  const previousSource = upgradeTarget?.install_source ?? "";
  const [url, setUrl] = useState(
    initialSource?.url ?? (/^(https?:\/\/|github:)/i.test(previousSource) ? previousSource : ""),
  );
  const [request, setRequest] = useState<BundleRequest | null>(initialSource ?? null);
  const [checked, setChecked] = useState<CheckedBundle | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const preflighting = Boolean(request && !checked && !error);
  const busy = installing || preflighting;

  const select = (next: BundleRequest | null) => {
    setRequest(next);
    setChecked(null);
    setError(null);
  };

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    const check = async () => {
      try {
        const file =
          "file" in request ? request.file : await workbenchPluginsApi.download(request, signal);
        if (signal.aborted) return;
        const source = "file" in request ? "offline_bundle" : request.url;
        const preflight = installationId
          ? await workbenchPluginsApi.updatePreflight(installationId, file, source)
          : await workbenchPluginsApi.preflight(file, source);
        if (!signal.aborted) setChecked({ file, source, preflight });
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : "预检失败，请重试。");
      }
    };
    void check();
    return () => controller.abort();
  }, [request, installationId]);

  const preflight = checked?.preflight;
  const confirmation = preflight?.confirmation;
  const canInstall = preflight?.can_install && confirmation?.can_install && !preflight.is_downgrade;
  const reasons = preflight?.ui_approval_diff?.expansion_reasons;
  const changes = Array.isArray(reasons) ? reasons.filter((item) => typeof item === "string") : [];
  const details = confirmation?.technical_details;
  const confirm = async () => {
    if (!checked || !canInstall || installing) return;
    const { file, source } = checked;
    const digest = checked.preflight.preflight_digest;
    setInstalling(true);
    setError(null);
    try {
      const saved = installationId
        ? await workbenchPluginsApi.update(installationId, file, digest, true, source)
        : await workbenchPluginsApi.install(file, digest, source);
      onInstalled(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : "安装失败，请重新检查插件包。");
      setInstalling(false);
    }
  };

  const close = () => {
    if (!installing) onClose();
  };
  const action = upgradeTarget ? "更新" : "安装";
  return (
    <Modal
      open
      onClose={close}
      title={
        upgradeTarget
          ? `更新工作台插件：${upgradeTarget.display_name || upgradeTarget.plugin_id}`
          : "安装纯前端工作台插件"
      }
      width={560}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            size="sm"
            disabled={installing}
            onClick={close}
            data-testid="workbench-install-cancel"
          >
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!canInstall || busy}
            onClick={() => void confirm()}
            data-agent-confirm={`批准并${action}此版本的工作台插件`}
            data-testid="workbench-install-confirm"
          >
            {installing && <Spinner className="size-3.5" />}
            同意并{action}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3 text-sm [overflow-wrap:anywhere]">
        {!initialSource && (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={inputId} className="font-medium">
                本地插件包（.zip、.tar.gz 或 .tgz）
              </label>
              <Input
                id={inputId}
                type="file"
                accept=".zip,.tar.gz,.tgz"
                disabled={busy}
                data-testid="workbench-bundle-file-input"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  setUrl("");
                  if (!/\.(zip|tar\.gz|tgz)$/i.test(file.name)) {
                    select(null);
                    setError("请选择 .zip、.tar.gz 或 .tgz 格式的插件包。");
                    return;
                  }
                  select({ file });
                }}
              />
            </div>
            <form
              className="flex flex-col gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                if (!busy && url.trim()) select({ url: url.trim() });
              }}
            >
              <label htmlFor={`${inputId}-url`} className="font-medium">
                或从链接{action}
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id={`${inputId}-url`}
                  value={url}
                  disabled={busy}
                  placeholder="仓库、manifest.json 或插件包直链"
                  onChange={(event) => {
                    setUrl(event.target.value);
                    select(null);
                  }}
                />
                <Button type="submit" size="sm" disabled={busy || !url.trim()}>
                  核验链接
                </Button>
              </div>
            </form>
          </>
        )}
        {preflighting ? (
          <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner className="size-4 shrink-0" /> 正在核验清单、签名与脚本…
          </p>
        ) : (
          !checked &&
          !error && (
            <p className="text-xs text-muted-foreground">
              预检不会运行插件脚本。安装后，需在指定项目中启用面板。
            </p>
          )
        )}
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 text-xs text-status-danger"
            data-testid="workbench-install-error"
          >
            <ShieldAlert className="size-4 shrink-0" />
            <span>{error}</span>
            {initialSource && !checked && (
              <Button size="xs" onClick={() => select({ ...initialSource })}>
                重试
              </Button>
            )}
          </div>
        )}
        {checked && preflight && confirmation && details && (
          <div className="flex flex-col gap-3" data-testid="workbench-preflight-summary">
            <div className="flex flex-col gap-1 border-t border-border pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold">
                  {upgradeTarget
                    ? `${upgradeTarget.version} → ${details.version || "未知版本"}`
                    : confirmation.headline}
                </h3>
                {!upgradeTarget && details.version && <span>v{details.version}</span>}
                {!canInstall ? (
                  <Badge variant="danger">已阻止{action}</Badge>
                ) : confirmation.publisher_verified ? (
                  <Badge variant="success">已核实发布者</Badge>
                ) : (
                  <Badge variant="warning">发布者未经核实</Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                发布者：{confirmation.publisher || "未知"} · {details.plugin_id}
              </p>
              <p className="text-xs text-muted-foreground">
                来源：
                {checked.source === "offline_bundle"
                  ? `本地文件 ${checked.file.name}`
                  : checked.source}
              </p>
              {confirmation.targets.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  运行端：
                  {confirmation.targets
                    .map((t) => (t === "desktop" ? "桌面端" : "网页端"))
                    .join("、")}
                </p>
              )}
            </div>
            {!canInstall ? (
              <div
                role="alert"
                className="text-xs text-status-danger"
                data-testid="workbench-install-blocked"
              >
                <p>
                  {preflight.block_message ||
                    confirmation.block_message ||
                    "安装包未通过安全校验。"}
                </p>
                <p>{preflight.remediation || confirmation.remediation}</p>
              </div>
            ) : (
              <>
                <div className="grid gap-3 text-xs sm:grid-cols-2">
                  <div>
                    <h4 className="font-medium">项目启用后可读取的数据</h4>
                    <p className="text-muted-foreground">
                      {confirmation.data_access_items.join("、") || "仅基础上下文"}
                    </p>
                  </div>
                  <div>
                    <h4 className="font-medium">面板可请求的操作</h4>
                    <p className="text-muted-foreground">
                      {confirmation.action_items.join("、") || "仅本地计算与展示"}
                    </p>
                  </div>
                </div>
                {changes.length > 0 && (
                  <div className="text-xs text-status-caution" data-testid="workbench-update-diff">
                    <h4 className="font-medium">本次更新变化</h4>
                    <ul className="list-disc ps-4">
                      {changes.map((reason) => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="flex flex-col gap-1 text-xs" data-testid="workbench-install-prompt">
                  <p
                    className={
                      confirmation.publisher_verified
                        ? "text-status-positive"
                        : "text-status-caution"
                    }
                  >
                    {confirmation.trust_notice}
                  </p>
                  <p>
                    面板在本地隔离运行，不能直接修改标注或读取原图。只批准本次{action}
                    ，不授权其他版本或插件。
                  </p>
                </div>
              </>
            )}
            <details
              className="border-t border-border pt-2 text-xs"
              data-testid="workbench-technical-details"
            >
              <summary className="cursor-pointer font-medium text-muted-foreground">
                查看签名与摘要
              </summary>
              <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt>签名密钥指纹</dt>
                <dd className="break-all font-mono">{details.key_fingerprint || "—"}</dd>
                <dt>清单摘要</dt>
                <dd className="break-all font-mono">{details.manifest_sha256 || "—"}</dd>
                <dt>安装包摘要</dt>
                <dd className="break-all font-mono">{preflight.bundle_sha256}</dd>
              </dl>
            </details>
          </div>
        )}
      </div>
    </Modal>
  );
}
