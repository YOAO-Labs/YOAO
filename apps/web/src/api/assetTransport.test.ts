import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES,
  AssetTransportError,
  buildAuthorizedCacheKey,
  captureAssetAuthorization,
  clearDesktopAssetCapability,
  computeSha256Hex,
  executeAssetRead,
  fetchAssetBlobWithTransport,
  readAssetBlobBytes,
  registerAssetCacheInvalidator,
  registerDesktopAssetCapability,
  rehydrateAssetTransportAuthorization,
  resetAssetTransportForTests,
  resolveAssetTransport,
  revokeAssetTransportAuthorization,
  syncAssetTransportPrincipal,
  type DesktopAssetCapabilityDeclaration,
} from "./assetTransport";
import type { MeResponse } from "./auth";
import { readOriginalBytes, readTaskOriginalImage } from "./originals";
import type { ImagePyramidManifestV1 } from "@/pages/Workbench/stage/imagePyramid";
import { ImageTileScheduler } from "@/pages/Workbench/stage/imageTileScheduler";
import {
  createTaskPointCloudLodFetcher,
  loadOctreeLodNodeBytes,
  loadPointCloudLodManifestV1,
} from "@/pages/Workbench/stages/three-d/pointCloudAssetCache";
import type {
  AapPointCloudLodManifestV1,
  AapPointCloudLodNodeV1,
} from "@/pages/Workbench/engine-gpu/octreeCullCompute";
import { useAuthStore } from "@/stores/authStore";
import {
  readOpfsBinary,
  resetOpfsBinaryCacheForTests,
  writeOpfsBinary,
} from "@/utils/opfsBinaryCache";
import { clearMemoryVerifiedBlobs } from "@/utils/verifiedAssetCache";

const CONTENT_ID = "44444444-4444-4444-8444-444444444444";
const TASK_ID = "11111111-1111-4111-8111-111111111111";

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeDesktopCapability(
  overrides: Partial<DesktopAssetCapabilityDeclaration> = {},
): DesktopAssetCapabilityDeclaration {
  const origin = window.location.origin;
  return {
    protocol: "yoao-asset:",
    host: "local",
    allowedOrigin: origin,
    rootHandleRevision: 1,
    capabilityToken: "desktop-cap-token-v1",
    verifier: (ctx) =>
      ctx.origin === origin &&
      ctx.protocol === "yoao-asset:" &&
      ctx.host === "local" &&
      ctx.capabilityToken === "desktop-cap-token-v1",
    ...overrides,
  };
}

function makeLodManifestPayload(
  chunkUrl: string,
  chunkSha256 = "a".repeat(64),
  sourceOverrides: Record<string, unknown> = {},
) {
  return {
    schema_version: "aap-pointcloud-lod/v1",
    generation: 1,
    source_fingerprint: "fp-1",
    total_points: 1,
    axis_convention: "iso_8855",
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    attributes: ["xyz"],
    node_format: "aap-pcnode-packed-v1",
    chunk_file: {
      content_id: CONTENT_ID,
      sha256: chunkSha256,
      size_bytes: 16,
      url: chunkUrl,
    },
    nodes: [
      {
        id: "root",
        parent: null,
        depth: 0,
        point_count: 1,
        spacing: 0,
        bounds: [0, 0, 0, 1, 1, 1],
        byte_offset: 8,
        byte_length: 8,
      },
    ],
    ...sourceOverrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  resetAssetTransportForTests();
  resetOpfsBinaryCacheForTests();
  clearMemoryVerifiedBlobs();
  syncAssetTransportPrincipal({ ownerKey: "alice", sessionId: "session-1" });
});

