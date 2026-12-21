import { useRef, useState, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { datasetSourcesApi } from "@/api/datasetSources";
import type { StorageLocationOut } from "@/api/generated/types.gen";
import { storageConnectionsApi, type StorageConnection } from "@/api/storageConnections";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/shadcn/ui/tabs";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { usePermissions } from "@/hooks/usePermissions";
import { useSessionGuard } from "@/hooks/useSessionGuard";
import { verifiedContentError } from "@/hooks/useVerifiedImage";
import { FilesystemLocationsPanel } from "./FilesystemLocationsPanel";
import { StorageConnectionForm, type StorageConnectionFormValues } from "./StorageConnectionsPanel";

export interface InlineCreateStorageLocationModalProps {
  open: boolean;
  onClose: () => void;
  onLocationReady: (location: StorageLocationOut) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

interface PendingBackfill {
  connection: StorageConnection;
  reason: string;
  canRetryLookup: boolean;
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `conn-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function formatDenialReason(code: string | null | undefined, kind: string): string {
  if (code === "sftp_root_not_qualified") {
    return "该 SFTP 连接已保存，但尚未满足只读隔离根核验条件（需运维在 STORAGE_SFTP_ROOTS 中配置固定主机公钥且 base_path=/），因此不会自动选中用于持续挂载。";
  }
  if (code === "location_disabled") {
    return "连接对应的存储位置处于停用状态，已保留连接，请在存储管理启用后再接入。";
  }
  if (code === "storage_maintenance") {
    return "连接对应的存储位置正在维护，已保留连接，暂不能自动选中。";
  }
  if (kind === "sftp") {
    return "该 SFTP 连接已保存，但未返回具备持续挂载资格的存储位置，因此不会自动选中。";
  }
  return "连接已保存，但对应存储位置暂不支持持续数据源挂载。";
}

export function InlineCreateStorageLocationModal({
  open,
  onClose,
  onLocationReady,
  returnFocusRef,
}: InlineCreateStorageLocationModalProps) {
  const { role } = usePermissions();
  const isSuper = role === "super_admin";
  const capture = useSessionGuard();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);

  const [tab, setTab] = useState<"connection" | "filesystem">("connection");
  const [submitting, setSubmitting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pendingBackfill, setPendingBackfill] = useState<PendingBackfill | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);

  const resetAndClose = () => {
    setSaveError(null);
    setPendingBackfill(null);
    idempotencyKeyRef.current = null;
    setTab("connection");
    onClose();
  };

  const invalidateStorageQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["storage-locations"] }),
      queryClient.invalidateQueries({ queryKey: ["storage-source-locations"] }),
      queryClient.invalidateQueries({ queryKey: ["storage-connections"] }),
      queryClient.invalidateQueries({ queryKey: ["storage-location"] }),
    ]);
  };

  const resolveCreatedLocation = async (connection: StorageConnection, current: () => boolean) => {
    if (!connection.location_id) {
      await invalidateStorageQueries();
      if (!current()) return;
      setPendingBackfill({
        connection,
        reason: formatDenialReason(null, connection.kind),
        canRetryLookup: false,
      });
      return;
    }

    try {
      const location = await datasetSourcesApi.location(connection.location_id);
      if (!current()) return;
      if (location.connection_id && location.connection_id !== connection.id) {
        setPendingBackfill({
          connection,
          reason: "定位到的存储位置与新建连接不匹配，请重试定位，不会重复创建连接。",
          canRetryLookup: true,
        });
        return;
      }
      await invalidateStorageQueries();
      if (!current()) return;
      if (!location.enabled || !location.declared_capabilities.reference) {
        setPendingBackfill({
          connection,
          reason: formatDenialReason(location.reference_denial_code, connection.kind),
          canRetryLookup: false,
        });
        return;
      }
      idempotencyKeyRef.current = null;
      setPendingBackfill(null);
      pushToast({ msg: `已创建并选中存储位置「${location.name}」`, kind: "success" });
      onLocationReady(location);
      onClose();
    } catch (error) {
      if (!current()) return;
      setPendingBackfill({
        connection,
        reason: `连接「${connection.name}」已创建，但回填位置失败：${verifiedContentError(error)}。可直接重试定位，不会重复创建连接。`,
        canRetryLookup: true,
      });
    }
  };

  const handleSubmitConnection = async (values: StorageConnectionFormValues) => {
    const current = capture();
    setSubmitting(true);
    setSaveError(null);
    setPendingBackfill(null);
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = generateIdempotencyKey();
    }
    try {
      const created = await storageConnectionsApi.create(
        {
          name: values.name,
          kind: values.kind,
          scope: values.scope,
          config: values.config,
          secret: values.secret ?? {},
        },
        idempotencyKeyRef.current,
      );
      if (!current()) return;
      await resolveCreatedLocation(created, current);
    } catch (error) {
      if (!current()) return;
      setSaveError(verifiedContentError(error));
    } finally {
      if (current()) setSubmitting(false);
    }
  };

  const handleRetryBackfill = async () => {
    if (!pendingBackfill) return;
    const current = capture();
    setSubmitting(true);
    try {
      await resolveCreatedLocation(pendingBackfill.connection, current);
    } finally {
      if (current()) setSubmitting(false);
    }
  };

  const handleFilesystemCreated = async (location: StorageLocationOut) => {
    const current = capture();
    await invalidateStorageQueries();
    if (!current()) return;
    pushToast({ msg: `已登记并选中目录位置「${location.name}」`, kind: "success" });
    onLocationReady(location);
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={resetAndClose}
      title={isSuper ? "新建连接或登记受控目录" : "新建 S3 / SFTP 存储连接"}
      width={640}
      stopEscapePropagation
      returnFocusRef={returnFocusRef}
    >
      <div
        className="space-y-4"
        onSubmit={(event) => {
          event.stopPropagation();
        }}
      >
        {pendingBackfill && (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-border bg-status-warning-soft p-(--sc-pad-box) text-xs leading-relaxed text-status-warning"
          >
            <p>{pendingBackfill.reason}</p>
            <div className="flex flex-wrap items-center gap-2">
              {pendingBackfill.canRetryLookup && (
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={submitting}
                  onClick={() => void handleRetryBackfill()}
                >
                  重试定位位置
                </Button>
              )}
              <Button type="button" size="xs" variant="ghost" onClick={resetAndClose}>
                保留连接并返回
              </Button>
            </div>
          </div>
        )}

        {isSuper ? (
          <Tabs
            value={tab}
            onValueChange={(next) => {
              setTab(next as "connection" | "filesystem");
              setSaveError(null);
            }}
          >
            <TabsList className="mb-3">
              <TabsTrigger value="connection">S3 / SFTP 连接</TabsTrigger>
              <TabsTrigger value="filesystem">受控服务器目录</TabsTrigger>
            </TabsList>
            <TabsContent value="connection">
              {!pendingBackfill && (
                <StorageConnectionForm
                  isSuper={isSuper}
                  compact
                  submitLabel="创建并选中"
                  submitting={submitting}
                  saveError={saveError}
                  onSubmit={handleSubmitConnection}
                  onCancel={resetAndClose}
                />
              )}
            </TabsContent>
            <TabsContent value="filesystem">
              <FilesystemLocationsPanel
                showProbe={false}
                onCreated={(location) => void handleFilesystemCreated(location)}
              />
            </TabsContent>
          </Tabs>
        ) : (
          !pendingBackfill && (
            <StorageConnectionForm
              isSuper={false}
              compact
              submitLabel="创建并选中"
              submitting={submitting}
              saveError={saveError}
              onSubmit={handleSubmitConnection}
              onCancel={resetAndClose}
            />
          )
        )}
      </div>
    </Modal>
  );
}
