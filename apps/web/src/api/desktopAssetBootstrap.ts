import {
  clearDesktopAssetCapability,
  getActiveDesktopAssetCapabilityMetadata,
  getAssetAuthorizationSnapshot,
  registerAssetCacheInvalidator,
  registerDesktopAssetCapability,
  revokeAssetAuthorization,
  syncAssetTransportPrincipal,
  type AssetAuthorizationPrincipal,
  type DesktopAssetCapabilityDeclaration,
} from "./assetTransport";

export interface DesktopAssetCapabilityMetadata {
  readonly protocol: "yoao-asset:";
  readonly host: string;
  readonly allowedOrigin: string;
  readonly rootHandleRevision: number;
  readonly capabilityToken: string;
  readonly sessionId?: string;
  readonly authorizationGeneration?: number;
}

export interface DesktopAssetRevocationBroadcast {
  readonly reason: string;
  readonly rootHandle: string | null;
  readonly nextRootHandleRevision: number;
  readonly authorizationGeneration: number;
  readonly sessionId: string;
  readonly clearCaches: boolean;
}

export interface DesktopAssetBridgeLike {
  readonly getAssetCapability?: () => Promise<DesktopAssetCapabilityMetadata | null>;
  readonly onAssetRevoked?: (
    listener: (event: DesktopAssetRevocationBroadcast) => void,
  ) => () => void;
}

export type WorkerAssetAuthorizationMessage =
  | {
      readonly type: "yoao:asset-auth-sync";
      readonly principal: AssetAuthorizationPrincipal;
      readonly desktopCapability: DesktopAssetCapabilityMetadata | null;
    }
  | {
      readonly type: "yoao:asset-auth-revoke";
      readonly reason: string;
      readonly nextRootHandleRevision: number;
      readonly clearCaches: boolean;
    };

export interface WorkerMessageTarget {
  postMessage(message: unknown): void;
}

export interface DesktopAssetBootstrapResult {
  readonly active: boolean;
  readonly capability: DesktopAssetCapabilityMetadata | null;
  readonly cleanup: () => void;
}

function readDesktopBridge(): DesktopAssetBridgeLike | null {
  if (typeof globalThis === "undefined") return null;
  const candidate = (globalThis as { __YOAO_DESKTOP__?: unknown }).__YOAO_DESKTOP__;
  if (!candidate || typeof candidate !== "object") return null;
  return candidate as DesktopAssetBridgeLike;
}

function buildCapabilityDeclaration(
  cap: DesktopAssetCapabilityMetadata,
  fetchImpl?: DesktopAssetCapabilityDeclaration["fetchImpl"],
): DesktopAssetCapabilityDeclaration {
  return {
    protocol: cap.protocol,
    host: cap.host,
    allowedOrigin: cap.allowedOrigin,
    rootHandleRevision: cap.rootHandleRevision,
    capabilityToken: cap.capabilityToken,
    verifier: (ctx) =>
      ctx.origin === cap.allowedOrigin &&
      ctx.protocol === "yoao-asset:" &&
      ctx.host === cap.host.toLowerCase() &&
      ctx.rootHandleRevision === cap.rootHandleRevision &&
      ctx.capabilityToken === cap.capabilityToken,
    ...(fetchImpl ? { fetchImpl } : {}),
  };
}

export async function bootstrapDesktopAssetTransport(options?: {
  readonly bridge?: DesktopAssetBridgeLike | null;
  readonly runtimeOrigin?: string;
  readonly fetchImpl?: DesktopAssetCapabilityDeclaration["fetchImpl"];
}): Promise<DesktopAssetBootstrapResult> {
  const bridge = options?.bridge !== undefined ? options.bridge : readDesktopBridge();
  if (!bridge || typeof bridge.getAssetCapability !== "function") {
    return {
      active: false,
      capability: null,
      cleanup: () => {},
    };
  }

  const capability = await bridge.getAssetCapability();
  if (!capability) {
    return {
      active: false,
      capability: null,
      cleanup: () => {},
    };
  }

  const currentPrincipal = getAssetAuthorizationSnapshot();
  if (capability.sessionId && currentPrincipal.sessionId.length === 0) {
    syncAssetTransportPrincipal({
      ownerKey: currentPrincipal.ownerKey || "desktop-local",
      sessionId: capability.sessionId,
      rootHandleRevision: capability.rootHandleRevision,
    });
  }

  const unregisterCapability = registerDesktopAssetCapability(
    buildCapabilityDeclaration(capability, options?.fetchImpl),
    options?.runtimeOrigin,
  );

  const unsubscribeRevoked =
    typeof bridge.onAssetRevoked === "function"
      ? bridge.onAssetRevoked((event) => {
          revokeAssetAuthorization({
            reason: event.reason || "desktop_asset_revoked",
            nextRootHandleRevision: event.nextRootHandleRevision,
            clearCaches: event.clearCaches,
          });
        })
      : () => {};

  return {
    active: true,
    capability,
    cleanup: () => {
      unsubscribeRevoked();
      unregisterCapability();
    },
  };
}

export function syncWorkerAssetAuthorization(worker: WorkerMessageTarget): () => void {
  const postCurrentState = () => {
    const syncMessage: WorkerAssetAuthorizationMessage = {
      type: "yoao:asset-auth-sync",
      principal: getAssetAuthorizationSnapshot(),
      desktopCapability: getActiveDesktopAssetCapabilityMetadata(),
    };
    worker.postMessage(syncMessage);
  };

  postCurrentState();

  return registerAssetCacheInvalidator((event) => {
    const revokeMessage: WorkerAssetAuthorizationMessage = {
      type: "yoao:asset-auth-revoke",
      reason: event.reason,
      nextRootHandleRevision: event.rootHandleRevision,
      clearCaches: event.clearCaches,
    };
    worker.postMessage(revokeMessage);
    if (
      event.reason === "desktop_capability_updated" ||
      event.reason === "desktop_capability_revoked" ||
      event.reason === "desktop_capability_cleared" ||
      event.reason === "principal_changed"
    ) {
      postCurrentState();
    }
  });
}

export function isWorkerAssetAuthorizationMessage(
  value: unknown,
): value is WorkerAssetAuthorizationMessage {
  if (!value || typeof value !== "object") return false;
  const msg = value as { type?: unknown };
  return msg.type === "yoao:asset-auth-sync" || msg.type === "yoao:asset-auth-revoke";
}

export function applyWorkerAssetAuthorizationMessage(
  message: unknown,
  runtimeOrigin?: string,
): boolean {
  if (!isWorkerAssetAuthorizationMessage(message)) {
    return false;
  }
  if (message.type === "yoao:asset-auth-sync") {
    syncAssetTransportPrincipal({
      ownerKey: message.principal.ownerKey,
      sessionId: message.principal.sessionId,
      rootHandleRevision: message.principal.rootHandleRevision,
    });
    if (message.desktopCapability) {
      registerDesktopAssetCapability(
        buildCapabilityDeclaration(message.desktopCapability),
        runtimeOrigin,
      );
    } else {
      clearDesktopAssetCapability();
    }
    return true;
  }
  revokeAssetAuthorization({
    reason: message.reason,
    nextRootHandleRevision: message.nextRootHandleRevision,
    clearCaches: message.clearCaches,
  });
  return true;
}
