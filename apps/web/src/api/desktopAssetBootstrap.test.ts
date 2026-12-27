import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureAssetAuthorization,
  clearDesktopAssetCapability,
  executeAssetRead,
  getAssetAuthorizationSnapshot,
  isDesktopAssetCapabilityActive,
  resetAssetTransportForTests,
  revokeAssetAuthorization,
  syncAssetTransportPrincipal,
} from "./assetTransport";
import {
  applyWorkerAssetAuthorizationMessage,
  bootstrapDesktopAssetTransport,
  syncWorkerAssetAuthorization,
  type DesktopAssetBridgeLike,
  type DesktopAssetRevocationBroadcast,
  type WorkerAssetAuthorizationMessage,
} from "./desktopAssetBootstrap";

const CONTENT_ID = "44444444-4444-4444-8444-444444444444";

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

beforeEach(() => {
  resetAssetTransportForTests();
  syncAssetTransportPrincipal({ ownerKey: "alice", sessionId: "session-1" });
});

afterEach(() => {
  clearDesktopAssetCapability();
  resetAssetTransportForTests();
  vi.restoreAllMocks();
});

describe("desktopAssetBootstrap", () => {
  it("stays a no-op on normal Web when desktop bridge is absent", async () => {
    const result = await bootstrapDesktopAssetTransport({ bridge: null });
    expect(result.active).toBe(false);
    expect(result.capability).toBeNull();
    expect(isDesktopAssetCapabilityActive()).toBe(false);
  });

  it("registers desktop capability, reads yoao-asset://, and revokes without falling back to Web URLs", async () => {
    const origin = window.location.origin;
    const payload = new Uint8Array([11, 22, 33, 44]);
    const digest = sha256Of(payload);
    const revocationListeners: Array<(event: DesktopAssetRevocationBroadcast) => void> = [];
    let revoked = false;

    const desktopFetch = vi.fn(async (url: string) => {
      expect(url.startsWith("yoao-asset://local/")).toBe(true);
      if (revoked) {
        return new Response(null, { status: 403 });
      }
      return new Response(payload, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(payload.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      });
    });

    const bridge: DesktopAssetBridgeLike = {
      getAssetCapability: async () => ({
        protocol: "yoao-asset:",
        host: "local",
        allowedOrigin: origin,
        rootHandleRevision: 1,
        capabilityToken: "desktop-cap-token-abc",
        sessionId: "desktop-session-1",
        authorizationGeneration: 1,
      }),
      onAssetRevoked: (listener) => {
        revocationListeners.push(listener);
        return () => {
          const idx = revocationListeners.indexOf(listener);
          if (idx >= 0) revocationListeners.splice(idx, 1);
        };
      },
    };

    const bootstrapped = await bootstrapDesktopAssetTransport({
      bridge,
      runtimeOrigin: origin,
      fetchImpl: desktopFetch,
    });
    expect(bootstrapped.active).toBe(true);
    expect(isDesktopAssetCapabilityActive(origin)).toBe(true);

    const principalBefore = captureAssetAuthorization();
    const ok = await executeAssetRead({
      kind: "full-original",
      url: `yoao-asset://local/originals/${CONTENT_ID}?content_id=${CONTENT_ID}&sha256=${digest}&permit=prm_1`,
      principal: principalBefore,
      expected: {
        contentId: CONTENT_ID,
        sha256: digest,
        sizeBytes: payload.byteLength,
        ownerKind: "dataset_asset",
        verificationState: "verified",
      },
    });
    expect(ok.transport).toBe("desktop-yoao-asset");
    expect(ok.status).toBe(200);

    revoked = true;
    for (const listener of revocationListeners) {
      listener({
        reason: "folder_grant_revoked",
        rootHandle: "root_a",
        nextRootHandleRevision: 2,
        authorizationGeneration: 2,
        sessionId: "desktop-session-1",
        clearCaches: true,
      });
    }

    const principalAfter = getAssetAuthorizationSnapshot();
    expect(principalAfter.authorizationGeneration).toBeGreaterThan(
      principalBefore.authorizationGeneration,
    );
    expect(principalAfter.rootHandleRevision).toBe(2);

    await expect(
      executeAssetRead({
        kind: "full-original",
        url: `yoao-asset://local/originals/${CONTENT_ID}?content_id=${CONTENT_ID}&sha256=${digest}&permit=prm_1`,
        principal: principalBefore,
        expected: {
          contentId: CONTENT_ID,
          sha256: digest,
          sizeBytes: payload.byteLength,
          ownerKind: "dataset_asset",
          verificationState: "verified",
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    await expect(
      executeAssetRead({
        kind: "full-original",
        url: `yoao-asset://local/originals/${CONTENT_ID}?content_id=${CONTENT_ID}&sha256=${digest}&permit=prm_1`,
        principal: principalAfter,
        expected: {
          contentId: CONTENT_ID,
          sha256: digest,
          sizeBytes: payload.byteLength,
          ownerKind: "dataset_asset",
          verificationState: "verified",
        },
      }),
    ).rejects.toMatchObject({ code: "unexpected_status", status: 403 });

    expect(desktopFetch).toHaveBeenCalledTimes(2);
    bootstrapped.cleanup();
  });

  it("explicitly syncs worker authorization epoch and broadcasts revocations to workers", async () => {
    const origin = window.location.origin;
    const posted: WorkerAssetAuthorizationMessage[] = [];
    const fakeWorker = {
      postMessage: (msg: unknown) => {
        posted.push(msg as WorkerAssetAuthorizationMessage);
      },
    };

    const bridge: DesktopAssetBridgeLike = {
      getAssetCapability: async () => ({
        protocol: "yoao-asset:",
        host: "local",
        allowedOrigin: origin,
        rootHandleRevision: 3,
        capabilityToken: "worker-cap-token-xyz",
      }),
    };

    const bootstrapped = await bootstrapDesktopAssetTransport({ bridge, runtimeOrigin: origin });
    const stopSync = syncWorkerAssetAuthorization(fakeWorker);

    expect(posted).toHaveLength(1);
    expect(posted[0].type).toBe("yoao:asset-auth-sync");
    if (posted[0].type === "yoao:asset-auth-sync") {
      expect(posted[0].desktopCapability?.capabilityToken).toBe("worker-cap-token-xyz");
      expect(posted[0].principal.rootHandleRevision).toBe(3);
    }

    revokeAssetAuthorization({
      reason: "root_switched",
      nextRootHandleRevision: 4,
      clearCaches: true,
    });
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual({
      type: "yoao:asset-auth-revoke",
      reason: "root_switched",
      nextRootHandleRevision: 4,
      clearCaches: true,
    });

    resetAssetTransportForTests();
    expect(isDesktopAssetCapabilityActive(origin)).toBe(false);
    expect(applyWorkerAssetAuthorizationMessage(posted[0], origin)).toBe(true);
    expect(isDesktopAssetCapabilityActive(origin)).toBe(true);
    const workerGenBefore = getAssetAuthorizationSnapshot().authorizationGeneration;

    expect(applyWorkerAssetAuthorizationMessage(posted[1], origin)).toBe(true);
    const workerSnapshotAfter = getAssetAuthorizationSnapshot();
    expect(workerSnapshotAfter.authorizationGeneration).toBeGreaterThan(workerGenBefore);
    expect(workerSnapshotAfter.rootHandleRevision).toBe(4);
    expect(applyWorkerAssetAuthorizationMessage({ op: "probe" }, origin)).toBe(false);

    stopSync();
    bootstrapped.cleanup();
  });

  it("resyncs an already-running worker when desktop capability resolves late or principal switches", async () => {
    const origin = window.location.origin;
    const posted: WorkerAssetAuthorizationMessage[] = [];
    const fakeWorker = {
      postMessage: (msg: unknown) => {
        posted.push(msg as WorkerAssetAuthorizationMessage);
      },
    };

    const stopSync = syncWorkerAssetAuthorization(fakeWorker);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: "yoao:asset-auth-sync", desktopCapability: null });

    const bridge: DesktopAssetBridgeLike = {
      getAssetCapability: async () => ({
        protocol: "yoao-asset:",
        host: "local",
        allowedOrigin: origin,
        rootHandleRevision: 1,
        capabilityToken: "late-cap-token",
        sessionId: "desktop-session-late",
      }),
    };

    const bootstrapped = await bootstrapDesktopAssetTransport({ bridge, runtimeOrigin: origin });
    const lastAfterBootstrap = posted[posted.length - 1];
    expect(lastAfterBootstrap).toMatchObject({
      type: "yoao:asset-auth-sync",
      desktopCapability: { capabilityToken: "late-cap-token" },
    });

    syncAssetTransportPrincipal({ ownerKey: "bob", sessionId: "session-2", rootHandleRevision: 2 });
    const lastAfterSwitch = posted[posted.length - 1];
    expect(lastAfterSwitch).toMatchObject({
      type: "yoao:asset-auth-sync",
      principal: { ownerKey: "bob", sessionId: "session-2", rootHandleRevision: 2 },
    });

    bootstrapped.cleanup();
    const lastAfterCleanup = posted[posted.length - 1];
    expect(lastAfterCleanup).toMatchObject({
      type: "yoao:asset-auth-sync",
      desktopCapability: null,
    });
    stopSync();
  });
});
