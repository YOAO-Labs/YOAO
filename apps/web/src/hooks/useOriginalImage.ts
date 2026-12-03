import { useCallback, useEffect, useRef, useState } from "react";
import type { createWorkbenchImageRead } from "./workbenchImageRead";
import { ApiError } from "@/api/client";
import {
  captureOriginalOwner,
  isOriginalOwnerCurrent,
  type OriginalResource,
} from "@/api/originals";
import { useAuthStore } from "@/stores/authStore";
import { loadOriginalImage } from "@/utils/originalImageLoad";
import {
  recordOriginalManualRetrySuccess,
  recordOriginalReadError,
} from "@/utils/originalReadDiagnostics";
import {
  extractVerifiedContentErrorReceipt,
  verifiedContentError,
  type VerifiedContentErrorReceipt,
} from "./useVerifiedImage";

let addressVersion = 0;

function resourceIdentityTemplate(resource: OriginalResource): string {
  switch (resource.kind) {
    case "task":
      return "/api/v1/files/tasks/{task_id}/original-identity";
    case "camera":
      return "/api/v1/files/tasks/{task_id}/links/{link_id}/original-identity";
    case "item":
      return "/api/v1/datasets/{dataset_id}/items/{item_id}/original-identity";
  }
}

export function useOriginalImage(
  resource: OriginalResource | null,
  sourceKey?: string | null,
  opening?: ReturnType<typeof createWorkbenchImageRead> | null,
) {
  const userId = useAuthStore((state) => state.user?.id);
  const sessionId = useAuthStore((state) => state.sessionId);
  const token = useAuthStore((state) => state.token);
  const [attempt, setAttempt] = useState(0);
  const resourceKey = resource ? JSON.stringify(resource) : null;
  const identity = JSON.stringify([userId, sessionId, resourceKey, sourceKey ?? null, attempt]);
  const fence = useRef({ identity, active: true, epoch: 0 });
  if (fence.current.identity !== identity) {
    fence.current.active = false;
    fence.current = { identity, active: true, epoch: 0 };
  }
  const scope = fence.current;
  const usable = !!token && isOriginalOwnerCurrent(captureOriginalOwner());
  const [result, setResult] = useState<{
    identity: string;
    epoch: number;
    url: string;
    image?: HTMLImageElement;
    version: number;
    error: string | null;
    errorReceipt: VerifiedContentErrorReceipt | null;
  } | null>(null);
  useEffect(() => {
    const owner = captureOriginalOwner();
    if (!resourceKey || !usable || !owner) return;
    const target = JSON.parse(resourceKey) as OriginalResource;
    const load = opening?.take(target, sourceKey, owner) ?? loadOriginalImage(target, owner);
    scope.active = true;
    const epoch = ++scope.epoch;
    const current = () =>
      scope.active &&
      epoch === scope.epoch &&
      fence.current === scope &&
      isOriginalOwnerCurrent(owner);
    void (async () => {
      try {
        const prepared = await load.ready;
        if (prepared && current()) {
          if (attempt > 0) {
            recordOriginalManualRetrySuccess({
              attempt,
              resourceKind: target.kind,
              requestPath: resourceIdentityTemplate(target),
              contentId:
                typeof prepared.identity?.content_id === "string"
                  ? prepared.identity.content_id
                  : null,
              sha256:
                typeof prepared.identity?.sha256 === "string" ? prepared.identity.sha256 : null,
            });
          }
          setResult({
            identity,
            epoch,
            url: prepared.url,
            image: prepared.image,
            version: ++addressVersion,
            error: null,
            errorReceipt: null,
          });
        }
      } catch (error) {
        if (current()) {
          const errorReceipt = extractVerifiedContentErrorReceipt(error);
          if (!(error instanceof DOMException && error.name === "AbortError")) {
            recordOriginalReadError({
              attempt,
              resourceKind: target.kind,
              requestPath:
                error instanceof ApiError && error.requestPath
                  ? error.requestPath
                  : resourceIdentityTemplate(target),
              status: error instanceof ApiError ? error.status : null,
              code: errorReceipt?.code ?? null,
              reason: errorReceipt?.reason ?? null,
              requestId: errorReceipt?.requestId ?? null,
            });
          }
          setResult({
            identity,
            epoch,
            url: "",
            version: 0,
            error:
              (error as { status?: number })?.status === 413
                ? "原件超过完整下载大小限制；请联系管理员处理"
                : verifiedContentError(error),
            errorReceipt,
          });
        }
      }
    })();
    return () => {
      scope.active = false;
      scope.epoch += 1;
      load.dispose();
      setResult((value) => (value?.identity === identity && value.epoch === epoch ? null : value));
    };
  }, [attempt, identity, resourceKey, scope, usable, opening, sourceKey]);
  const owned =
    usable &&
    resource &&
    scope.active &&
    result?.identity === identity &&
    result.epoch === scope.epoch
      ? result
      : null;
  return {
    url: owned?.url || null,
    image: owned?.image,
    version: owned?.version ?? 0,
    error: owned?.error ?? null,
    errorReceipt: owned?.errorReceipt ?? null,
    ready: !!owned?.url,
    retry: useCallback(() => setAttempt((value) => value + 1), []),
  };
}
