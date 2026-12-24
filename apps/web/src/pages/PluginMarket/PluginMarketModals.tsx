import { useId, type ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/shadcn/ui/alert-dialog";
import { Button } from "@/components/ui/Button";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import { NotificationChannelSubscriptionPanel } from "./NotificationChannelSubscriptionPanel";
import type {
  BackendExtensionPoint,
  InstalledPluginEntry,
  RawBackendPluginStatus,
  UserNotificationChannelRecord,
} from "./pluginMarketTypes";

export { GovernanceInstanceDetailModal } from "./PluginGovernanceDetailModal";

export const EXTENSION_POINT_LABELS: Record<BackendExtensionPoint, string> = {
  inference: "推理服务",
  trainer: "训练器",
  format_adapter: "格式适配器",
  notification_channel: "通知渠道",
};

export const STATUS_BADGE_META: Record<
  RawBackendPluginStatus,
  { label: string; variant: "success" | "accent" | "warning" | "default"; dot: boolean }
> = {
  active: { label: "已启用", variant: "success", dot: true },
  enabled: { label: "已启用", variant: "success", dot: true },
  qualified: { label: "已核验待启用", variant: "accent", dot: true },
  prepared: { label: "已预留", variant: "accent", dot: true },
  registered: { label: "待资格核验", variant: "warning", dot: true },
  disabled: { label: "已停用", variant: "warning", dot: true },
  needs_reauth: { label: "需重授权", variant: "warning", dot: true },
  retired: { label: "已退役", variant: "default", dot: false },
};

export const RUNTIME_KIND_LABELS: Record<
  | "direct"
  | "container"
  | "uv_venv"
  | "local_process"
  | "builtin_org"
  | "builtin_personal"
  | "builtin"
  | "stdio",
  string
> = {
  direct: "HTTP 直连",
  container: "受管容器",
  uv_venv: "独立 uv 环境",
  local_process: "本地隔离进程",
  builtin_org: "组织内置",
  builtin_personal: "个人免部署",
  builtin: "进程内内置",
  stdio: "受限子进程 (stdio)",
};

export function NotificationChannelBindModal({
  channel,
  open,
  enablingRecommended = false,
  onClose,
  onSaveBinding,
  onVerifyAddress,
  onUnbind,
  onEnableRecommended,
}: {
  channel: UserNotificationChannelRecord | null;
  open: boolean;
  enablingRecommended?: boolean;
  onClose: () => void;
  onSaveBinding: (
    channelId: string,
    address: Record<string, string | number | boolean>,
    locale: string,
    enableRecommended: boolean,
    secrets?: Record<string, string>,
  ) => void;
  onVerifyAddress: (channelId: string) => void;
  onUnbind: (channelId: string) => void;
  onEnableRecommended?: (channelId: string) => void;
}): ReactNode {
  const formId = useId();

  if (!channel) {
    return (
      <Modal open={false} onClose={onClose} title="绑定个人通知渠道" width={560}>
        {null}
      </Modal>
    );
  }

  const canVerify = channel.capabilities.includes("verify_address");
  const rateLimited = (channel.rate_limited_seconds ?? 0) > 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`绑定个人接收地址 · ${channel.display_name}`}
      width={560}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {channel.bound && (
              <Button type="button" variant="danger" onClick={() => onUnbind(channel.channel_id)}>
                解除个人绑定
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              关闭
            </Button>
            {channel.bound && canVerify && (
              <Button
                type="button"
                variant="default"
                disabled={rateLimited}
                onClick={() => onVerifyAddress(channel.channel_id)}
              >
                <Icon name="mail" size={12} />
                发送测试验证
              </Button>
            )}
            <Button type="submit" form={formId} variant="primary">
              保存个人绑定
            </Button>
          </div>
        </div>
      }
    >
      <NotificationChannelSubscriptionPanel
        channel={channel}
        formId={formId}
        resetTrigger={open}
        showInlineActions={false}
        enablingRecommended={enablingRecommended}
        onSaveBinding={onSaveBinding}
        onVerifyAddress={onVerifyAddress}
        onUnbind={onUnbind}
        onEnableRecommended={onEnableRecommended}
      />
    </Modal>
  );
}

export type GovernanceConfirmKind =
  | "disable"
  | "retire"
  | "cancel_prepared"
  | "uninstall"
  | "disconnect";

