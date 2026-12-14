import { useEffect, type ReactNode } from "react";
import { Link } from "react-router-dom";

import MarkdownView from "@/components/markdown/MarkdownView";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/shadcn/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon, type IconName } from "@/components/ui/Icon";
import { listStyles } from "@/components/ui/listStyles";
import { useElementStyle } from "@/components/ui/useElementStyle";

import { STATUS_BADGE_META } from "./PluginMarketModals";
import {
  validateThemeContrast,
  type BackendExtensionPoint,
  type PluginCategory,
  type PluginDetailTab,
  type PublicBackendPluginStatusItem,
  type StaticCatalogPluginManifest,
  type UserNotificationChannelRecord,
} from "./pluginMarketTypes";
import { resolveCatalogPluginInspection } from "./urlPluginRegistry";

const CATEGORY_LABELS: Record<PluginCategory, string> = {
  ui_theme: "外观主题",
  workbench_preset: "工作台预设",
  notification_channel: "通知渠道",
  inference: "推理模型",
  trainer: "训练框架",
  format_adapter: "数据格式",
};

const CATEGORY_ICONS: Record<PluginCategory, IconName> = {
  ui_theme: "brush",
  workbench_preset: "slidersHorizontal",
  notification_channel: "bell",
  inference: "bot",
  trainer: "listStart",
  format_adapter: "layers",
};

