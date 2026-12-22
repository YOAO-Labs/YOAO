import { useEffect, useRef, useState, type ReactNode } from "react";

import { ApiError } from "@/api/client";
import { pluginsApi, type CustomPluginCatalogEntryOut } from "@/api/plugins";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";

import {
  removeConfirmedLegacyEntries,
  type LegacyCustomCatalogCandidate,
} from "./legacyCustomCatalogMigration";

export interface LegacyCustomCatalogMigrationModalProps {
  open: boolean;
  candidates: readonly LegacyCustomCatalogCandidate[];
  existingCatalog: readonly CustomPluginCatalogEntryOut[];
  onClose: () => void;
  onRemainingChanged: (remaining: LegacyCustomCatalogCandidate[]) => void;
  onPublished: (count: number) => Promise<void> | void;
}

interface CandidateResultState {
  status: "published" | "unchanged" | "conflict" | "error";
  message: string;
  serverRevision?: number;
}

function extractErrorCode(err: unknown): string | null {
  if (err instanceof ApiError) {
    return err.code ?? null;
  }
  return null;
}

export function LegacyCustomCatalogMigrationModal({
  open,
  candidates,
  existingCatalog,
  onClose,
  onRemainingChanged,
  onPublished,
}: LegacyCustomCatalogMigrationModalProps): ReactNode {
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const [results, setResults] = useState<Record<string, CandidateResultState>>({});
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setSelectedKeys(new Set(candidates.filter((c) => c.selectable).map((c) => c.key)));
      setResults({});
      return;
    }
    const validKeys = new Set(candidates.map((c) => c.key));
    setSelectedKeys((prev) => {
      const next = new Set<string>();
      for (const key of prev) {
        if (validKeys.has(key)) next.add(key);
      }
      return next;
    });
  }, [open, candidates]);

  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const publishCandidates = async (
    targets: readonly LegacyCustomCatalogCandidate[],
    overrideRevisions?: ReadonlyMap<string, number>,
  ) => {
    if (targets.length === 0 || submitting) return;
    setSubmitting(true);
    const confirmedSnapshots = new Set<string>();
    const nextResults: Record<string, CandidateResultState> = { ...results };
    let publishedCount = 0;

    try {
      for (const candidate of targets) {
        if (!candidate.payload) continue;
        const expectedRev = overrideRevisions?.get(candidate.key);
        const requestPayload =
          expectedRev !== undefined
            ? { ...candidate.payload, expected_revision: expectedRev }
            : candidate.payload;
        try {
          const res = await pluginsApi.upsertCustomCatalog(requestPayload);
          confirmedSnapshots.add(candidate.rawSerialized);
          publishedCount += 1;
          nextResults[candidate.key] = {
            status: res.outcome === "unchanged" ? "unchanged" : "published",
            message:
              res.outcome === "unchanged"
                ? `平台目录已有相同内容（修订 #${res.entry.revision}），已从本地清理`
                : `已发布至平台目录（修订 #${res.entry.revision}）`,
          };
        } catch (err) {
          const code = extractErrorCode(err);
          if (
            err instanceof ApiError &&
            err.status === 409 &&
            (code === "custom_catalog_already_exists" ||
              code === "custom_catalog_revision_conflict")
          ) {
            let latestRev: number | undefined;
            try {
              const latestList = await pluginsApi.listCustomCatalog();
              latestRev = latestList.find(
                (entry) => entry.catalog_id === candidate.catalogId,
              )?.revision;
            } catch {
              latestRev = existingCatalog.find(
                (entry) => entry.catalog_id === candidate.catalogId,
              )?.revision;
            }
            nextResults[candidate.key] = {
              status: "conflict",
              message:
                latestRev !== undefined
                  ? `平台目录已存在不同版本的「${candidate.catalogId}」（当前修订 #${latestRev}），未覆盖。`
                  : `平台目录已存在不同版本的「${candidate.catalogId}」，未覆盖。`,
              serverRevision: latestRev,
            };
          } else {
            nextResults[candidate.key] = {
              status: "error",
              message: err instanceof Error ? err.message : "服务端校验失败，本地记录已保留",
            };
          }
        }
      }

      setResults(nextResults);
      if (confirmedSnapshots.size > 0) {
        const remaining = removeConfirmedLegacyEntries(confirmedSnapshots);
        onRemainingChanged(remaining);
        await onPublished(publishedCount);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const selectedList = candidates.filter((c) => c.selectable && selectedKeys.has(c.key));

  const footer = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">
        仅清理服务端确认成功且本地未变更的条目；未选、冲突或失败记录会原样保留。
      </span>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={submitting}>
          关闭
        </Button>
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={submitting || selectedList.length === 0}
          onClick={() => void publishCandidates(selectedList)}
        >
          {submitting ? <Spinner className="size-3.5" /> : <Icon name="upload" size={13} />}
          {submitting ? "迁移中…" : `发布所选条目到平台目录（${selectedList.length}）`}
        </Button>
      </div>
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="迁移浏览器本地旧插件目录记录"
      width={700}
      footer={footer}
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-xs leading-relaxed text-muted-foreground">
          以下记录来自旧版浏览器的本地存储（<span className="font-mono">localStorage</span>
          ），当前页面不再自动读取它们。请逐项核对来源后手动确认发布到平台共享自定义目录；迁移仅写入目录信息，不会触发任何安装或启动操作。
        </p>

        {candidates.length === 0 ? (
          <div className="border-t border-border py-4 text-sm text-muted-foreground">
            所有本地旧记录均已处理并清理。
          </div>
        ) : (
          <div className="divide-y divide-border border-y border-border">
            {candidates.map((candidate) => {
              const checked = selectedKeys.has(candidate.key);
              const result = results[candidate.key];
              return (
                <div key={candidate.key} className="flex flex-col gap-1.5 py-2.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!candidate.selectable || submitting}
                        onChange={() => toggleKey(candidate.key)}
                        className="mt-0.5 size-4 rounded border-border"
                      />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">
                            {candidate.displayName}
                          </span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {candidate.catalogId}
                          </span>
                          <Badge
                            variant={
                              candidate.classification === "invalid"
                                ? "danger"
                                : candidate.classification === "url" ||
                                    candidate.classification === "manual_with_manifest"
                                  ? "success"
                                  : "warning"
                            }
                          >
                            {candidate.classificationLabel}
                          </Badge>
                        </div>
                        <span className="truncate font-mono text-xs text-muted-foreground">
                          {candidate.sourcePreview}
                        </span>
                      </div>
                    </label>

                    {result?.status === "conflict" && result.serverRevision !== undefined && (
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={submitting}
                        onClick={() =>
                          void publishCandidates(
                            [candidate],
                            new Map([[candidate.key, result.serverRevision!]]),
                          )
                        }
                      >
                        按修订 #{result.serverRevision} 覆盖重试
                      </Button>
                    )}
                  </div>

                  {candidate.warning && (
                    <p className="m-0 pl-6.5 text-xs text-muted-foreground">{candidate.warning}</p>
                  )}

                  {result && (
                    <div
                      role={
                        result.status === "error" || result.status === "conflict"
                          ? "alert"
                          : "status"
                      }
                      className={`ml-6.5 rounded-md px-2.5 py-1.5 text-xs ${
                        result.status === "published" || result.status === "unchanged"
                          ? "bg-status-success-soft text-status-success"
                          : result.status === "conflict"
                            ? "bg-status-warning-soft text-status-warning"
                            : "bg-status-danger-soft text-status-danger"
                      }`}
                    >
                      {result.message}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
