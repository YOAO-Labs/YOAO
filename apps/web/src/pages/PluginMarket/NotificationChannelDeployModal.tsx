import { Hammer, Search } from "lucide-react";
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
  type PluginCatalogImageOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";

import {
  DeployerStatusBanner,
  DeployJobProgressPanel,
  type NotificationChannelConfigField,
  type NotificationChannelContainerDeployPrefill,
} from "./PluginDeployJobViews";
import type { ExternalPluginSourceTier } from "./pluginMarketTypes";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";

const CHANNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const OFFICIAL_NOTIFICATION_CONFIG_PRESETS: Readonly<
  Record<string, readonly NotificationChannelConfigField[]>
> = {
  feishu_dm: [
    {
      env: "FEISHU_APP_ID",
      title: "飞书应用 App ID",
      description: "飞书开放平台企业自建应用的 App ID（以 cli_ 开头）。",
      placeholder: "cli_a1b2c3d4e5f6",
      required: true,
    },
    {
      env: "FEISHU_APP_SECRET",
      title: "飞书应用 App Secret",
      description: "由平台加密后写入只读密钥文件挂载给容器，不落盘日志或部署摘要。",
      placeholder: "输入飞书 App Secret",
      required: true,
      secret: true,
      fileEnv: "FEISHU_APP_SECRET_FILE",
    },
    {
      env: "YOAO_PUBLIC_BASE_URL",
      title: "YOAO 平台访问根地址",
      description: "用于生成通知卡片中的任务跳转链接。",
      placeholder: "https://yoao.example.com",
      required: false,
      defaultFromHost: "public_base_url",
    },
  ],
  dingtalk_dm: [
    {
      env: "DINGTALK_APP_KEY",
      title: "钉钉应用 Client ID (AppKey)",
      description: "钉钉开放平台企业内部应用的 Client ID / AppKey。",
      placeholder: "dingxxxxxxxxxxxx",
      required: true,
    },
    {
      env: "DINGTALK_APP_SECRET",
      title: "钉钉应用 Client Secret (AppSecret)",
      description: "由平台加密后写入只读密钥文件挂载给容器。",
      placeholder: "输入钉钉 AppSecret",
      required: true,
      secret: true,
      fileEnv: "DINGTALK_APP_SECRET_FILE",
    },
    {
      env: "DINGTALK_ROBOT_CODE",
      title: "钉钉企业机器人 RobotCode",
      description: "应用内机器人能力对应的 RobotCode（通常与 Client ID 一致）。",
      placeholder: "dingxxxxxxxxxxxx",
      required: true,
    },
    {
      env: "YOAO_PUBLIC_BASE_URL",
      title: "YOAO 平台访问根地址",
      description: "用于生成通知卡片中的任务跳转链接。",
      placeholder: "https://yoao.example.com",
      required: false,
      defaultFromHost: "public_base_url",
    },
  ],
  wecom_dm: [
    {
      env: "WECOM_CORP_ID",
      title: "企业微信 CorpID",
      description: "企业微信管理后台「我的企业」页面底部的企业 ID。",
      placeholder: "wwxxxxxxxxxxxxxxxx",
      required: true,
    },
    {
      env: "WECOM_AGENT_ID",
      title: "自建应用 AgentId",
      description: "企业微信自建应用的数字 AgentId。",
      placeholder: "1000002",
      required: true,
    },
    {
      env: "WECOM_CORP_SECRET",
      title: "自建应用 Secret",
      description: "由平台加密后写入只读密钥文件挂载给容器。",
      placeholder: "输入自建应用 Secret",
      required: true,
      secret: true,
      fileEnv: "WECOM_CORP_SECRET_FILE",
    },
    {
      env: "YOAO_PUBLIC_BASE_URL",
      title: "YOAO 平台访问根地址",
      description: "用于生成通知卡片中的任务跳转链接。",
      placeholder: "https://yoao.example.com",
      required: false,
      defaultFromHost: "public_base_url",
    },
  ],
};