afterEach(() => {
  clearDesktopAssetCapability();
  resetAssetTransportForTests();
  resetOpfsBinaryCacheForTests();
  clearMemoryVerifiedBlobs();
  useAuthStore.getState().logout();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("assetTransport discriminated read types", () => {
  describe("full-original", () => {
    it("verifies HTTP 200, ownership, content_id, SHA-256, and byte length", async () => {
      const payload = new Uint8Array([10, 20, 30, 40, 50]);
      const digest = sha256Of(payload);
      const principal = captureAssetAuthorization();
      const fetchImpl = vi.fn(
        async () =>
          new Response(payload, {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "Content-Length": String(payload.byteLength),
              "X-Original-Owner-Kind": "dataset_asset",
              "X-Original-Content-Id": CONTENT_ID,
              "X-Content-SHA256": digest,
            },
          }),
      );

      const result = await executeAssetRead({
        kind: "full-original",
        url: `/api/v1/files/tasks/${TASK_ID}/original?content_id=${CONTENT_ID}&sha256=${digest}`,
        principal,
        expected: {
          contentId: CONTENT_ID,
          sha256: digest,
          sizeBytes: payload.byteLength,
          ownerKind: "dataset_asset",
          verificationState: "verified",
        },
        fetchImpl,
      });

      expect(result.kind).toBe("full-original");
      expect(result.status).toBe(200);
      expect(result.transport).toBe("web");
      expect(result.identity).toEqual({
        ownerKind: "dataset_asset",
        contentId: CONTENT_ID,
        sha256: digest,
        sizeBytes: payload.byteLength,
        verificationState: "verified",
      });
      expect(await readAssetBlobBytes(result.blob)).toEqual(payload);
    });

    it("rejects SHA-256 mismatch, content_id mismatch, ownerKind mismatch, and MAX_BYTES overflow", async () => {
      const payload = new Uint8Array([1, 2, 3, 4]);
      const digest = sha256Of(payload);
      const tampered = new Uint8Array([1, 2, 3, 9]);
      const principal = captureAssetAuthorization();

      await expect(
        executeAssetRead({
          kind: "full-original",
          url: "/api/v1/files/original",
          principal,
          expected: {
            contentId: CONTENT_ID,
            sha256: digest,
            sizeBytes: 4,
            verificationState: "verified",
          },
          fetchImpl: async () =>
            new Response(tampered, {
              status: 200,
              headers: { "Content-Length": "4" },
            }),
        }),
      ).rejects.toMatchObject({ code: "content_digest_mismatch" });

      await expect(
        executeAssetRead({
          kind: "full-original",
          url: "/api/v1/files/original",
          principal,
          expected: {
            contentId: CONTENT_ID,
            sha256: digest,
            ownerKind: "dataset_asset",
            verificationState: "verified",
          },
          fetchImpl: async () =>
            new Response(payload, {
              status: 200,
              headers: {
                "Content-Length": "4",
                "X-Original-Owner-Kind": "task_original",
                "X-Original-Content-Id": CONTENT_ID,
                "X-Content-SHA256": digest,
              },
            }),
        }),
      ).rejects.toMatchObject({ code: "content_identity_mismatch" });

      await expect(
        executeAssetRead({
          kind: "full-original",
          url: "/api/v1/files/original",
          principal,
          expected: {
            contentId: CONTENT_ID,
            sha256: digest,
            verificationState: "verified",
          },
          fetchImpl: async () =>
            new Response(payload, {
              status: 200,
              headers: {
                "Content-Length": "4",
                "X-Original-Content-Id": "55555555-5555-4555-8555-555555555555",
              },
            }),
        }),
      ).rejects.toMatchObject({ code: "content_identity_mismatch" });

      const overLimitFetch = vi.fn();
      await expect(
        executeAssetRead({
          kind: "full-original",
          url: "/api/v1/files/original",
          principal,
          expected: {
            contentId: CONTENT_ID,
            sha256: digest,
            sizeBytes: ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES + 1,
            verificationState: "verified",
          },
          fetchImpl: overLimitFetch,
        }),
      ).rejects.toMatchObject({ code: "size_limit_exceeded", status: 413 });
      expect(overLimitFetch).not.toHaveBeenCalled();

      await expect(
        executeAssetRead({
          kind: "full-original",
          url: "/api/v1/files/original",
          principal,
          maxBytes: 3,
          expected: {
            contentId: CONTENT_ID,
            sha256: digest,
            verificationState: "verified",
          },
          fetchImpl: async () => new Response(payload, { status: 200 }),
        }),
      ).rejects.toMatchObject({ code: "size_limit_exceeded", status: 413 });
    });
  });

  describe("conditional-read", () => {
    it("reuses verified cache on HTTP 304 only when authorization, identity, digest, and size all match", async () => {
      const payload = new Uint8Array([7, 8, 9, 10]);
      const digest = sha256Of(payload);
      const cachedBlob = new Blob([payload], { type: "image/png" });
      const principal = captureAssetAuthorization();
      const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        expect(init.headers).toMatchObject({
          "If-None-Match": `"sha256:${digest}"`,
          "X-If-Original-Content-Id": CONTENT_ID,
        });
        return new Response(null, {
          status: 304,
          headers: {
            "X-Original-Owner-Kind": "dataset_asset",
            "X-Original-Content-Id": CONTENT_ID,
            "X-Content-SHA256": digest,
            "X-Original-Size-Bytes": String(payload.byteLength),
          },
        });
      });

      const result = await executeAssetRead({
        kind: "conditional-read",
        url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
        principal,
        cached: {
          blob: cachedBlob,
          identity: {
            ownerKind: "dataset_asset",
            contentId: CONTENT_ID,
            sha256: digest,
            sizeBytes: payload.byteLength,
            verificationState: "verified",
          },
        },
        fetchImpl,
      });

      expect(result.status).toBe(304);
      expect(result.fromCache).toBe(true);
      expect(result.blob).toBe(cachedBlob);
    });

    it("fails HTTP 304 when no matching verified cache entry exists or metadata mismatches", async () => {
      const payload = new Uint8Array([7, 8, 9, 10]);
      const digest = sha256Of(payload);
      const principal = captureAssetAuthorization();

      await expect(
        executeAssetRead({
          kind: "conditional-read",
          url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
          principal,
          cached: null,
          fetchImpl: async () =>
            new Response(null, {
              status: 304,
              headers: {
                "X-Original-Owner-Kind": "dataset_asset",
                "X-Original-Content-Id": CONTENT_ID,
                "X-Content-SHA256": digest,
              },
            }),
        }),
      ).rejects.toMatchObject({ code: "conditional_cache_missing" });

      await expect(
        executeAssetRead({
          kind: "conditional-read",
          url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
          principal,
          cached: {
            blob: new Blob([payload]),
            identity: {
              ownerKind: "dataset_asset",
              contentId: CONTENT_ID,
              sha256: digest,
              sizeBytes: payload.byteLength,
              verificationState: "verified",
            },
          },
          fetchImpl: async () =>
            new Response(null, {
              status: 304,
              headers: {
                "X-Original-Owner-Kind": "dataset_asset",
                "X-Original-Content-Id": CONTENT_ID,
                "X-Content-SHA256": "b".repeat(64),
                "X-Original-Size-Bytes": String(payload.byteLength),
              },
            }),
        }),
      ).rejects.toMatchObject({ code: "content_identity_mismatch" });
    });

    it("re-verifies the full body on HTTP 200 and rejects tampered bodies before cache write", async () => {
      const payload = new Uint8Array([11, 22, 33, 44, 55, 66]);
      const digest = sha256Of(payload);
      const principal = captureAssetAuthorization();
      const onWrite = vi.fn();

      const valid = await executeAssetRead({
        kind: "conditional-read",
        url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
        principal,
        cached: null,
        onVerifiedCacheWrite: onWrite,
        fetchImpl: async () =>
          new Response(payload, {
            status: 200,
            headers: {
              "Content-Length": String(payload.byteLength),
              "X-Original-Owner-Kind": "task_original",
              "X-Original-Content-Id": CONTENT_ID,
              "X-Content-SHA256": digest,
            },
          }),
      });
      expect(valid.status).toBe(200);
      expect(valid.fromCache).toBe(false);
      expect(onWrite).toHaveBeenCalledOnce();

      const badWrite = vi.fn();
      await expect(
        executeAssetRead({
          kind: "conditional-read",
          url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
          principal,
          cached: null,
          onVerifiedCacheWrite: badWrite,
          fetchImpl: async () =>
            new Response(new Uint8Array([11, 22, 33, 44, 55, 99]), {
              status: 200,
              headers: {
                "Content-Length": "6",
                "X-Original-Owner-Kind": "task_original",
                "X-Original-Content-Id": CONTENT_ID,
                "X-Content-SHA256": digest,
              },
            }),
        }),
      ).rejects.toMatchObject({ code: "content_digest_mismatch" });
      expect(badWrite).not.toHaveBeenCalled();
    });
  });

  describe("lod-manifest", () => {
    it("verifies 200 JSON schema, task, source_content_id, source_sha256, and controlled chunk URL", async () => {
      const principal = captureAssetAuthorization();
      const sourceSha = "c".repeat(64);
      const chunkSha = "d".repeat(64);
      const basePath = `/api/v1/tasks/${TASK_ID}/point-cloud/lod`;
      const query = `?source_content_id=${CONTENT_ID}&source_sha256=${sourceSha}`;
      const chunkPath = `${basePath}/chunks/${chunkSha}${query}`;

      const result = await executeAssetRead({
        kind: "lod-manifest",
        url: `${basePath}${query}`,
        taskId: TASK_ID,
        principal,
        expectedSourceContentId: CONTENT_ID,
        expectedSourceSha256: sourceSha,
        fetchImpl: async () =>
          new Response(
            JSON.stringify(
              makeLodManifestPayload(chunkPath, chunkSha, {
                source_content_id: CONTENT_ID,
                source_sha256: sourceSha,
              }),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      });

      expect(result.kind).toBe("lod-manifest");
      expect(result.status).toBe(200);
      expect(result.sourceContentId).toBe(CONTENT_ID);
      expect(result.sourceSha256).toBe(sourceSha);
      expect(result.chunkUrl).toBe(`${window.location.origin}${chunkPath}`);
    });

    it("rejects foreign chunk URLs, wrong task, schema mismatch, and mismatched source identity", async () => {
      const principal = captureAssetAuthorization();
      const sourceSha = "c".repeat(64);
      const chunkSha = "d".repeat(64);
      const basePath = `/api/v1/tasks/${TASK_ID}/point-cloud/lod`;
      const query = `?source_content_id=${CONTENT_ID}&source_sha256=${sourceSha}`;

      await expect(
        executeAssetRead({
          kind: "lod-manifest",
          url: `${basePath}${query}`,
          taskId: TASK_ID,
          principal,
          fetchImpl: async () =>
            new Response(
              JSON.stringify(
                makeLodManifestPayload(`https://evil.invalid/chunks/${chunkSha}`, chunkSha),
              ),
              { status: 200 },
            ),
        }),
      ).rejects.toMatchObject({ code: "uncontrolled_chunk_url" });

      await expect(
        executeAssetRead({
          kind: "lod-manifest",
          url: `${basePath}${query}`,
          taskId: "22222222-2222-4222-8222-222222222222",
          principal,
          fetchImpl: vi.fn(),
        }),
      ).rejects.toMatchObject({ code: "uncontrolled_chunk_url" });

      await expect(
        executeAssetRead({
          kind: "lod-manifest",
          url: `${basePath}${query}`,
          taskId: TASK_ID,
          principal,
          fetchImpl: async () =>
            new Response(JSON.stringify({ schema_version: "bad/v0" }), { status: 200 }),
        }),
      ).rejects.toMatchObject({ code: "invalid_lod_manifest" });

      await expect(
        executeAssetRead({
          kind: "lod-manifest",
          url: `${basePath}${query}`,
          taskId: TASK_ID,
          principal,
          fetchImpl: async () =>
            new Response(
              JSON.stringify(
                makeLodManifestPayload(`${basePath}/chunks/${chunkSha}${query}`, chunkSha, {
                  source_sha256: "e".repeat(64),
                }),
              ),
              { status: 200 },
            ),
        }),
      ).rejects.toMatchObject({ code: "content_identity_mismatch" });
    });
  });

  describe("byte-range", () => {
    it("verifies HTTP 206, Content-Range, exact byte length, and never runs full-file SHA-256 on immutable-verified-version", async () => {
      const slice = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
      const principal = captureAssetAuthorization();
      const digestSpy = vi.spyOn(globalThis.crypto.subtle, "digest");

      const result = await executeAssetRead({
        kind: "byte-range",
        url: "/chunk.bin",
        principal,
        start: 8,
        end: 15,
        expectedTotalBytes: 32,
        integrity: {
          kind: "immutable-verified-version",
          sourceIdentity: CONTENT_ID,
          versionToken: "v1:immutable",
        },
        fetchImpl: async (_url, init) => {
          expect(init.headers).toEqual({ Range: "bytes=8-15" });
          return new Response(slice, {
            status: 206,
            headers: { "Content-Range": "bytes 8-15/32" },
          });
        },
      });

      expect(result.kind).toBe("byte-range");
      expect(result.status).toBe(206);
      expect(result.bytes).toEqual(slice);
      expect(result.totalBytes).toBe(32);
      expect(digestSpy).not.toHaveBeenCalled();
    });

    it("validates trusted chunk digest when integrity is chunk-sha256", async () => {
      const slice = new Uint8Array([1, 3, 5, 7]);
      const chunkDigest = sha256Of(slice);
      const principal = captureAssetAuthorization();

      const ok = await executeAssetRead({
        kind: "byte-range",
        url: "/chunk.bin",
        principal,
        start: 0,
        end: 3,
        expectedTotalBytes: 16,
        integrity: { kind: "chunk-sha256", sha256: chunkDigest },
        fetchImpl: async () =>
          new Response(slice, {
            status: 206,
            headers: { "Content-Range": "bytes 0-3/16" },
          }),
      });
      expect(ok.bytes).toEqual(slice);

      await expect(
        executeAssetRead({
          kind: "byte-range",
          url: "/chunk.bin",
          principal,
          start: 0,
          end: 3,
          expectedTotalBytes: 16,
          integrity: { kind: "chunk-sha256", sha256: chunkDigest },
          fetchImpl: async () =>
            new Response(new Uint8Array([1, 3, 5, 8]), {
              status: 206,
              headers: { "Content-Range": "bytes 0-3/16" },
            }),
        }),
      ).rejects.toMatchObject({ code: "content_digest_mismatch" });
    });

    it("rejects range start, end, total, status 200, and byte length mismatches", async () => {
      const principal = captureAssetAuthorization();
      const integrity = {
        kind: "immutable-verified-version" as const,
        sourceIdentity: CONTENT_ID,
        versionToken: "v1",
      };

      await expect(
        executeAssetRead({
          kind: "byte-range",
          url: "/chunk.bin",
          principal,
          start: 8,
          end: 15,
          expectedTotalBytes: 16,
          integrity,
          fetchImpl: async () => new Response(new Uint8Array(16), { status: 200 }),
        }),
      ).rejects.toMatchObject({ code: "unexpected_status" });

      for (const badRange of ["bytes 0-7/16", "bytes 8-14/16", "bytes 8-15/17", "bytes */16", ""]) {
        await expect(
          executeAssetRead({
            kind: "byte-range",
            url: "/chunk.bin",
            principal,
            start: 8,
            end: 15,
            expectedTotalBytes: 16,
            integrity,
            fetchImpl: async () =>
              new Response(new Uint8Array(8), {
                status: 206,
                headers: badRange ? { "Content-Range": badRange } : undefined,
              }),
          }),
        ).rejects.toMatchObject({ code: "invalid_content_range" });
      }

      await expect(
        executeAssetRead({
          kind: "byte-range",
          url: "/chunk.bin",
          principal,
          start: 8,
          end: 15,
          expectedTotalBytes: 16,
          integrity,
          fetchImpl: async () =>
            new Response(new Uint8Array(4), {
              status: 206,
              headers: { "Content-Range": "bytes 8-15/16" },
            }),
        }),
      ).rejects.toMatchObject({ code: "range_length_mismatch" });

      await expect(
        executeAssetRead({
          kind: "byte-range",
          url: "/chunk.bin",
          principal,
          start: 8,
          end: 15,
          expectedTotalBytes: 16,
          integrity,
          fetchImpl: async () =>
            new Response(new Uint8Array(12), {
              status: 206,
              headers: { "Content-Range": "bytes 8-15/16" },
            }),
        }),
      ).rejects.toMatchObject({ code: "range_length_mismatch" });
    });
  });
});

describe("desktop yoao-asset: transport security boundaries", () => {
  it("rejects yoao-asset: when desktop capability is unannounced even if unverified globals exist", async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.__YOAO_DESKTOP_ASSET__ = { enabled: true, host: "local" };
    try {
      expect(() => resolveAssetTransport("yoao-asset://local/assets/a.bin")).toThrow(
        AssetTransportError,
      );
      try {
        resolveAssetTransport("yoao-asset://local/assets/a.bin");
      } catch (error) {
        expect(error).toMatchObject({ code: "desktop_capability_unannounced" });
      }
    } finally {
      delete g.__YOAO_DESKTOP_ASSET__;
    }
  });

  it("rejects capability registration when origin or verifier fails", () => {
    expect(() =>
      registerDesktopAssetCapability(
        makeDesktopCapability({ allowedOrigin: "https://other.invalid" }),
      ),
    ).toThrow(AssetTransportError);

    expect(() =>
      registerDesktopAssetCapability(makeDesktopCapability({ verifier: () => false })),
    ).toThrow(AssetTransportError);
  });

  it("never forwards Web session credentials or cookies to yoao-asset:", async () => {
    const payload = new Uint8Array([42, 43, 44]);
    const digest = sha256Of(payload);
    const desktopFetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.credentials).toBe("omit");
      expect(init.redirect).toBe("error");
      const headers = (init.headers as Record<string, string> | undefined) ?? {};
      const headerNames = Object.keys(headers).map((key) => key.toLowerCase());
      expect(headerNames).not.toContain("authorization");
      expect(headerNames).not.toContain("cookie");
      expect(headerNames).not.toContain("x-csrf-token");
      return new Response(payload, {
        status: 200,
        headers: {
          "Content-Length": String(payload.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      });
    });

    registerDesktopAssetCapability(makeDesktopCapability({ fetchImpl: desktopFetch }));
    const principal = captureAssetAuthorization();

    const result = await executeAssetRead({
      kind: "full-original",
      url: `yoao-asset://local/assets/${CONTENT_ID}?content_id=${CONTENT_ID}&sha256=${digest}`,
      principal,
      requestCredentials: "include",
      headers: {
        Authorization: "Bearer super-secret-web-token",
        Cookie: "session=secret",
        "X-CSRF-Token": "csrf-secret",
        "X-Request-Trace": "allowed-trace",
      },
      expected: {
        contentId: CONTENT_ID,
        sha256: digest,
        sizeBytes: payload.byteLength,
        verificationState: "verified",
      },
    });

    expect(result.transport).toBe("desktop-yoao-asset");
    expect(desktopFetch).toHaveBeenCalledOnce();
    const sentHeaders = (desktopFetch.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(sentHeaders["X-Request-Trace"]).toBe("allowed-trace");
  });

  it.each([
    "yoao-asset://local/../etc/passwd",
    "yoao-asset://local/assets/../../secret",
    "yoao-asset://local/%2e%2e/secret",
    "yoao-asset://local/%252e%252e/secret",
    "yoao-asset://local/assets/%2fetc%2fpasswd",
    "yoao-asset://local/assets\\secret",
    "yoao-asset://local/assets/%5csecret",
    "yoao-asset://local/assets/%00secret",
    "yoao-asset://local//etc/passwd",
    "yoao-asset://local/C:/Windows/win.ini",
    "yoao-asset://evil/assets/file.bin",
    "yoao-asset://user@local/assets/file.bin",
    "yoao-asset://local/assets/file.bin#frag",
    "file:///etc/passwd",
    "C:\\Windows\\win.ini",
    "\\\\server\\share\\file.bin",
  ])("rejects path traversal, root escape, and raw filesystem URL: %s", (badUrl) => {
    registerDesktopAssetCapability(makeDesktopCapability());
    expect(() => resolveAssetTransport(badUrl)).toThrow(AssetTransportError);
  });

  it("rejects unexpected redirects and cross-protocol redirects", async () => {
    registerDesktopAssetCapability(makeDesktopCapability());
    const principal = captureAssetAuthorization();
    const payload = new Uint8Array([1, 2]);
    const digest = sha256Of(payload);

    await expect(
      executeAssetRead({
        kind: "full-original",
        url: `yoao-asset://local/assets/${CONTENT_ID}`,
        principal,
        expected: { contentId: CONTENT_ID, sha256: digest, verificationState: "verified" },
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { Location: "https://evil.invalid/x" } }),
      }),
    ).rejects.toMatchObject({ code: "unexpected_redirect" });

    await expect(
      executeAssetRead({
        kind: "full-original",
        url: `yoao-asset://local/assets/${CONTENT_ID}`,
        principal,
        expected: { contentId: CONTENT_ID, sha256: digest, verificationState: "verified" },
        fetchImpl: async () => {
          const response = new Response(payload, { status: 200 });
          Object.defineProperty(response, "url", { value: "https://evil.invalid/hijack" });
          return response;
        },
      }),
    ).rejects.toMatchObject({ code: "unexpected_redirect" });

    await expect(
      executeAssetRead({
        kind: "full-original",
        url: "/api/v1/files/original",
        principal,
        expected: { contentId: CONTENT_ID, sha256: digest, verificationState: "verified" },
        fetchImpl: async () => {
          const response = new Response(payload, { status: 200 });
          Object.defineProperty(response, "redirected", { value: true });
          return response;
        },
      }),
    ).rejects.toMatchObject({ code: "unexpected_redirect" });
  });
});