function ColorSwatch({ hex }: { hex: string }) {
  const ref = useElementStyle<HTMLSpanElement>({ backgroundColor: hex });
  return (
    <span
      ref={ref}
      aria-hidden="true"
      className="inline-block size-3.5 shrink-0 rounded-xs border border-border align-middle"
    />
  );
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export interface PluginDetailViewProps {
  item: StaticCatalogPluginManifest;
  activeTab: PluginDetailTab;
  returnTabLabel: string;
  isManager: boolean;
  isSuperAdmin: boolean;
  backendMatch: PublicBackendPluginStatusItem | null;
  isThemeActive: boolean;
  isPresetInstalled: boolean;
  userChannel: UserNotificationChannelRecord | null;
  onBack: () => void;
  onTabChange: (tab: PluginDetailTab) => void;
  onToggleTheme: () => void;
  onTogglePreset: () => void;
  onOpenBind: (channelId: string) => void;
  onOpenGovernance: (ext: BackendExtensionPoint) => void;
  onOpenRegister: (ext: BackendExtensionPoint) => void;
  onRemoveUrlPlugin?: (catalogId: string) => void;
}

export function PluginDetailView({
  item,
  activeTab,
  returnTabLabel,
  isManager,
  isSuperAdmin,
  backendMatch,
  isThemeActive,
  isPresetInstalled,
  userChannel,
  onBack,
  onTabChange,
  onToggleTheme,
  onTogglePreset,
  onOpenBind,
  onOpenGovernance,
  onOpenRegister,
  onRemoveUrlPlugin,
}: PluginDetailViewProps): ReactNode {
  const inspection = resolveCatalogPluginInspection(item);
  const isPersonalFrontend = item.category === "ui_theme" || item.category === "workbench_preset";
  const isNotif = item.category === "notification_channel";
  const backendActive = backendMatch?.status === "active" || backendMatch?.status === "enabled";

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        const openDialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
        if (!openDialog) {
          event.preventDefault();
          onBack();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack]);

  let statusBadge: ReactNode;
  if (item.category === "ui_theme") {
    statusBadge = isThemeActive ? (
      <Badge variant="success" dot>
        个人已启用
      </Badge>
    ) : (
      <Badge variant="outline">个人免审批可用</Badge>
    );
  } else if (item.category === "workbench_preset") {
    statusBadge = isPresetInstalled ? (
      <Badge variant="success" dot>
        已应用到工作台
      </Badge>
    ) : (
      <Badge variant="outline">个人免审批可用</Badge>
    );
  } else if (isNotif && userChannel?.bound) {
    statusBadge = (
      <Badge variant={userChannel.verified_at ? "success" : "warning"} dot>
        {userChannel.verified_at ? "我已绑定" : "待核验地址"}
      </Badge>
    );
  } else if (backendMatch) {
    const meta = STATUS_BADGE_META[backendMatch.status];
    statusBadge = (
      <Badge variant={meta.variant} dot={meta.dot}>
        平台{meta.label}
      </Badge>
    );
  } else {
    statusBadge = <Badge variant="default">平台未部署</Badge>;
  }

  let primaryAction: ReactNode = null;
  if (item.category === "ui_theme") {
    primaryAction = (
      <Button
        type="button"
        size="sm"
        variant={isThemeActive ? "default" : "primary"}
        onClick={onToggleTheme}
      >
        <Icon name="brush" size={13} />
        {isThemeActive ? "恢复默认主题" : "启用主题"}
      </Button>
    );
  } else if (item.category === "workbench_preset") {
    primaryAction = (
      <Button
        type="button"
        size="sm"
        variant={isPresetInstalled ? "default" : "primary"}
        onClick={onTogglePreset}
      >
        <Icon name="slidersHorizontal" size={13} />
        {isPresetInstalled ? "移除工作台预设" : "应用到我的工作台"}
      </Button>
    );
  } else if (isNotif) {
    if (backendActive && backendMatch) {
      primaryAction = (
        <Button
          type="button"
          size="sm"
          variant={userChannel?.bound ? "default" : "primary"}
          onClick={() => onOpenBind(backendMatch.plugin_id)}
        >
          <Icon name="bell" size={13} />
          {userChannel?.bound ? "管理个人接收地址" : "绑定我的接收账号"}
        </Button>
      );
    } else if (isSuperAdmin) {
      primaryAction = (
        <Button
          type="button"
          size="sm"
          variant="primary"
          onClick={() => onOpenRegister("notification_channel")}
        >
          <Icon name="plus" size={13} />
          部署通知渠道服务
        </Button>
      );
    }
  } else if (isSuperAdmin) {
    primaryAction = backendMatch ? (
      <Button
        type="button"
        size="sm"
        variant="primary"
        onClick={() => onOpenGovernance(item.backendBinding.extensionPoint)}
      >
        <Icon name="shield" size={13} />
        在治理台查看实例
      </Button>
    ) : item.backendBinding.supportsWebDirectRegistration ? (
      <Button
        type="button"
        size="sm"
        variant="primary"
        onClick={() => onOpenRegister(item.backendBinding.extensionPoint)}
      >
        <Icon name="plus" size={13} />
        直连注册服务端点
      </Button>
    ) : null;
  } else if (
    isManager &&
    backendActive &&
    item.backendBinding.projectActionHref &&
    item.backendBinding.projectActionLabel
  ) {
    primaryAction = (
      <Link
        to={item.backendBinding.projectActionHref}
        className="inline-flex h-(--sc-ctrl-h-sm) items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md border border-border bg-card px-(--sc-ctrl-px-sm) text-sm leading-none font-medium text-foreground no-underline hover:bg-accent"
      >
        {item.backendBinding.projectActionLabel}
        <Icon name="arrowRight" size={13} />
      </Link>
    );
  }

  const validFilesCount = inspection.files.filter((file) => file.status === "valid").length;
  const contrastReport =
    item.category === "ui_theme" ? validateThemeContrast(item.themePayload) : null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="xs" variant="ghost" onClick={onBack}>
          <Icon name="arrowLeft" size={13} />
          返回{returnTabLabel}
        </Button>

        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {item.installedFromUrl ? (
            <Badge variant="ai" dot>
              URL 第三方检出
            </Badge>
          ) : (
            <Badge variant="outline">内置版本化目录</Badge>
          )}
          <span className="font-mono">{inspection.normalizedSource}</span>
          <CopyValueButton value={inspection.sourceUrl} label="插件源 URL" />
        </div>
      </div>

      <section className="flex flex-col gap-3 border-b border-border pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Icon
                name={CATEGORY_ICONS[item.category]}
                size={20}
                className="shrink-0 text-foreground"
              />
              <h1 className="m-0 text-heading font-semibold text-foreground">{item.displayName}</h1>
              <span className="font-mono text-xs text-muted-foreground">v{item.version}</span>
              {statusBadge}
            </div>
            <p className="m-0 max-w-3xl text-sm text-body">{item.summary}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {item.installedFromUrl && onRemoveUrlPlugin && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onRemoveUrlPlugin(item.catalogId)}
              >
                <Icon name="trash" size={13} />
                移除此 URL 插件
              </Button>
            )}
            {primaryAction}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
          <span>分类：{CATEGORY_LABELS[item.category]}</span>
          <span>发布方：{item.publisher}</span>
          <span>
            许可证：<span className="font-mono text-foreground">{item.license}</span>
          </span>
          <span>
            执行模型：
            <span className="font-mono text-foreground">{inspection.execution}</span>
            {inspection.needsApproval ? "（需超管审批指纹）" : "（纯数据零代码 · 免审批）"}
          </span>
          <span>
            作用域：{isPersonalFrontend || isNotif ? "个人账号隔离生效" : "平台部署 · 项目按需启用"}
          </span>
        </div>
      </section>

      <Tabs
        value={activeTab}
        activation="manual"
        onValueChange={(next) => onTabChange(next as PluginDetailTab)}
      >
        <TabsList aria-label="插件详情标签页" className="mb-3">
          <TabsTrigger value="readme">
            <Icon name="book" size={13} />
            README 文档
          </TabsTrigger>
          <TabsTrigger value="manifest">
            <Icon name="listChecks" size={13} />
            清单与文件检测
            <span className="text-xs tabular-nums text-muted-foreground">
              {validFilesCount}/{inspection.files.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="setup">
            <Icon name="slidersHorizontal" size={13} />
            接入与配置预览
          </TabsTrigger>
        </TabsList>

        <TabsContent value="readme">
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-box-y)">
              <div className="flex items-center gap-2">
                <Icon name="book" size={14} className="text-muted-foreground" />
                <span className="font-mono text-xs font-medium text-foreground">README.md</span>
                <Badge variant="default">安全 Markdown 渲染</Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>
                  锁定提交 <span className="font-mono text-foreground">{inspection.commitSha}</span>
                </span>
                {item.homepage && (
                  <a
                    href={item.homepage}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-foreground underline underline-offset-2"
                  >
                    仓库主页
                  </a>
                )}
              </div>
            </div>
            <div className="p-(--sc-pad-panel)">
              <MarkdownView content={inspection.readmeMarkdown} />
            </div>
          </div>
        </TabsContent>

        <TabsContent value="manifest">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2 border-b border-border pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    离线包完整性与执行隔离核验
                  </span>
                  <Badge variant={inspection.needsApproval ? "warning" : "success"} dot>
                    {inspection.needsApproval ? "需超管指纹审批" : "纯数据免审批"}
                  </Badge>
                </div>
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span>整包 SHA-256：</span>
                  <span className="font-mono text-foreground">
                    {inspection.contentHash.slice(0, 16)}…
                  </span>
                  <CopyValueButton value={inspection.contentHash} label="整包 SHA-256" />
                </div>
              </div>
              <p className="m-0 text-xs text-muted-foreground">{inspection.executionSummary}</p>
              <ul className="m-0 flex flex-col gap-1 pl-4 text-xs text-body">
                {inspection.grants.map((grant) => (
                  <li key={grant}>{grant}</li>
                ))}
              </ul>
            </div>

            <div className="flex flex-col gap-2">
              <h2 className="m-0 text-sm font-semibold text-foreground">检测文件清单</h2>
              <Table containerClassName={listStyles.surface}>
                <TableHeader>
                  <TableRow>
                    <TableHead>文件路径</TableHead>
                    <TableHead>检测角色</TableHead>
                    <TableHead>大小</TableHead>
                    <TableHead>校验状态</TableHead>
                    <TableHead>静态核验说明</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {inspection.files.map((file) => (
                    <TableRow key={file.path}>
                      <TableCell>
                        <span className="font-mono text-xs text-foreground">{file.path}</span>
                      </TableCell>
                      <TableCell className="text-xs text-body">
                        {file.roleLabel}
                        {file.required ? "（必需）" : ""}
                      </TableCell>
                      <TableCell className="text-xs tabular-nums text-muted-foreground">
                        {formatByteSize(file.sizeBytes)}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            file.status === "valid"
                              ? "success"
                              : file.status === "missing"
                                ? "danger"
                                : "warning"
                          }
                          dot
                        >
                          {file.status === "valid"
                            ? "核验通过"
                            : file.status === "missing"
                              ? "文件缺失"
                              : "格式错误"}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{file.detail}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-box-y)">
                <span className="font-mono text-xs font-medium text-foreground">manifest.json</span>
                <CopyValueButton value={inspection.rawManifestJson} label="清单 JSON" />
              </div>
              <pre className="m-0 overflow-x-auto p-(--sc-pad-panel) font-mono text-xs text-foreground">
                {inspection.rawManifestJson}
              </pre>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="setup">
          {item.category === "ui_theme" ? (
            contrastReport && (
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    声明式语义色板与 WCAG 2.2 对比度实测
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={contrastReport.valid ? "success" : "danger"} dot>
                      {contrastReport.valid ? "WCAG AA 全部达标" : "对比度未达标"}
                    </Badge>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      正文 {contrastReport.bodyRatio.toFixed(1)}:1 · 辅助字{" "}
                      {contrastReport.mutedRatio.toFixed(1)}:1 · 输入框边线{" "}
                      {contrastReport.inputBorderRatio.toFixed(1)}:1
                    </span>
                  </div>
                </div>
                <Table containerClassName={listStyles.surface}>
                  <TableHeader>
                    <TableRow>
                      <TableHead>受控设计令牌</TableHead>
                      <TableHead>颜色预览与色值</TableHead>
                      <TableHead>作用范围</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {Object.entries(item.themePayload.tokens).map(([token, hex]) => (
                      <TableRow key={token}>
                        <TableCell>
                          <span className="font-mono text-xs text-foreground">{token}</span>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <ColorSwatch hex={hex} />
                            <span className="font-mono text-xs text-foreground">{hex}</span>
                          </div>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          仅覆盖应用外壳与表单面板语义层，不改写标注画布数据色
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )
          ) : item.category === "workbench_preset" ? (
            <div className="flex flex-col gap-3">
              <span className="text-sm font-semibold text-foreground">工作台快捷键覆盖明细</span>
              <Table containerClassName={listStyles.surface}>
                <TableHeader>
                  <TableRow>
                    <TableHead>动作标识</TableHead>
                    <TableHead>映射按键</TableHead>
                    <TableHead>生效范围</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {Object.entries(item.presetPayload.commonShortcuts).map(([action, bindings]) => (
                    <TableRow key={action}>
                      <TableCell>
                        <span className="font-mono text-xs text-foreground">{action}</span>
                      </TableCell>
                      <TableCell>
                        <span className="font-mono text-xs text-foreground">
                          {(bindings ?? [])
                            .map((b) => [...b.modifiers, b.key.toUpperCase()].join("+"))
                            .join(", ")}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        仅写入当前账号个人快捷键偏好，随时可一键移除恢复默认
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <h2 className="m-0 text-sm font-semibold text-foreground">
                  三层角色协作与接入路径
                </h2>
                <ul className="m-0 flex flex-col gap-1.5 pl-4 text-xs text-body">
                  <li>
                    <span className="font-medium text-foreground">平台层（超级管理员）：</span>
                    负责配置宿主机受管容器或 HTTP
                    直连基础地址、托管独立加密访问令牌并完成探活、资产或冒烟报告核验。
                  </li>
                  <li>
                    <span className="font-medium text-foreground">项目层（项目管理员）：</span>
                    平台实例处于已启用态后，可在项目预标注服务池、在线学习或数据集导入导出中直接选用该能力。
                  </li>
                  <li>
                    <span className="font-medium text-foreground">个人层（全体成员）：</span>
                    无需配置底层主机参数，按授权直接在业务页面消费或绑定本人外部通知接收地址。
                  </li>
                </ul>
              </div>

              {item.backendBinding.cliInstallCommand && (
                <div className="overflow-hidden rounded-xl border border-border bg-card">
                  <div className="flex items-center justify-between gap-2 border-b border-border px-(--sc-pad-panel) py-(--sc-pad-box-y)">
                    <span className="text-xs font-medium text-foreground">宿主机 CLI 部署命令</span>
                    <CopyValueButton
                      value={item.backendBinding.cliInstallCommand}
                      label="CLI 部署命令"
                    />
                  </div>
                  <pre className="m-0 overflow-x-auto p-(--sc-pad-panel) font-mono text-xs text-foreground">
                    {item.backendBinding.cliInstallCommand}
                  </pre>
                </div>
              )}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
