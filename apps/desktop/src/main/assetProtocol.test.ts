import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createMemoryStreamOpener,
  DesktopAssetProtocolController,
  YOAO_ASSET_PRIVILEGE,
  type DesktopAssetGrantRecord,
} from "./assetProtocol.js";

const ALLOWED_ORIGIN = "http://127.0.0.1:18420";
const CONTENT_ID = "44444444-4444-4444-8444-444444444444";
const TASK_ID = "11111111-1111-4111-8111-111111111111";

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function makeRequest(url: string, headers: Record<string, string> = {}, method = "GET"): Request {
  return new Request(url, {
    method,
    headers: {
      Origin: ALLOWED_ORIGIN,
      ...headers,
    },
  });
}

describe("DesktopAssetProtocolController (yoao-asset://)", () => {
  it("declares privileged scheme with standard, secure, fetch API, and stream flags", () => {
    expect(YOAO_ASSET_PRIVILEGE.scheme).toBe("yoao-asset");
    expect(YOAO_ASSET_PRIVILEGE.privileges.standard).toBe(true);
    expect(YOAO_ASSET_PRIVILEGE.privileges.secure).toBe(true);
    expect(YOAO_ASSET_PRIVILEGE.privileges.supportFetchAPI).toBe(true);
    expect(YOAO_ASSET_PRIVILEGE.privileges.stream).toBe(true);
  });

  it("serves verified original 200 and conditional 304, then rejects after revocation", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const digest = sha256(payload);
    const revocations: unknown[] = [];
    const controller = new DesktopAssetProtocolController({
      allowedOrigin: ALLOWED_ORIGIN,
      onRevoked: (e) => revocations.push(e),
    });
    const cap = controller.getCapability();
    controller.setRootGrant("root_alpha", 1);
    controller.registerPermit({
      permitId: "prm_orig_0001",
      resourceKind: "original",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      rootHandle: "root_alpha",
      grantRevision: 1,
      expiresAtMs: Date.now() + 60_000,
      contentId: CONTENT_ID,
      sha256: digest,
      sizeBytes: payload.byteLength,
      mimeType: "image/png",
      ownerKind: "dataset_asset",
      openReadStream: createMemoryStreamOpener(payload, 3),
    });

    const url = `yoao-asset://local/originals/${CONTENT_ID}?content_id=${CONTENT_ID}&sha256=${digest}&permit=prm_orig_0001`;
    const res200 = await controller.handleRequest(makeRequest(url));
    expect(res200.status).toBe(200);
    expect(res200.headers.get("X-Original-Owner-Kind")).toBe("dataset_asset");
    expect(res200.headers.get("X-Original-Content-Id")).toBe(CONTENT_ID);
    expect(res200.headers.get("X-Content-SHA256")).toBe(digest);
    expect(new Uint8Array(await res200.arrayBuffer())).toEqual(payload);

    const res304 = await controller.handleRequest(
      makeRequest(url, {
        "If-None-Match": `"sha256:${digest}"`,
        "X-If-Original-Content-Id": CONTENT_ID,
      }),
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.get("X-Content-SHA256")).toBe(digest);

    controller.revokeRootHandle("root_alpha", "user_revoked");
    expect(revocations).toHaveLength(1);

    const resAfterRevoke = await controller.handleRequest(
      makeRequest(url, {
        "If-None-Match": `"sha256:${digest}"`,
        "X-If-Original-Content-Id": CONTENT_ID,
      }),
    );
    expect(resAfterRevoke.status).toBe(403);

    const telemetry = controller.getTelemetry();
    expect(telemetry.directBytesDelivered).toBe(payload.byteLength);
    expect(telemetry.apiMediaProxyBytes).toBe(0);
    expect(telemetry.requestsServed).toBe(2);
    expect(telemetry.requestsRejected).toBe(1);
  });

  it("prevents cross-read on same-digest different-grant and root switch with identical revision number", async () => {
    const sharedBytes = new Uint8Array([9, 8, 7, 6]);
    const digest = sha256(sharedBytes);
    const controller = new DesktopAssetProtocolController({
      allowedOrigin: ALLOWED_ORIGIN,
    });
    const cap = controller.getCapability();
    controller.setRootGrant("root_a", 1);
    controller.setRootGrant("root_b", 1);

    const basePermit: Omit<DesktopAssetGrantRecord, "permitId" | "rootHandle"> = {
      resourceKind: "original",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      grantRevision: 1,
      expiresAtMs: Date.now() + 60_000,
      contentId: CONTENT_ID,
      sha256: digest,
      sizeBytes: sharedBytes.byteLength,
      mimeType: "application/octet-stream",
      ownerKind: "dataset_asset",
      openReadStream: createMemoryStreamOpener(sharedBytes),
    };
    controller.registerPermit({ ...basePermit, permitId: "prm_root_a_1", rootHandle: "root_a" });
    controller.registerPermit({ ...basePermit, permitId: "prm_root_b_1", rootHandle: "root_b" });

    controller.revokeRootHandle("root_a", "switched_root");
    controller.setRootGrant("root_b", 1);

    const resA = await controller.handleRequest(
      makeRequest(`yoao-asset://local/originals/${CONTENT_ID}?permit=prm_root_a_1`),
    );
    expect(resA.status).toBe(403);

    const resB = await controller.handleRequest(
      makeRequest(`yoao-asset://local/originals/${CONTENT_ID}?permit=prm_root_b_1`),
    );
    expect(resB.status).toBe(200);
    expect(new Uint8Array(await resB.arrayBuffer())).toEqual(sharedBytes);
  });

  it("rejects cross-window origin mismatch, forbidden credential headers, expired permits, and raw paths", async () => {
    let fakeNow = 1_700_000_000_000;
    const payload = new Uint8Array([42, 43]);
    const digest = sha256(payload);
    const controller = new DesktopAssetProtocolController({
      allowedOrigin: ALLOWED_ORIGIN,
      now: () => fakeNow,
    });
    const cap = controller.getCapability();
    controller.setRootGrant("root_x", 1);
    controller.registerPermit({
      permitId: "prm_exp_0001",
      resourceKind: "original",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      rootHandle: "root_x",
      grantRevision: 1,
      expiresAtMs: fakeNow + 5_000,
      contentId: CONTENT_ID,
      sha256: digest,
      sizeBytes: payload.byteLength,
      mimeType: "application/octet-stream",
      ownerKind: "dataset_asset",
      openReadStream: createMemoryStreamOpener(payload),
    });

    const url = `yoao-asset://local/originals/${CONTENT_ID}?permit=prm_exp_0001`;

    const wrongOrigin = await controller.handleRequest(
      new Request(url, { headers: { Origin: "http://127.0.0.1:9999" } }),
    );
    expect(wrongOrigin.status).toBe(403);

    const noOrigin = await controller.handleRequest(new Request(url));
    expect(noOrigin.status).toBe(403);

    const withAuth = await controller.handleRequest(
      makeRequest(url, { Authorization: "Bearer secret" }),
    );
    expect(withAuth.status).toBe(403);

    const withCookie = await controller.handleRequest(makeRequest(url, { Cookie: "sid=1" }));
    expect(withCookie.status).toBe(403);

    const wrongCap = await controller.handleRequest(
      makeRequest(url, { "X-Yoao-Asset-Cap": "wrong-token" }),
    );
    expect(wrongCap.status).toBe(403);

    const traversal = await controller.handleRequest(
      makeRequest(`yoao-asset://local/originals/%2e%2e/etc/passwd?permit=prm_exp_0001`),
    );
    expect([400, 403]).toContain(traversal.status);

    const doubleEncodedTraversal = await controller.handleRequest(
      makeRequest(`yoao-asset://local/originals/%252e%252e/etc/passwd?permit=prm_exp_0001`),
    );
    expect(doubleEncodedTraversal.status).toBe(400);

    const windowsDrive = await controller.handleRequest(
      makeRequest(`yoao-asset://local/originals/C%3A/Windows/win.ini?permit=prm_exp_0001`),
    );
    expect(windowsDrive.status).toBe(400);

    fakeNow += 10_000;
    const expired = await controller.handleRequest(makeRequest(url));
    expect(expired.status).toBe(403);
  });

  it("enforces exact published node Range on point cloud LOD (200 manifest, 206 exact node, 416 misaligned/cross-node)", async () => {
    const node0 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const node1 = new Uint8Array([9, 10, 11, 12, 13, 14, 15, 16]);
    const nodesBin = new Uint8Array(16);
    nodesBin.set(node0, 0);
    nodesBin.set(node1, 8);
    const chunkSha = sha256(nodesBin);
    const sourceSha = "a".repeat(64);

    const controller = new DesktopAssetProtocolController({
      allowedOrigin: ALLOWED_ORIGIN,
    });
    const cap = controller.getCapability();
    controller.setRootGrant("lod_store", 2);

    const chunkUrl = `yoao-asset://local/tasks/${TASK_ID}/point-cloud/lod/chunks/${chunkSha}?source_content_id=${CONTENT_ID}&source_sha256=${sourceSha}&permit=prm_lod_node_1`;

    controller.registerPermit({
      permitId: "prm_lod_man_1",
      resourceKind: "point_cloud_lod_manifest",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      rootHandle: "lod_store",
      grantRevision: 2,
      expiresAtMs: Date.now() + 60_000,
      contentId: CONTENT_ID,
      sha256: chunkSha,
      sizeBytes: nodesBin.byteLength,
      mimeType: "application/json",
      taskId: TASK_ID,
      sourceContentId: CONTENT_ID,
      sourceSha256: sourceSha,
      lodManifest: {
        schema_version: "aap-pointcloud-lod/v1",
        task_id: TASK_ID,
        source_content_id: CONTENT_ID,
        source_sha256: sourceSha,
        chunk_file: { url: chunkUrl, sha256: chunkSha, size_bytes: 16 },
      },
    });

    controller.registerPermit({
      permitId: "prm_lod_node_1",
      resourceKind: "point_cloud_lod_node",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      rootHandle: "lod_store",
      grantRevision: 2,
      expiresAtMs: Date.now() + 60_000,
      contentId: CONTENT_ID,
      sha256: chunkSha,
      sizeBytes: nodesBin.byteLength,
      mimeType: "application/octet-stream",
      taskId: TASK_ID,
      sourceContentId: CONTENT_ID,
      sourceSha256: sourceSha,
      publishedNodes: [
        { id: "r", byteOffset: 0, byteLength: 8, sha256: sha256(node0) },
        { id: "r0", byteOffset: 8, byteLength: 8, sha256: sha256(node1) },
      ],
      openReadStream: createMemoryStreamOpener(nodesBin, 4),
    });

    const manifestUrl = `yoao-asset://local/tasks/${TASK_ID}/point-cloud/lod?source_content_id=${CONTENT_ID}&source_sha256=${sourceSha}&permit=prm_lod_man_1`;
    const manifestRes = await controller.handleRequest(makeRequest(manifestUrl));
    expect(manifestRes.status).toBe(200);
    const manifestJson = (await manifestRes.json()) as { chunk_file: { url: string } };
    expect(manifestJson.chunk_file.url).toBe(chunkUrl);

    const exactNodeRes = await controller.handleRequest(
      makeRequest(chunkUrl, { Range: "bytes=8-15" }),
    );
    expect(exactNodeRes.status).toBe(206);
    expect(exactNodeRes.headers.get("Content-Range")).toBe("bytes 8-15/16");
    expect(exactNodeRes.headers.get("X-Content-SHA256")).toBe(sha256(node1));
    expect(new Uint8Array(await exactNodeRes.arrayBuffer())).toEqual(node1);

    const crossNodeRes = await controller.handleRequest(
      makeRequest(chunkUrl, { Range: "bytes=4-11" }),
    );
    expect(crossNodeRes.status).toBe(416);

    const partialNodeRes = await controller.handleRequest(
      makeRequest(chunkUrl, { Range: "bytes=0-3" }),
    );
    expect(partialNodeRes.status).toBe(416);

    const noRangeRes = await controller.handleRequest(makeRequest(chunkUrl));
    expect(noRangeRes.status).toBe(416);
  });

  it("serves image pyramid tiles by exact permit and TIFF worker arbitrary bounded ranges separately", async () => {
    const tileBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02]);
    const tiffBytes = new Uint8Array(64);
    for (let i = 0; i < 64; i += 1) tiffBytes[i] = i;

    const controller = new DesktopAssetProtocolController({
      allowedOrigin: ALLOWED_ORIGIN,
    });
    const cap = controller.getCapability();
    controller.setRootGrant("managed_store", 1);

    controller.registerPermit({
      permitId: "prm_tile_001",
      resourceKind: "image_pyramid_tile",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      rootHandle: "managed_store",
      grantRevision: 1,
      expiresAtMs: Date.now() + 60_000,
      contentId: CONTENT_ID,
      sha256: sha256(tileBytes),
      sizeBytes: tileBytes.byteLength,
      mimeType: "image/webp",
      taskId: TASK_ID,
      generation: 3,
      tileCoord: { kind: "tile", level: 2, x: 4, y: 5 },
      openReadStream: createMemoryStreamOpener(tileBytes),
    });

    controller.registerPermit({
      permitId: "prm_tiff_001",
      resourceKind: "tiff_range",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      rootHandle: "managed_store",
      grantRevision: 1,
      expiresAtMs: Date.now() + 60_000,
      contentId: CONTENT_ID,
      sha256: sha256(tiffBytes),
      sizeBytes: tiffBytes.byteLength,
      mimeType: "image/tiff",
      versionToken: "ver-immutable-1",
      openReadStream: createMemoryStreamOpener(tiffBytes, 8),
    });

    const tileRes = await controller.handleRequest(
      makeRequest(
        `yoao-asset://local/tasks/${TASK_ID}/image-pyramid/generations/3/tiles/2/4/5?permit=prm_tile_001`,
      ),
    );
    expect(tileRes.status).toBe(200);
    expect(new Uint8Array(await tileRes.arrayBuffer())).toEqual(tileBytes);

    const wrongCoordRes = await controller.handleRequest(
      makeRequest(
        `yoao-asset://local/tasks/${TASK_ID}/image-pyramid/generations/3/tiles/2/4/6?permit=prm_tile_001`,
      ),
    );
    expect(wrongCoordRes.status).toBe(403);

    const tiffRes = await controller.handleRequest(
      makeRequest(`yoao-asset://local/tiff/${CONTENT_ID}?permit=prm_tiff_001`, {
        Range: "bytes=5-19",
      }),
    );
    expect(tiffRes.status).toBe(206);
    expect(tiffRes.headers.get("Content-Range")).toBe("bytes 5-19/64");
    expect(tiffRes.headers.get("X-Original-Version-Token")).toBe("ver-immutable-1");
    expect(new Uint8Array(await tiffRes.arrayBuffer())).toEqual(tiffBytes.subarray(5, 20));

    const tiffOob = await controller.handleRequest(
      makeRequest(`yoao-asset://local/tiff/${CONTENT_ID}?permit=prm_tiff_001`, {
        Range: "bytes=60-80",
      }),
    );
    expect(tiffOob.status).toBe(416);
  });

  it("aborts in-flight chunked streams immediately on mid-stream revocation", async () => {
    const payload = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) payload[i] = i % 251;
    const onRevoked = vi.fn();
    const controller = new DesktopAssetProtocolController({
      allowedOrigin: ALLOWED_ORIGIN,
      chunkSizeBytes: 32,
      onRevoked,
    });
    const cap = controller.getCapability();
    controller.setRootGrant("root_stream", 1);
    controller.registerPermit({
      permitId: "prm_stream_1",
      resourceKind: "original",
      accountId: "acc_1",
      sessionId: cap.sessionId,
      rootHandle: "root_stream",
      grantRevision: 1,
      expiresAtMs: Date.now() + 60_000,
      contentId: CONTENT_ID,
      sha256: sha256(payload),
      sizeBytes: payload.byteLength,
      mimeType: "application/octet-stream",
      ownerKind: "dataset_asset",
      openReadStream: createMemoryStreamOpener(payload, 32, 15),
    });

    const url = `yoao-asset://local/originals/${CONTENT_ID}?permit=prm_stream_1`;
    const res = await controller.handleRequest(makeRequest(url));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBe(32);

    controller.revokeRootHandle("root_stream", "mid_stream_revoke");
    expect(onRevoked).toHaveBeenCalledOnce();

    await expect(
      (async () => {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
        }
      })(),
    ).rejects.toThrow();

    const after = await controller.handleRequest(makeRequest(url));
    expect(after.status).toBe(403);
    expect(controller.getTelemetry().streamsAbortedOnRevocation).toBe(1);
    expect(controller.getTelemetry().apiMediaProxyBytes).toBe(0);
  });
});