describe("revocation, authorization generation, and cross-principal cache isolation", () => {
  it("aborts in-flight reads immediately on revocation and blocks late cache write-backs", async () => {
    const payload = new Uint8Array([5, 6, 7, 8]);
    const digest = sha256Of(payload);
    const principal = captureAssetAuthorization();
    const pendingResponse = deferred<Response>();
    let capturedSignal: AbortSignal | null = null;
    const cacheWrite = vi.fn();

    const readPromise = executeAssetRead({
      kind: "conditional-read",
      url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
      principal,
      cached: null,
      onVerifiedCacheWrite: cacheWrite,
      fetchImpl: async (_url, init) => {
        capturedSignal = init.signal ?? null;
        return pendingResponse.promise;
      },
    });

    await vi.waitFor(() => expect(capturedSignal).not.toBeNull());
    expect(capturedSignal!.aborted).toBe(false);

    revokeAssetTransportAuthorization({ reason: "permission_revoked" });
    expect(capturedSignal!.aborted).toBe(true);

    pendingResponse.resolve(
      new Response(payload, {
        status: 200,
        headers: {
          "Content-Length": String(payload.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      }),
    );

    await expect(readPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(cacheWrite).not.toHaveBeenCalled();
  });

  it("invalidates memory cache, blocks OPFS hits even before async cleanup completes, and survives restart", async () => {
    const node: AapPointCloudLodNodeV1 = {
      id: "root",
      parent: null,
      depth: 0,
      point_count: 1,
      spacing: 0,
      bounds: [0, 0, 0, 1, 1, 1],
      byte_offset: 0,
      byte_length: 8,
    };
    const manifest: AapPointCloudLodManifestV1 = {
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: "revocation-pcd",
      total_points: 1,
      axis_convention: "iso_8855",
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
      attributes: ["xyz"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: { content_id: CONTENT_ID, sha256: "f".repeat(64), size_bytes: 16, url: "/chunk" },
      nodes: [node],
    };
    const initialBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const fetchImpl = vi.fn(
      async () =>
        new Response(initialBytes, {
          status: 206,
          headers: { "Content-Range": "bytes 0-7/16" },
        }),
    );

    const first = await loadOctreeLodNodeBytes(manifest, node, { fetchImpl });
    expect(first.source).toBe("range-http");
    const memHit = await loadOctreeLodNodeBytes(manifest, node, { fetchImpl });
    expect(memHit.source).toBe("memory");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const gen1Principal = captureAssetAuthorization();
    const staleOpfsKey = buildAuthorizedCacheKey(gen1Principal, "pcd-decoded-v1", "stale-entry");
    await writeOpfsBinary("pcd-decoded-v1", staleOpfsKey, initialBytes);

    revokeAssetTransportAuthorization({ reason: "directory_revoked", clearCaches: false });

    expect(await readOpfsBinary("pcd-decoded-v1", staleOpfsKey)).toEqual(initialBytes);
    const gen2Principal = captureAssetAuthorization();
    const gen2Key = buildAuthorizedCacheKey(gen2Principal, "pcd-decoded-v1", "stale-entry");
    expect(gen2Key).not.toBe(staleOpfsKey);
    expect(await readOpfsBinary("pcd-decoded-v1", gen2Key)).toBeNull();

    const afterRevokeFetch = vi.fn(async () => new Response(null, { status: 403 }));
    await expect(
      loadOctreeLodNodeBytes(manifest, node, { fetchImpl: afterRevokeFetch }),
    ).rejects.toMatchObject({ status: 403 });
    expect(afterRevokeFetch).toHaveBeenCalledOnce();

    const restartedPrincipal = rehydrateAssetTransportAuthorization({
      ownerKey: "alice",
      sessionId: "session-1",
    });
    expect(restartedPrincipal.authorizationGeneration).toBe(gen2Principal.authorizationGeneration);
    const restartedKey = buildAuthorizedCacheKey(
      restartedPrincipal,
      "pcd-decoded-v1",
      "stale-entry",
    );
    expect(restartedKey).not.toBe(staleOpfsKey);
    expect(await readOpfsBinary("pcd-decoded-v1", restartedKey)).toBeNull();
  });

  it("never shares cache across principals even when content SHA-256 digest is identical", async () => {
    const sharedSha = "9".repeat(64);
    const alicePrincipal = syncAssetTransportPrincipal({
      ownerKey: "alice",
      sessionId: "session-a",
    });
    const aliceKey = buildAuthorizedCacheKey(alicePrincipal, "video-chunks-v1", sharedSha);
    await writeOpfsBinary("video-chunks-v1", aliceKey, new Uint8Array([9, 9, 9]));

    const bobPrincipal = syncAssetTransportPrincipal({
      ownerKey: "bob",
      sessionId: "session-b",
    });
    const bobKey = buildAuthorizedCacheKey(bobPrincipal, "video-chunks-v1", sharedSha);

    expect(bobKey).not.toBe(aliceKey);
    expect(await readOpfsBinary("video-chunks-v1", bobKey)).toBeNull();
  });

  it("supports verified yoao-asset: in pointCloud LOD fetcher without forwarding Web credentials", async () => {
    const sourceSha = "a".repeat(64);
    const chunkSha = "b".repeat(64);
    const manifestUrl = `yoao-asset://local/tasks/${TASK_ID}/point-cloud/lod?source_content_id=${CONTENT_ID}&source_sha256=${sourceSha}`;
    const chunkUrl = `yoao-asset://local/tasks/${TASK_ID}/point-cloud/lod/chunks/${chunkSha}?source_content_id=${CONTENT_ID}&source_sha256=${sourceSha}`;

    expect(() => createTaskPointCloudLodFetcher(manifestUrl, TASK_ID)).toThrow(AssetTransportError);

    const desktopFetch = vi.fn(async (input: string, init: RequestInit) => {
      expect(init.credentials).toBe("omit");
      expect(init.redirect).toBe("error");
      const headers = (init.headers as Record<string, string> | undefined) ?? {};
      expect(headers.Authorization).toBeUndefined();
      if (input === manifestUrl) {
        return new Response(JSON.stringify(makeLodManifestPayload(chunkUrl, chunkSha)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), {
        status: 206,
        headers: { "Content-Range": "bytes 8-15/16" },
      });
    });

    registerDesktopAssetCapability(makeDesktopCapability({ fetchImpl: desktopFetch }));
    const fetcher = createTaskPointCloudLodFetcher(manifestUrl, TASK_ID);
    const manifest = await loadPointCloudLodManifestV1(manifestUrl, undefined, fetcher, {
      taskId: TASK_ID,
      expectedSourceContentId: CONTENT_ID,
      expectedSourceSha256: sourceSha,
    });
    expect(manifest.chunk_file.url).toBe(chunkUrl);

    const nodeResult = await loadOctreeLodNodeBytes(manifest, manifest.nodes[0], {
      fetchImpl: fetcher,
    });
    expect(nodeResult.bytes).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(desktopFetch).toHaveBeenCalledTimes(2);
  });

  it("integrates originals.ts full-original, conditional-read, and revocation invalidation", async () => {
    const payload = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const digest = sha256Of(payload);
    useAuthStore.getState().setAuth("alice-token", { id: "alice" } as MeResponse);

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      new Response(payload, {
        status: 200,
        headers: {
          "Content-Length": String(payload.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      }),
    );

    const first = await readTaskOriginalImage({ kind: "task", taskId: TASK_ID });
    expect(first.identity.sha256).toBe(digest);
    expect(first.blob.size).toBe(payload.byteLength);

    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: {
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
          "X-Original-Size-Bytes": String(payload.byteLength),
        },
      }),
    );
    const second = await readTaskOriginalImage({ kind: "task", taskId: TASK_ID });
    expect(second.blob.size).toBe(payload.byteLength);

    const invalidationSpy = vi.fn();
    const unregister = registerAssetCacheInvalidator(invalidationSpy);
    revokeAssetTransportAuthorization({ reason: "manual_revoke" });
    expect(invalidationSpy).toHaveBeenCalledOnce();
    unregister();

    fetchSpy.mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: {
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
          "X-Original-Size-Bytes": String(payload.byteLength),
        },
      }),
    );
    await expect(readTaskOriginalImage({ kind: "task", taskId: TASK_ID })).rejects.toMatchObject({
      status: 409,
    });

    const downloadPath = `/api/v1/files/tasks/${TASK_ID}/original?content_id=${CONTENT_ID}&sha256=${digest}`;
    fetchSpy.mockResolvedValueOnce(
      new Response(new Uint8Array([0, 0, 0, 0]), {
        status: 200,
        headers: { "Content-Length": "4" },
      }),
    );
    await expect(readOriginalBytes(downloadPath)).rejects.toMatchObject({ status: 409 });

    const desktopFetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.credentials).toBe("omit");
      const headers = (init.headers as Record<string, string> | undefined) ?? {};
      expect(headers.Authorization).toBeUndefined();
      return new Response(payload, {
        status: 200,
        headers: {
          "Content-Length": String(payload.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      });
    });
    registerDesktopAssetCapability(makeDesktopCapability({ fetchImpl: desktopFetch }));
    const desktopBlob = await readOriginalBytes(
      `yoao-asset://local/originals/${CONTENT_ID}?content_id=${CONTENT_ID}&sha256=${digest}`,
    );
    expect(desktopBlob.size).toBe(payload.byteLength);
    expect(desktopFetch).toHaveBeenCalledOnce();
  });

  it("evicts decoded tiles and blocks stale OPFS tile hits in ImageTileScheduler on revocation", async () => {
    const manifest: ImagePyramidManifestV1 = {
      schema: "aap-image-pyramid/v1",
      generation: 1,
      sourceFingerprint: "sha256:tile-source",
      normalizationVersion: "exif-autorotate-srgb-v1",
      width: 512,
      height: 512,
      tileSize: 512,
      overlap: 0,
      format: "webp",
      levels: [{ level: 0, scaleFactor: 1, width: 512, height: 512, columns: 1, rows: 1 }],
      overview: { width: 512, height: 512, contentDigest: "sha256:overview" },
    };
    const desktopFetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.credentials).toBe("omit");
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    registerDesktopAssetCapability(makeDesktopCapability({ fetchImpl: desktopFetch }));

    let released = 0;
    const scheduler = new ImageTileScheduler({
      taskId: TASK_ID,
      sourceIdentity: "source/tile-revocation",
      generation: 1,
      manifest,
      budget: { retainedBytes: 4 * 1024 * 1024, concurrency: 1, overscanTiles: 0 },
      usePersistentTileCache: true,
      sign: async (coords) =>
        new Map(
          coords.map((c) => [
            `${c.level}/${c.x}/${c.y}`,
            `yoao-asset://local/tiles/${c.level}/${c.x}/${c.y}.webp`,
          ]),
        ),
      decodeBlob: async (_blob, geometry) => ({
        image: {} as HTMLCanvasElement,
        width: geometry.decodedWidth,
        height: geometry.decodedHeight,
        kind: "bitmap",
        hasObjectUrl: false,
        release: () => {
          released += 1;
        },
      }),
    });

    scheduler.update({ x: 0, y: 0, width: 512, height: 512 }, 1, 1);
    await vi.waitFor(() => expect(scheduler.getSnapshot().ready).toBe(1));
    expect(desktopFetch).toHaveBeenCalledTimes(1);

    revokeAssetTransportAuthorization({ reason: "tile_revocation", clearCaches: false });
    expect(scheduler.getSnapshot().ready).toBe(0);
    expect(scheduler.getTiles()).toHaveLength(0);
    expect(released).toBe(1);
    scheduler.dispose();
  });
});