export function extractNotificationChannelIdFromManifest(
  rawManifestJson?: string | null,
): string | null {
  if (!rawManifestJson) return null;
  try {
    const parsed = JSON.parse(rawManifestJson) as Record<string, unknown>;
    const extension = parsed.extension as Record<string, unknown> | undefined;
    const raw = typeof extension?.channel_id === "string" ? extension.channel_id.trim() : "";
    return raw && CHANNEL_ID_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function extractNotificationConfigFieldsFromManifest(
  rawManifestJson?: string | null,
): NotificationChannelConfigField[] | null {
  if (!rawManifestJson) return null;
  try {
    const parsed = JSON.parse(rawManifestJson) as Record<string, unknown>;
    const extension = parsed.extension as Record<string, unknown> | undefined;
    const schema = extension?.config_schema as Record<string, unknown> | undefined;
    if (!schema || typeof schema !== "object") return null;
    const rawProps = schema.properties as Record<string, Record<string, unknown>> | undefined;
    if (!rawProps || typeof rawProps !== "object") return null;
    const requiredSet = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((item): item is string => typeof item === "string")
        : [],
    );
    const fields: NotificationChannelConfigField[] = [];
    for (const [key, prop] of Object.entries(rawProps)) {
      if (!prop || typeof prop !== "object") continue;
      const env = typeof prop.env === "string" ? prop.env.trim() : "";
      if (!ENV_NAME_RE.test(env)) continue;
      fields.push({
        env,
        title: typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key,
        description: typeof prop.description === "string" ? prop.description : undefined,
        placeholder: typeof prop.placeholder === "string" ? prop.placeholder : undefined,
        required: requiredSet.has(key),
        secret: Boolean(prop.secret),
        fileEnv: typeof prop.file_env === "string" ? prop.file_env.trim() : undefined,
        defaultValue: typeof prop.default === "string" ? prop.default : undefined,
        defaultFromHost:
          prop.default_from_host === "public_base_url" ? "public_base_url" : undefined,
      });
    }
    return fields.length > 0 ? fields : null;
  } catch {
    return null;
  }
}

function resolveDefaultConfigFields(
  prefill: NotificationChannelContainerDeployPrefill | null,
): readonly NotificationChannelConfigField[] {
  if (prefill?.configFields && prefill.configFields.length > 0) {
    return prefill.configFields;
  }
  const normalizedChannel = (prefill?.channelId ?? "").trim().toLowerCase();
  if (normalizedChannel && OFFICIAL_NOTIFICATION_CONFIG_PRESETS[normalizedChannel]) {
    return OFFICIAL_NOTIFICATION_CONFIG_PRESETS[normalizedChannel];
  }
  const catalog = (prefill?.catalogId ?? "").trim().toLowerCase();
  if (catalog.includes("feishu")) return OFFICIAL_NOTIFICATION_CONFIG_PRESETS.feishu_dm;
  if (catalog.includes("dingtalk")) return OFFICIAL_NOTIFICATION_CONFIG_PRESETS.dingtalk_dm;
  if (catalog.includes("wecom")) return OFFICIAL_NOTIFICATION_CONFIG_PRESETS.wecom_dm;
  return [];
}

function defaultPublicBaseUrl(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return "";
}

function formatCatalogImageOption(item: PluginCatalogImageOut): string {
  const title = item.repo_tag ?? `${item.registry_host}/${item.repository}`;
  return `${title} · ${item.digest.slice(0, 14)}`;
}

export interface NotificationChannelDeployModalProps {
  open: boolean;
  prefill: NotificationChannelContainerDeployPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  encryptionKeyConfigured: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenBuildImage?: (catalogId?: string, displayName?: string) => void;
}

export function NotificationChannelDeployModal({
  open,
  prefill,
  deployerStatus,
  statusLoading,
  encryptionKeyConfigured,
  onRefreshStatus,
  onClose,
  onJobCompleted,
  onOpenBuildImage,
}: NotificationChannelDeployModalProps): ReactNode {
  const idPrefix = useId();
  const [selectedDeployment, setSelectedDeployment] = useState("");
  const [channelId, setChannelId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [image, setImage] = useState("");
  const [hostPort, setHostPort] = useState("");
  const [rateLimit, setRateLimit] = useState("60");
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>("official");
  const [autoAllowlistHost, setAutoAllowlistHost] = useState(true);
  const [configValues, setConfigValues] = useState<Record<string, string>>({});
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [resolvingImage, setResolvingImage] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  const nodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);
  const configFields = useMemo(() => resolveDefaultConfigFields(prefill), [prefill]);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setSubmitting(false);
    setActiveJobId(null);
    setChannelId(prefill?.channelId ?? "");
    setDisplayName(prefill?.displayName ?? "");
    setImage(prefill?.image ?? "");
    setHostPort(prefill?.hostPort ? String(prefill.hostPort) : "");
    setRateLimit(String(prefill?.rateLimitPerMinute ?? 60));
    setSourceTier(prefill?.sourceTier ?? "official");
    setAutoAllowlistHost(prefill?.autoAllowlistHost ?? true);
    setSelectedDeployment(prefill?.deployment ?? "");

    const initialConfig: Record<string, string> = {};
    const initialSecrets: Record<string, string> = {};
    const hostOrigin = defaultPublicBaseUrl();
    for (const field of resolveDefaultConfigFields(prefill)) {
      if (field.secret) {
        initialSecrets[field.env] = "";
      } else if (field.defaultFromHost === "public_base_url") {
        initialConfig[field.env] = hostOrigin;
      } else {
        initialConfig[field.env] = field.defaultValue ?? "";
      }
    }
    setConfigValues(initialConfig);
    setSecretValues(initialSecrets);
  }, [open, prefill]);

  const selectedNode = useMemo(() => {
    if (selectedDeployment) {
      const hit = nodes.find((n) => n.deployment === selectedDeployment);
      if (hit) return hit;
    }
    if (prefill?.deployment) {
      const prefillHit = nodes.find((n) => n.deployment === prefill.deployment);
      if (prefillHit) return prefillHit;
    }
    return nodes.find((n) => n.available) ?? nodes[0] ?? null;
  }, [nodes, selectedDeployment, prefill?.deployment]);

  const occupiedPortSet = useMemo(
    () => new Set<number>(selectedNode?.occupied_ports ?? []),
    [selectedNode],
  );

  const freePorts = useMemo(() => {
    if (!selectedNode) return [];
    if (Array.isArray(selectedNode.free_ports)) return selectedNode.free_ports;
    return selectedNode.allowed_ports.filter((port) => !occupiedPortSet.has(port));
  }, [selectedNode, occupiedPortSet]);

  useEffect(() => {
    if (!open || !selectedNode) return;
    const ports = selectedNode.allowed_ports;
    const currentPort = Number(hostPort);
    const unavailable =
      !hostPort || !ports.includes(currentPort) || occupiedPortSet.has(currentPort);
    if (unavailable) {
      const nextPort = freePorts[0] ?? ports[0];
      if (nextPort !== undefined) {
        setHostPort(String(nextPort));
      }
    }
  }, [open, selectedNode, hostPort, freePorts, occupiedPortSet]);

  const catalogImageOptions = useMemo(() => {
    const raw = selectedNode?.catalog_images ?? [];
    const targetKey = (prefill?.catalogId ?? prefill?.channelId ?? "").trim().toLowerCase();
    return [...raw].sort((a, b) => {
      const aMatch =
        targetKey &&
        ((a.plugin_id ?? "").toLowerCase().includes(targetKey) ||
          a.repository.toLowerCase().includes(targetKey))
          ? 0
          : 1;
      const bMatch =
        targetKey &&
        ((b.plugin_id ?? "").toLowerCase().includes(targetKey) ||
          b.repository.toLowerCase().includes(targetKey))
          ? 0
          : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return (a.repo_tag ?? a.image).localeCompare(b.repo_tag ?? b.image);
    });
  }, [selectedNode, prefill?.catalogId, prefill?.channelId]);

  const handleResolveImage = async (): Promise<string | null> => {
    const raw = image.trim();
    if (!raw) {
      setErrorMsg("请先输入镜像地址（支持 repo:tag 或 repo@sha256:...）。");
      return null;
    }
    setErrorMsg(null);
    setResolvingImage(true);
    try {
      const resolved = await adminPluginDeploymentsApi.resolveImage({
        image_ref: raw,
        deployment: selectedNode?.deployment ?? null,
      });
      setImage(resolved.resolved_image);
      return resolved.resolved_image;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "解析镜像摘要失败，请检查仓库与标签。");
      return null;
    } finally {
      setResolvingImage(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);
    if (!encryptionKeyConfigured) {
      setErrorMsg(
        "后端尚未配置 NOTIFICATION_CHANNEL_ENCRYPTION_KEY，无法加密保存插件密钥与通道凭证。",
      );
      return;
    }
    if (!selectedNode || !selectedNode.available) {
      setErrorMsg(selectedNode?.reason ?? "当前没有可用的宿主机部署节点。");
      return;
    }
    const cleanChannelId = channelId.trim().toLowerCase();
    if (!CHANNEL_ID_RE.test(cleanChannelId)) {
      setErrorMsg("渠道 ID 仅支持小写字母、数字、下划线和连字符（2-63 位）。");
      return;
    }
    const portNum = Number(hostPort);
    if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
      setErrorMsg("请选择有效的宿主机端口。");
      return;
    }
    const rateNum = Number(rateLimit);
    if (!Number.isInteger(rateNum) || rateNum < 1 || rateNum > 6000) {
      setErrorMsg("每分钟限流必须为 1 到 6000 之间的整数。");
      return;
    }

    let resolvedImage = image.trim();
    if (!resolvedImage) {
      setErrorMsg("请填写或选择通知渠道插件容器镜像。");
      return;
    }
    if (!OCI_DIGEST_RE.test(resolvedImage)) {
      const next = await handleResolveImage();
      if (!next) return;
      resolvedImage = next;
    }

    const nextConfig: Record<string, string> = {};
    const nextSecrets: Record<string, string> = {};
    for (const field of configFields) {
      if (field.secret) {
        const val = (secretValues[field.env] ?? "").trim();
        if (field.required && !val) {
          setErrorMsg(`请填写必填密钥项「${field.title}」。`);
          return;
        }
        if (val) {
          nextSecrets[field.env] = val;
        }
      } else {
        const val = (configValues[field.env] ?? "").trim();
        if (field.required && !val) {
          setErrorMsg(`请填写必填配置项「${field.title}」。`);
          return;
        }
        if (val) {
          nextConfig[field.env] = val;
        }
      }
    }

    setSubmitting(true);
    try {
      const job = await adminPluginDeploymentsApi.submitJob({
        action: "deploy_notification_channel_container",
        expected_deployment: selectedNode.deployment,
        expected_runner_id: selectedNode.runner_id,
        deploy_notification_channel: {
          catalog_id: prefill?.catalogId ?? null,
          channel_id: cleanChannelId,
          display_name: displayName.trim() || null,
          image: resolvedImage,
          host_port: portNum,
          rate_limit_per_minute: rateNum,
          source_tier: sourceTier,
          description: prefill?.description ?? null,
          homepage: prefill?.homepage ?? null,
          auto_allowlist_host: autoAllowlistHost,
          config_values: nextConfig,
          secret_values: nextSecrets,
        },
      });
      setSecretValues({});
      setActiveJobId(job.id);
      onRefreshStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "提交受管通知容器部署任务失败");
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = prefill?.displayName
    ? `宿主机容器一键部署 · ${prefill.displayName}`
    : "宿主机容器一键部署通知渠道插件";

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} width={680}>
      <div className="flex flex-col gap-4">
        <DeployerStatusBanner
          deployerStatus={deployerStatus}
          statusLoading={statusLoading}
          showOfflineGuide={!activeJobId}
          selectedDeployment={selectedNode?.deployment ?? null}
          onSelectDeployment={activeJobId ? undefined : (dep) => setSelectedDeployment(dep)}
          onRefreshStatus={onRefreshStatus}
        />

        {activeJobId ? (
          <DeployJobProgressPanel
            open={open}
            jobId={activeJobId}
            onClose={onClose}
            onJobCompleted={onJobCompleted}
          />
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3.5">
            {!encryptionKeyConfigured && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                后端尚未配置 <span className="font-mono">NOTIFICATION_CHANNEL_ENCRYPTION_KEY</span>
                ，无法安全加密应用密钥与通道认证令牌。请先在 API 与 Celery Worker
                环境配置相同加密密钥后重试。
              </div>
            )}

            <p className="m-0 text-xs text-muted-foreground">
              由 <span className="font-mono">plugin-deployer</span>{" "}
              拉取摘要锁定镜像、以只读密钥文件注入企业应用凭据、自动生成随机{" "}
              <span className="font-mono">YOAO_CHANNEL_AUTH_TOKEN</span>{" "}
              并在健康检查通过后向平台注册渠道。
            </p>

            {catalogImageOptions.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">快速选择节点已构建镜像</span>
                <Select
                  label="快速选择节点已构建镜像"
                  className="w-full"
                  placeholder="从当前节点镜像列表选择（可选）"
                  value={catalogImageOptions.some((o) => o.image === image) ? image : null}
                  onValueChange={(next) => {
                    setImage(next);
                    setErrorMsg(null);
                  }}
                  items={catalogImageOptions.map((item) => ({
                    value: item.image,
                    label: formatCatalogImageOption(item),
                  }))}
                />
              </div>
            )}

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`${idPrefix}-image`}
                  className="text-xs font-medium text-foreground"
                >
                  容器镜像地址（支持解析标签为 @sha256 摘要）
                </label>
                {onOpenBuildImage && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      onClose();
                      onOpenBuildImage(prefill?.catalogId, prefill?.displayName);
                    }}
                  >
                    <Hammer size={12} />
                    从源码构建镜像
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Input
                  id={`${idPrefix}-image`}
                  value={image}
                  onChange={(e) => setImage(e.target.value)}
                  className="flex-1 font-mono"
                  placeholder="ghcr.io/yoao-labs/yoao-feishu-dm:1.0.0"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={resolvingImage || !image.trim()}
                  onClick={() => void handleResolveImage()}
                >
                  {resolvingImage ? <Spinner className="size-3.5" /> : <Search size={13} />}
                  解析摘要
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1">
                <label
                  htmlFor={`${idPrefix}-channel-id`}
                  className="text-xs font-medium text-foreground"
                >
                  渠道标识 (channel_id)
                </label>
                <Input
                  id={`${idPrefix}-channel-id`}
                  value={channelId}
                  onChange={(e) => setChannelId(e.target.value)}
                  className="font-mono"
                  placeholder="feishu_dm"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label
                  htmlFor={`${idPrefix}-display-name`}
                  className="text-xs font-medium text-foreground"
                >
                  展示名称
                </label>
                <Input
                  id={`${idPrefix}-display-name`}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="飞书企业自建应用"
                />
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">宿主机端口</span>
                {selectedNode && selectedNode.allowed_ports.length > 0 ? (
                  <Select
                    label="宿主机端口"
                    className="w-full"
                    value={hostPort || null}
                    onValueChange={(next) => setHostPort(next)}
                    items={selectedNode.allowed_ports.map((port) => {
                      const occupied = occupiedPortSet.has(port);
                      return {
                        value: String(port),
                        label: occupied ? `${port}（已占用）` : `${port}（空闲）`,
                      };
                    })}
                  />
                ) : (
                  <Input
                    value={hostPort}
                    onChange={(e) => setHostPort(e.target.value)}
                    className="font-mono"
                    placeholder="18100"
                  />
                )}
              </div>
            </div>

            {configFields.length > 0 && (
              <div className="flex flex-col gap-2.5 border-t border-border pt-3">
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium text-foreground">
                    企业应用凭据与运行参数
                  </span>
                  <span className="text-xs text-muted-foreground">
                    密钥项仅在单次部署时加密送往目标部署节点，不保存在浏览器或任务历史中。
                  </span>
                </div>
                <div className="flex flex-col gap-3">
                  {configFields.map((field) => {
                    const fieldId = `${idPrefix}-cfg-${field.env}`;
                    const hintId = `${fieldId}-hint`;
                    const value = field.secret
                      ? (secretValues[field.env] ?? "")
                      : (configValues[field.env] ?? "");
                    return (
                      <div key={field.env} className="flex flex-col gap-1">
                        <label htmlFor={fieldId} className="text-xs font-medium text-foreground">
                          {field.title}
                          {field.required && <span className="ml-0.5 text-status-danger">*</span>}
                          <span className="ml-1.5 font-mono font-normal text-muted-foreground">
                            {field.env}
                          </span>
                        </label>
                        <Input
                          id={fieldId}
                          type={field.secret ? "password" : "text"}
                          autoComplete={field.secret ? "new-password" : "off"}
                          value={value}
                          placeholder={field.placeholder ?? ""}
                          aria-describedby={field.description ? hintId : undefined}
                          className={field.secret ? undefined : "font-mono"}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            if (field.secret) {
                              setSecretValues((prev) => ({ ...prev, [field.env]: nextVal }));
                            } else {
                              setConfigValues((prev) => ({ ...prev, [field.env]: nextVal }));
                            }
                          }}
                        />
                        {field.description && (
                          <p id={hintId} className="m-0 text-xs text-muted-foreground">
                            {field.description}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 border-t border-border pt-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor={`${idPrefix}-rate`} className="text-xs font-medium text-foreground">
                  全局限流（次 / 分钟）
                </label>
                <Input
                  id={`${idPrefix}-rate`}
                  type="number"
                  min={1}
                  max={6000}
                  value={rateLimit}
                  onChange={(e) => setRateLimit(e.target.value)}
                  className="font-mono"
                />
              </div>
              <div className="flex items-end pb-1.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={autoAllowlistHost}
                    onCheckedChange={(checked) => setAutoAllowlistHost(Boolean(checked))}
                  />
                  <span>自动放行节点主机至通知渠道出网白名单</span>
                </label>
              </div>
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {errorMsg}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
              <Button type="button" size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={submitting || !encryptionKeyConfigured || !selectedNode?.available}
              >
                {submitting ? <Spinner className="size-3.5" /> : null}
                一键拉起并注册渠道
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