export function GovernanceConfirmDialog({
  target,
  kind,
  onClose,
  onQuiesceFirst,
  onConfirm,
}: {
  target: InstalledPluginEntry | null;
  kind: GovernanceConfirmKind | null;
  onClose: () => void;
  onQuiesceFirst: (installationId: string) => void;
  onConfirm: (entry: InstalledPluginEntry, kind: GovernanceConfirmKind) => void;
}): ReactNode {
  const open = target !== null && kind !== null;
  const requiresQuiesceStep =
    kind === "retire" &&
    target?.extensionPoint === "inference" &&
    target.runtimeKind === "direct" &&
    !target.quiescedAtCurrentRevision;

  const title =
    kind === "uninstall"
      ? `确认卸载「${target?.displayName ?? ""}」`
      : kind === "disconnect"
        ? `确认断开「${target?.displayName ?? ""}」`
        : kind === "disable"
          ? `确认停用「${target?.displayName ?? ""}」`
          : kind === "cancel_prepared"
            ? `确认取消预留「${target?.displayName ?? ""}」`
            : `确认永久退役「${target?.displayName ?? ""}」`;

  const isBuiltinFormat =
    target?.extensionPoint === "format_adapter" && target.runtimeKind === "builtin";

  const description =
    kind === "uninstall"
      ? "将立即停止向该实例派发新的推理请求，并在后台清理受管容器或独立运行环境；所有历史标注、预测与审计记录保持完整可读。"
      : kind === "disconnect"
        ? "将立即停止向该服务派发新的推理请求并清除平台内保存的访问凭据，不会停止或改动您外部独立运行的服务进程；所有历史标注与审计记录保持完整可读。"
        : kind === "disable"
          ? isBuiltinFormat
            ? "停用后该内置格式将立即从项目导入向导、预测导入与导出格式列表中隐藏，且拒绝新的导入导出请求；所有已落库的历史标注保持完整可读，随时可重新启用。"
            : "停用将立即阻止新的推理路由、训练作业、格式解析或外部消息投递准入；所有已落库的历史标注、快照与审计记录保持完整可读。"
          : kind === "cancel_prepared"
            ? "取消预留将释放当前未激活的安装占位记录，并不可逆地清除预存凭据。"
            : requiresQuiesceStep
              ? "退役会不可逆地抹除运行态访问令牌密文。当前修订版本尚未取得排空证明，请先点击「第 1 步：执行在途排空」确认无在途请求后再执行永久退役。"
              : "退役将不可逆地抹除已存管的访问令牌密文，同时完整保留历史审计日志与业务外键关联。此操作不可撤销。";

  const confirmLabel =
    kind === "uninstall"
      ? "卸载"
      : kind === "disconnect"
        ? "断开"
        : kind === "disable"
          ? "停用"
          : kind === "cancel_prepared"
            ? "取消预留"
            : "永久退役";

  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          {requiresQuiesceStep && target ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => onQuiesceFirst(target.primaryId)}
            >
              第 1 步：执行在途排空
            </Button>
          ) : (
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                if (target && kind) onConfirm(target, kind);
              }}
            >
              {confirmLabel}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function CatalogDeleteConfirmDialog({
  target,
  onClose,
  onConfirm,
}: {
  target: { catalogId: string; displayName: string; isPersonalTheme?: boolean } | null;
  onClose: () => void;
  onConfirm: (catalogId: string) => void;
}): ReactNode {
  const open = target !== null;
  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>确认删除「{target?.displayName ?? ""}」</AlertDialogTitle>
          <AlertDialogDescription>
            {target?.isPersonalTheme
              ? "仅从当前账号的个人主题目录中删除该主题条目，不会影响其他用户或平台插件实例。"
              : "仅删除自定义目录中的登记条目，不会卸载或停止任何已在运行的插件实例。"}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={(event) => {
              event.preventDefault();
              if (target) onConfirm(target.catalogId);
            }}
          >
            删除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function PartialSourceAlert({
  failedSources,
  onRetry,
}: {
  failedSources: readonly { label: string; message: string }[];
  onRetry: () => void;
}): ReactNode {
  if (failedSources.length === 0) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-caution bg-status-caution-soft px-3 py-2 text-xs text-status-caution"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon name="alert-triangle" size={14} className="mt-0.5 shrink-0" />
        <div className="min-w-0">
          <span>
            部分领域插件列表暂时无法读取（{failedSources.map((s) => s.label).join("、")}
            ），其余扩展点仍可正常浏览与管理：
          </span>{" "}
          <CopyableError message={failedSources[0].message} />
        </div>
      </div>
      <Button type="button" size="xs" variant="ghost" onClick={onRetry}>
        <Icon name="refresh" size={12} />
        重试失败源
      </Button>
    </div>
  );
}