describe("SHA-256 non-secure context fallback", () => {
  function stubUnavailableSubtleCrypto(): void {
    const existing = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: existing.getRandomValues.bind(existing),
      subtle: undefined,
    });
  }

  it("matches NIST FIPS 180-4 vectors and large binary payloads when crypto.subtle is unavailable", async () => {
    const encoder = new TextEncoder();
    const vectors: ReadonlyArray<{
      readonly label: string;
      readonly bytes: Uint8Array;
      readonly expected: string;
    }> = [
      {
        label: "empty",
        bytes: encoder.encode(""),
        expected: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
      {
        label: "abc",
        bytes: encoder.encode("abc"),
        expected: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      },
      {
        label: "55-byte single-block boundary",
        bytes: encoder.encode("a".repeat(55)),
        expected: sha256Of(encoder.encode("a".repeat(55))),
      },
      {
        label: "56-byte two-block NIST vector",
        bytes: encoder.encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        expected: "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
      },
      {
        label: "64-byte exact block",
        bytes: encoder.encode("b".repeat(64)),
        expected: sha256Of(encoder.encode("b".repeat(64))),
      },
      {
        label: "112-byte multi-block NIST vector",
        bytes: encoder.encode(
          "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
        ),
        expected: "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1",
      },
    ];

    const binaryPayload = new Uint8Array(5009);
    for (let i = 0; i < binaryPayload.byteLength; i += 1) {
      binaryPayload[i] = (i * 131 + 17) & 0xff;
    }
    const slicedSubarray = binaryPayload.subarray(37, 4501);

    stubUnavailableSubtleCrypto();

    for (const vector of vectors) {
      expect(await computeSha256Hex(vector.bytes), vector.label).toBe(vector.expected);
    }
    expect(await computeSha256Hex(binaryPayload)).toBe(sha256Of(binaryPayload));
    expect(await computeSha256Hex(slicedSubarray)).toBe(sha256Of(slicedSubarray));
    expect(await computeSha256Hex(binaryPayload.buffer)).toBe(sha256Of(binaryPayload));

    vi.stubGlobal("crypto", undefined);
    expect(await computeSha256Hex(encoder.encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("uses native crypto.subtle.digest when available", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const digestSpy = vi.spyOn(globalThis.crypto.subtle, "digest");

    const result = await computeSha256Hex(payload);

    expect(result).toBe(sha256Of(payload));
    expect(digestSpy).toHaveBeenCalledTimes(1);
  });

  it("supports cold-loading readTaskOriginalImage and executeAssetRead reads without crypto.subtle while still rejecting tampered bytes", async () => {
    const payload = new Uint8Array(4321);
    for (let i = 0; i < payload.byteLength; i += 1) {
      payload[i] = (i * 73 + 9) & 0xff;
    }
    const digest = sha256Of(payload);
    const corrupted = new Uint8Array(payload);
    corrupted[corrupted.byteLength - 1] ^= 0xff;

    stubUnavailableSubtleCrypto();
    const principal = captureAssetAuthorization();

    const fullOriginal = await executeAssetRead({
      kind: "full-original",
      url: `/api/v1/files/tasks/${TASK_ID}/original?content_id=${CONTENT_ID}&sha256=${digest}`,
      principal,
      expected: {
        contentId: CONTENT_ID,
        sha256: digest,
        sizeBytes: payload.byteLength,
        ownerKind: "dataset_asset",
        verificationState: "verified",
      },
      fetchImpl: async () =>
        new Response(payload, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(payload.byteLength),
            "X-Original-Owner-Kind": "dataset_asset",
            "X-Original-Content-Id": CONTENT_ID,
            "X-Content-SHA256": digest,
          },
        }),
    });
    expect(fullOriginal.identity.sha256).toBe(digest);
    expect(fullOriginal.blob.size).toBe(payload.byteLength);

    await expect(
      executeAssetRead({
        kind: "full-original",
        url: `/api/v1/files/tasks/${TASK_ID}/original?content_id=${CONTENT_ID}&sha256=${digest}`,
        principal,
        expected: {
          contentId: CONTENT_ID,
          sha256: digest,
          sizeBytes: payload.byteLength,
          ownerKind: "dataset_asset",
          verificationState: "verified",
        },
        fetchImpl: async () =>
          new Response(corrupted, {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "Content-Length": String(corrupted.byteLength),
              "X-Original-Owner-Kind": "dataset_asset",
              "X-Original-Content-Id": CONTENT_ID,
              "X-Content-SHA256": digest,
            },
          }),
      }),
    ).rejects.toMatchObject({ code: "content_digest_mismatch", status: 409 });

    const conditional = await executeAssetRead({
      kind: "conditional-read",
      url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
      principal,
      cached: null,
      expectedOwnerKinds: ["dataset_asset", "task_original"],
      fetchImpl: async () =>
        new Response(payload, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(payload.byteLength),
            "X-Original-Owner-Kind": "dataset_asset",
            "X-Original-Content-Id": CONTENT_ID,
            "X-Content-SHA256": digest,
          },
        }),
    });
    expect(conditional.identity.sha256).toBe(digest);
    expect(conditional.blob.size).toBe(payload.byteLength);

    await expect(
      executeAssetRead({
        kind: "conditional-read",
        url: `/api/v1/files/tasks/${TASK_ID}/original-image`,
        principal,
        cached: null,
        expectedOwnerKinds: ["dataset_asset", "task_original"],
        fetchImpl: async () =>
          new Response(corrupted, {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "Content-Length": String(corrupted.byteLength),
              "X-Original-Owner-Kind": "dataset_asset",
              "X-Original-Content-Id": CONTENT_ID,
              "X-Content-SHA256": digest,
            },
          }),
      }),
    ).rejects.toMatchObject({ code: "content_digest_mismatch", status: 409 });

    const chunkSlice = payload.subarray(0, 256);
    const chunkDigest = sha256Of(chunkSlice);
    const byteRange = await executeAssetRead({
      kind: "byte-range",
      url: "/chunk.bin",
      principal,
      start: 0,
      end: 255,
      expectedTotalBytes: payload.byteLength,
      integrity: { kind: "chunk-sha256", sha256: chunkDigest },
      fetchImpl: async () =>
        new Response(chunkSlice, {
          status: 206,
          headers: { "Content-Range": `bytes 0-255/${payload.byteLength}` },
        }),
    });
    expect(byteRange.bytes).toEqual(chunkSlice);

    const corruptedChunk = new Uint8Array(chunkSlice);
    corruptedChunk[0] ^= 0xff;
    await expect(
      executeAssetRead({
        kind: "byte-range",
        url: "/chunk.bin",
        principal,
        start: 0,
        end: 255,
        expectedTotalBytes: payload.byteLength,
        integrity: { kind: "chunk-sha256", sha256: chunkDigest },
        fetchImpl: async () =>
          new Response(corruptedChunk, {
            status: 206,
            headers: { "Content-Range": `bytes 0-255/${payload.byteLength}` },
          }),
      }),
    ).rejects.toMatchObject({ code: "content_digest_mismatch", status: 409 });

    useAuthStore.getState().setAuth("alice-token", { id: "alice" } as MeResponse);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      new Response(payload, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(payload.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      }),
    );

    const originalImage = await readTaskOriginalImage({ kind: "task", taskId: TASK_ID });
    expect(originalImage.identity.sha256).toBe(digest);
    expect(originalImage.blob.size).toBe(payload.byteLength);

    clearMemoryVerifiedBlobs();
    sessionStorage.clear();
    fetchSpy.mockResolvedValueOnce(
      new Response(corrupted, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(corrupted.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      }),
    );

    await expect(readTaskOriginalImage({ kind: "task", taskId: TASK_ID })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("preserves cache generation on reload for the same principal and revokes only when principal changes", () => {
    const revocations: Array<{ reason: string; clearCaches: boolean; generation: number }> = [];
    const unsubscribe = registerAssetCacheInvalidator((event) => {
      revocations.push({
        reason: event.reason,
        clearCaches: event.clearCaches,
        generation: event.authorizationGeneration,
      });
    });
    try {
      const before = captureAssetAuthorization();
      rehydrateAssetTransportAuthorization();
      const restored = syncAssetTransportPrincipal({
        ownerKey: "alice",
        sessionId: "session-1",
      });
      expect(restored.authorizationGeneration).toBe(before.authorizationGeneration);
      expect(revocations).toHaveLength(0);

      rehydrateAssetTransportAuthorization();
      const switched = syncAssetTransportPrincipal({
        ownerKey: "bob",
        sessionId: "session-2",
      });
      expect(switched.authorizationGeneration).toBeGreaterThan(before.authorizationGeneration);
      expect(revocations).toEqual([
        {
          reason: "principal_changed",
          clearCaches: true,
          generation: switched.authorizationGeneration,
        },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("aborts in-flight response body streaming on cancellation or revocation after headers arrive", async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    const digest = sha256Of(payload);
    const principal = captureAssetAuthorization();
    let capturedSignal: AbortSignal | undefined;
    let streamCancelled = false;

    const streamingFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(payload.byteLength),
          "X-Original-Owner-Kind": "dataset_asset",
          "X-Original-Content-Id": CONTENT_ID,
          "X-Content-SHA256": digest,
        },
      });
    });

    const parentController = new AbortController();
    const pendingRead = executeAssetRead({
      kind: "full-original",
      url: `/api/v1/files/tasks/${TASK_ID}/original?content_id=${CONTENT_ID}&sha256=${digest}`,
      principal,
      signal: parentController.signal,
      expected: {
        contentId: CONTENT_ID,
        sha256: digest,
        sizeBytes: payload.byteLength,
        ownerKind: "dataset_asset",
        verificationState: "verified",
      },
      fetchImpl: streamingFetch,
    });

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    parentController.abort();
    await expect(pendingRead).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignal?.aborted).toBe(true);
    expect(streamCancelled).toBe(true);

    let blobSignal: AbortSignal | undefined;
    let blobCancelled = false;
    const pendingBlob = fetchAssetBlobWithTransport("/api/v1/files/slow-tile.png", {
      principal,
      fetchImpl: async (_url, init) => {
        blobSignal = init?.signal ?? undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([9]));
          },
          cancel() {
            blobCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      },
    });

    await vi.waitFor(() => {
      expect(blobSignal).toBeDefined();
    });
    revokeAssetTransportAuthorization({ reason: "mid-body-revoke", clearCaches: false });
    await expect(pendingBlob).rejects.toMatchObject({ name: "AbortError" });
    expect(blobSignal?.aborted).toBe(true);
    expect(blobCancelled).toBe(true);
  });

  it("syncs restored auth principal in ImageTileScheduler before originals read so pyramid tiles load without revoking cache", async () => {
    useAuthStore.getState().setAuth("alice-token", { id: "alice" } as MeResponse);
    localStorage.setItem("token", "alice-token");
    rehydrateAssetTransportAuthorization();

    const revocations: string[] = [];
    const unsubscribe = registerAssetCacheInvalidator((event) => {
      revocations.push(event.reason);
    });
    const payload = new Uint8Array([1, 2, 3, 4]);
    const digest = sha256Of(payload);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/original-image")) {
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
      }
      return new Response(payload, {
        status: 200,
        headers: { "Content-Type": "image/webp" },
      });
    });

    const manifest: ImagePyramidManifestV1 = {
      schema: "aap-image-pyramid/v1",
      generation: 1,
      sourceFingerprint: "sha256:cold-reload-pyramid",
      normalizationVersion: "exif-autorotate-srgb-v1",
      width: 512,
      height: 512,
      tileSize: 512,
      overlap: 0,
      format: "webp",
      levels: [{ level: 0, scaleFactor: 1, width: 512, height: 512, columns: 1, rows: 1 }],
      overview: { width: 512, height: 512, contentDigest: "sha256:overview" },
    };

    const scheduler = new ImageTileScheduler({
      taskId: TASK_ID,
      sourceIdentity: "source/cold-reload-pyramid",
      generation: 1,
      manifest,
      budget: { retainedBytes: 4 * 1024 * 1024, concurrency: 1, overscanTiles: 0 },
      usePersistentTileCache: false,
      sign: async (coords) =>
        new Map(
          coords.map((c) => [
            `${c.level}/${c.x}/${c.y}`,
            `/api/v1/tasks/${TASK_ID}/tiles/${c.level}/${c.x}/${c.y}.webp`,
          ]),
        ),
      decodeBlob: async (_blob, geometry) => ({
        image: {} as HTMLCanvasElement,
        width: geometry.decodedWidth,
        height: geometry.decodedHeight,
        kind: "bitmap",
        hasObjectUrl: false,
        release: () => undefined,
      }),
    });

    try {
      const original = await readTaskOriginalImage({ kind: "task", taskId: TASK_ID });
      expect(original.blob.size).toBe(payload.byteLength);

      scheduler.update({ x: 0, y: 0, width: 512, height: 512 }, 1, 1);
      await vi.waitFor(() => expect(scheduler.getSnapshot().ready).toBe(1));
      expect(revocations).toHaveLength(0);
      expect(fetchSpy).toHaveBeenCalled();
    } finally {
      scheduler.dispose();
      unsubscribe();
    }
  });
});
