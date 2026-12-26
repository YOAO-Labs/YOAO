import crypto from "node:crypto";
import fs from "node:fs";
import type {
  DesktopAssetCapabilityInfo,
  DesktopAssetRevocationPayload,
  DesktopAssetTelemetrySnapshot,
} from "../shared/ipc.js";
import { isAuthorizedSender, validateRootHandle } from "./security.js";

export const YOAO_ASSET_SCHEME = "yoao-asset";
export const YOAO_ASSET_HOST = "local";

export const YOAO_ASSET_PRIVILEGE = {
  scheme: YOAO_ASSET_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
    corsEnabled: true,
    bypassCSP: false,
    allowServiceWorkers: false,
  },
} as const;

export type DesktopAssetResourceKind =
  | "original"
  | "point_cloud_lod_manifest"
  | "point_cloud_lod_node"
  | "image_pyramid_tile"
  | "tiff_range";

export type DesktopAssetOwnerKind = "dataset_asset" | "task_original";

export interface PublishedLodNodeSpan {
  readonly id: string;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly sha256: string;
}

export type ImagePyramidTileCoord =
  | { readonly kind: "overview" }
  | { readonly kind: "tile"; readonly level: number; readonly x: number; readonly y: number };

export interface DesktopAssetByteRange {
  readonly start: number;
  readonly end: number;
}

export type DesktopAssetStreamOpener = (
  range?: DesktopAssetByteRange,
  signal?: AbortSignal,
) => AsyncIterable<Uint8Array>;

export interface DesktopAssetGrantRecord {
  readonly permitId: string;
  readonly resourceKind: DesktopAssetResourceKind;
  readonly accountId: string;
  readonly sessionId: string;
  readonly rootHandle: string;
  readonly grantRevision: number;
  readonly expiresAtMs: number;
  readonly contentId: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly ownerKind?: DesktopAssetOwnerKind;
  readonly taskId?: string;
  readonly assetId?: string;
  readonly sourceContentId?: string;
  readonly sourceSha256?: string;
  readonly generation?: number;
  readonly tileCoord?: ImagePyramidTileCoord;
  readonly versionToken?: string;
  readonly lodManifest?: Record<string, unknown>;
  readonly publishedNodes?: readonly PublishedLodNodeSpan[];
  readonly openReadStream?: DesktopAssetStreamOpener;
}

export interface DesktopAssetRequestContext {
  readonly senderOrigin?: string | null;
  readonly windowId?: number;
}

export interface DesktopAssetProtocolOptions {
  readonly allowedOrigin: string;
  readonly host?: string;
  readonly sessionId?: string;
  readonly capabilityToken?: string;
  readonly chunkSizeBytes?: number;
  readonly maxOriginalBytes?: number;
  readonly maxTiffRangeBytes?: number;
  readonly now?: () => number;
  readonly onRevoked?: (event: DesktopAssetRevocationPayload) => void;
}

interface ActiveStreamRecord {
  readonly permit: DesktopAssetGrantRecord;
  readonly abort: () => void;
}

const FORBIDDEN_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-csrf-token",
  "x-xsrf-token",
  "x-yoao-bootstrap-token",
]);

const SHA256_RE = /^[0-9a-f]{64}$/;
const PERMIT_ID_RE = /^[a-zA-Z0-9._-]{8,128}$/;
const RANGE_HEADER_RE = /^bytes=(\d+)-(\d+)$/;
const WINDOWS_DRIVE_RE = /^[a-z]:/i;
const DEFAULT_CHUNK_SIZE = 64 * 1024;
const DEFAULT_MAX_ORIGINAL_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_TIFF_RANGE_BYTES = 32 * 1024 * 1024;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function decodeSegmentStrict(rawSegment: string): string | null {
  let decoded = rawSegment;
  for (let pass = 0; pass < 3; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (
      next === "." ||
      next === ".." ||
      next.includes("/") ||
      next.includes("\\") ||
      next.includes("\0") ||
      next.includes(":") ||
      hasControlChar(next) ||
      WINDOWS_DRIVE_RE.test(next)
    ) {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function parseSafeAssetUrl(
  rawUrl: string,
  expectedHost: string,
): { url: URL; segments: string[] } | null {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    hasControlChar(rawUrl) ||
    rawUrl.includes("\\") ||
    /%5c/i.test(rawUrl) ||
    /%00/i.test(rawUrl) ||
    !rawUrl.toLowerCase().startsWith(`${YOAO_ASSET_SCHEME}://`)
  ) {
    return null;
  }
  const afterScheme = rawUrl.slice(`${YOAO_ASSET_SCHEME}://`.length);
  if (afterScheme.includes("#")) return null;
  const queryIdx = afterScheme.indexOf("?");
  const authorityAndPath = queryIdx >= 0 ? afterScheme.slice(0, queryIdx) : afterScheme;
  const slashIdx = authorityAndPath.indexOf("/");
  if (slashIdx <= 0) return null;
  const rawAuthority = authorityAndPath.slice(0, slashIdx);
  const rawPath = authorityAndPath.slice(slashIdx);
  if (
    rawAuthority.includes("@") ||
    rawAuthority.includes(":") ||
    rawAuthority.toLowerCase() !== expectedHost
  ) {
    return null;
  }
  if (rawPath.includes("//")) return null;
  const rawSegments = rawPath.slice(1).split("/");
  if (rawSegments.length === 0 || rawSegments.some((s) => s.length === 0)) {
    return null;
  }
  const decodedSegments: string[] = [];
  for (const seg of rawSegments) {
    const decoded = decodeSegmentStrict(seg);
    if (decoded === null) return null;
    decodedSegments.push(decoded);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== `${YOAO_ASSET_SCHEME}:` ||
    parsed.hostname.toLowerCase() !== expectedHost ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  for (const [, val] of parsed.searchParams) {
    if (hasControlChar(val)) return null;
  }
  return { url: parsed, segments: decodedSegments };
}

function parseSingleByteRange(header: string | null): DesktopAssetByteRange | null {
  if (!header) return null;
  const match = RANGE_HEADER_RE.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  return { start, end };
}

export function createFileBackedStreamOpener(
  filePath: string,
  chunkSizeBytes = DEFAULT_CHUNK_SIZE,
): DesktopAssetStreamOpener {
  return async function* (range?: DesktopAssetByteRange, signal?: AbortSignal) {
    const handle = await fs.promises.open(filePath, "r");
    try {
      const stat = await handle.stat();
      const start = range ? range.start : 0;
      const end = range ? range.end : Math.max(0, stat.size - 1);
      if (stat.size === 0 && !range) {
        return;
      }
      let offset = start;
      const remainingEnd = end;
      while (offset <= remainingEnd) {
        if (signal?.aborted) {
          throw new Error("Stream aborted");
        }
        const toRead = Math.min(chunkSizeBytes, remainingEnd - offset + 1);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        yield new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
      }
    } finally {
      await handle.close();
    }
  };
}

export function createMemoryStreamOpener(
  bytes: Uint8Array,
  chunkSizeBytes = DEFAULT_CHUNK_SIZE,
  delayPerChunkMs = 0,
): DesktopAssetStreamOpener {
  return async function* (range?: DesktopAssetByteRange, signal?: AbortSignal) {
    const slice = range ? bytes.subarray(range.start, range.end + 1) : bytes;
    for (let offset = 0; offset < slice.byteLength; offset += chunkSizeBytes) {
      if (signal?.aborted) {
        throw new Error("Stream aborted");
      }
      if (delayPerChunkMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayPerChunkMs);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new Error("Stream aborted"));
            },
            { once: true },
          );
        });
      }
      const end = Math.min(slice.byteLength, offset + chunkSizeBytes);
      yield slice.slice(offset, end);
    }
  };
}

export class DesktopAssetProtocolController {
  private readonly allowedOrigin: string;
  private readonly host: string;
  private readonly sessionId: string;
  private readonly capabilityToken: string;
  private readonly chunkSizeBytes: number;
  private readonly maxOriginalBytes: number;
  private readonly maxTiffRangeBytes: number;
  private readonly now: () => number;
  private readonly onRevoked?: (event: DesktopAssetRevocationPayload) => void;

  private authorizationGeneration = 1;
  private rootHandleRevision = 1;
  private readonly activeRootRevisions = new Map<string, number>();
  private readonly permits = new Map<string, DesktopAssetGrantRecord>();
  private readonly revokedPermits = new Set<string>();
  private readonly revokedSessions = new Set<string>();
  private readonly activeStreams = new Set<ActiveStreamRecord>();

  private directBytesDelivered = 0;
  private requestsServed = 0;
  private requestsRejected = 0;
  private streamsAbortedOnRevocation = 0;

  constructor(options: DesktopAssetProtocolOptions) {
    this.allowedOrigin = options.allowedOrigin;
    this.host = (options.host ?? YOAO_ASSET_HOST).toLowerCase();
    this.sessionId = options.sessionId ?? `desktop-${crypto.randomBytes(12).toString("hex")}`;
    this.capabilityToken = options.capabilityToken ?? crypto.randomBytes(24).toString("hex");
    this.chunkSizeBytes = options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE;
    this.maxOriginalBytes = options.maxOriginalBytes ?? DEFAULT_MAX_ORIGINAL_BYTES;
    this.maxTiffRangeBytes = options.maxTiffRangeBytes ?? DEFAULT_MAX_TIFF_RANGE_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.onRevoked = options.onRevoked;
  }

  getCapability(): DesktopAssetCapabilityInfo {
    return {
      protocol: `${YOAO_ASSET_SCHEME}:`,
      host: this.host,
      allowedOrigin: this.allowedOrigin,
      rootHandleRevision: this.rootHandleRevision,
      capabilityToken: this.capabilityToken,
      sessionId: this.sessionId,
      authorizationGeneration: this.authorizationGeneration,
    };
  }

  getTelemetry(): DesktopAssetTelemetrySnapshot {
    return {
      directBytesDelivered: this.directBytesDelivered,
      apiMediaProxyBytes: 0,
      requestsServed: this.requestsServed,
      requestsRejected: this.requestsRejected,
      streamsAbortedOnRevocation: this.streamsAbortedOnRevocation,
    };
  }

  setRootGrant(rootHandle: string, grantRevision: number): void {
    const validHandle = validateRootHandle(rootHandle);
    if (!Number.isSafeInteger(grantRevision) || grantRevision < 1) {
      throw new Error("Invalid grantRevision");
    }
    const previous = this.activeRootRevisions.get(validHandle);
    this.activeRootRevisions.set(validHandle, grantRevision);
    if (previous !== undefined && previous !== grantRevision) {
      this.abortMatchingStreams(
        (p) => p.rootHandle === validHandle && p.grantRevision !== grantRevision,
      );
      this.emitRevocation("root_revision_changed", validHandle);
    }
  }

  registerPermit(record: DesktopAssetGrantRecord): void {
    if (!PERMIT_ID_RE.test(record.permitId)) {
      throw new Error("Invalid permitId");
    }
    validateRootHandle(record.rootHandle);
    if (!SHA256_RE.test(record.sha256)) {
      throw new Error("Invalid permit sha256");
    }
    if (!Number.isSafeInteger(record.grantRevision) || record.grantRevision < 1) {
      throw new Error("Invalid permit grantRevision");
    }
    if (!Number.isSafeInteger(record.sizeBytes) || record.sizeBytes < 0) {
      throw new Error("Invalid permit sizeBytes");
    }
    this.permits.set(record.permitId, record);
  }

  revokePermit(permitId: string, reason = "permit_revoked"): DesktopAssetRevocationPayload {
    this.revokedPermits.add(permitId);
    const permit = this.permits.get(permitId);
    this.abortMatchingStreams((p) => p.permitId === permitId);
    return this.emitRevocation(reason, permit?.rootHandle ?? null);
  }

  revokeRootHandle(
    rootHandle: string,
    reason = "root_handle_revoked",
  ): DesktopAssetRevocationPayload {
    const validHandle = validateRootHandle(rootHandle);
    this.activeRootRevisions.delete(validHandle);
    this.abortMatchingStreams((p) => p.rootHandle === validHandle);
    return this.emitRevocation(reason, validHandle);
  }

  revokeSession(
    sessionId: string = this.sessionId,
    reason = "session_revoked",
  ): DesktopAssetRevocationPayload {
    this.revokedSessions.add(sessionId);
    this.abortMatchingStreams((p) => p.sessionId === sessionId);
    return this.emitRevocation(reason, null);
  }

  private emitRevocation(reason: string, rootHandle: string | null): DesktopAssetRevocationPayload {
    this.authorizationGeneration += 1;
    this.rootHandleRevision += 1;
    const payload: DesktopAssetRevocationPayload = {
      reason,
      rootHandle,
      nextRootHandleRevision: this.rootHandleRevision,
      authorizationGeneration: this.authorizationGeneration,
      sessionId: this.sessionId,
      clearCaches: true,
    };
    this.onRevoked?.(payload);
    return payload;
  }

  private abortMatchingStreams(predicate: (permit: DesktopAssetGrantRecord) => boolean): void {
    for (const active of [...this.activeStreams]) {
      if (predicate(active.permit)) {
        this.activeStreams.delete(active);
        this.streamsAbortedOnRevocation += 1;
        active.abort();
      }
    }
  }

  private isPermitAuthorized(permit: DesktopAssetGrantRecord): boolean {
    if (this.revokedPermits.has(permit.permitId)) return false;
    if (permit.sessionId !== this.sessionId) return false;
    if (this.revokedSessions.has(permit.sessionId)) return false;
    if (this.now() >= permit.expiresAtMs) return false;
    const activeRev = this.activeRootRevisions.get(permit.rootHandle);
    if (activeRev === undefined || activeRev !== permit.grantRevision) return false;
    return true;
  }

  private baseCorsHeaders(): Record<string, string> {
    return {
      "Access-Control-Allow-Origin": this.allowedOrigin,
      "Access-Control-Expose-Headers":
        "Content-Length, Content-Range, ETag, X-Original-Owner-Kind, X-Original-Content-Id, X-Content-SHA256, X-Original-Size-Bytes, X-Original-Version-Token, X-Yoao-Asset-Transport",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Yoao-Asset-Transport": "desktop-yoao-asset",
      Vary: "Origin",
    };
  }

  private reject(status: number, code: string, extraHeaders?: Record<string, string>): Response {
    this.requestsRejected += 1;
    return new Response(JSON.stringify({ error: code }), {
      status,
      headers: {
        ...this.baseCorsHeaders(),
        "Content-Type": "application/json",
        ...(extraHeaders ?? {}),
      },
    });
  }

  private resolveSenderUrl(request: Request, context?: DesktopAssetRequestContext): string | null {
    if (context && "senderOrigin" in context) {
      return context.senderOrigin ?? null;
    }
    const origin = request.headers.get("origin");
    if (origin && origin !== "null") return origin;
    const referer = request.headers.get("referer");
    if (referer) return referer;
    if (
      typeof request.referrer === "string" &&
      request.referrer.length > 0 &&
      request.referrer !== "about:client"
    ) {
      return request.referrer;
    }
    return null;
  }

  async handleRequest(request: Request, context?: DesktopAssetRequestContext): Promise<Response> {
    const senderUrl = this.resolveSenderUrl(request, context);
    if (!isAuthorizedSender(senderUrl, this.allowedOrigin)) {
      return this.reject(403, "unauthorized_origin");
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...this.baseCorsHeaders(),
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers":
            "Range, If-None-Match, X-If-Original-Content-Id, X-Yoao-Asset-Cap, X-Request-Trace, Accept",
          "Access-Control-Max-Age": "60",
        },
      });
    }

    if (request.method !== "GET") {
      return this.reject(405, "method_not_allowed");
    }

    let hasForbiddenHeader = false;
    request.headers.forEach((_value, headerName) => {
      if (FORBIDDEN_REQUEST_HEADERS.has(headerName.toLowerCase())) {
        hasForbiddenHeader = true;
      }
    });
    if (hasForbiddenHeader) {
      return this.reject(403, "forbidden_credential_header");
    }

    const capHeader = request.headers.get("x-yoao-asset-cap");
    if (capHeader !== null && capHeader !== this.capabilityToken) {
      return this.reject(403, "invalid_capability_token");
    }

    const parsed = parseSafeAssetUrl(request.url, this.host);
    if (!parsed) {
      return this.reject(400, "invalid_asset_url");
    }

    const permitId = parsed.url.searchParams.get("permit") ?? "";
    if (!PERMIT_ID_RE.test(permitId)) {
      return this.reject(403, "missing_or_invalid_permit");
    }

    const permit = this.permits.get(permitId);
    if (!permit || !this.isPermitAuthorized(permit)) {
      return this.reject(403, "permit_unauthorized_or_revoked");
    }

    switch (permit.resourceKind) {
      case "original":
        return this.handleOriginal(request, parsed.url, parsed.segments, permit);
      case "point_cloud_lod_manifest":
        return this.handleLodManifest(parsed.url, parsed.segments, permit);
      case "point_cloud_lod_node":
        return this.handleLodNode(request, parsed.url, parsed.segments, permit);
      case "image_pyramid_tile":
        return this.handleImagePyramidTile(parsed.segments, permit);
      case "tiff_range":
        return this.handleTiffRange(request, parsed.segments, permit);
      default:
        return this.reject(403, "unsupported_resource_kind");
    }
  }

  private handleOriginal(
    request: Request,
    url: URL,
    segments: string[],
    permit: DesktopAssetGrantRecord,
  ): Response {
    if (
      segments.length !== 2 ||
      (segments[0] !== "originals" && segments[0] !== "assets") ||
      segments[1] !== permit.contentId
    ) {
      return this.reject(403, "original_route_mismatch");
    }
    const queryContentId = url.searchParams.get("content_id");
    const querySha256 = url.searchParams.get("sha256");
    if (queryContentId !== null && queryContentId !== permit.contentId) {
      return this.reject(409, "content_id_mismatch");
    }
    if (querySha256 !== null && querySha256 !== permit.sha256) {
      return this.reject(409, "content_sha256_mismatch");
    }
    if (permit.sizeBytes > this.maxOriginalBytes) {
      return this.reject(413, "size_limit_exceeded");
    }

    const ownerKind = permit.ownerKind ?? "dataset_asset";
    const expectedEtag = `"sha256:${permit.sha256}"`;
    const identityHeaders: Record<string, string> = {
      ...this.baseCorsHeaders(),
      ETag: expectedEtag,
      "X-Original-Owner-Kind": ownerKind,
      "X-Original-Content-Id": permit.contentId,
      "X-Content-SHA256": permit.sha256,
      "X-Original-Size-Bytes": String(permit.sizeBytes),
    };

    const ifNoneMatch = request.headers.get("if-none-match");
    const ifContentId = request.headers.get("x-if-original-content-id");
    if (
      ifNoneMatch === expectedEtag &&
      (ifContentId === null || ifContentId === permit.contentId)
    ) {
      if (!this.isPermitAuthorized(permit)) {
        return this.reject(403, "permit_revoked");
      }
      this.requestsServed += 1;
      return new Response(null, { status: 304, headers: identityHeaders });
    }

    if (!permit.openReadStream) {
      return this.reject(500, "missing_read_stream");
    }

    return this.createBoundedStreamResponse({
      permit,
      status: 200,
      expectedBytes: permit.sizeBytes,
      expectedSha256: permit.sha256,
      headers: {
        ...identityHeaders,
        "Content-Type": permit.mimeType || "application/octet-stream",
        "Content-Length": String(permit.sizeBytes),
      },
    });
  }

  private handleLodManifest(
    url: URL,
    segments: string[],
    permit: DesktopAssetGrantRecord,
  ): Response {
    if (
      segments.length !== 4 ||
      segments[0] !== "tasks" ||
      segments[1] !== permit.taskId ||
      segments[2] !== "point-cloud" ||
      segments[3] !== "lod"
    ) {
      return this.reject(403, "lod_manifest_route_mismatch");
    }
    if (
      url.searchParams.get("source_content_id") !== permit.sourceContentId ||
      url.searchParams.get("source_sha256") !== permit.sourceSha256
    ) {
      return this.reject(409, "lod_source_identity_mismatch");
    }
    if (!permit.lodManifest) {
      return this.reject(404, "lod_manifest_missing");
    }
    if (!this.isPermitAuthorized(permit)) {
      return this.reject(403, "permit_revoked");
    }
    const body = Buffer.from(JSON.stringify(permit.lodManifest), "utf8");
    this.directBytesDelivered += body.byteLength;
    this.requestsServed += 1;
    return new Response(body, {
      status: 200,
      headers: {
        ...this.baseCorsHeaders(),
        "Content-Type": "application/json",
        "Content-Length": String(body.byteLength),
      },
    });
  }

  private handleLodNode(
    request: Request,
    url: URL,
    segments: string[],
    permit: DesktopAssetGrantRecord,
  ): Response {
    if (
      segments.length !== 6 ||
      segments[0] !== "tasks" ||
      segments[1] !== permit.taskId ||
      segments[2] !== "point-cloud" ||
      segments[3] !== "lod" ||
      segments[4] !== "chunks" ||
      segments[5] !== permit.sha256
    ) {
      return this.reject(403, "lod_node_route_mismatch");
    }
    if (
      url.searchParams.get("source_content_id") !== permit.sourceContentId ||
      url.searchParams.get("source_sha256") !== permit.sourceSha256
    ) {
      return this.reject(409, "lod_source_identity_mismatch");
    }
    const parsedRange = parseSingleByteRange(request.headers.get("range"));
    if (!parsedRange || parsedRange.end >= permit.sizeBytes) {
      return this.reject(416, "lod_range_invalid", {
        "Content-Range": `bytes */${permit.sizeBytes}`,
      });
    }
    const matchedNode = permit.publishedNodes?.find(
      (node) =>
        node.byteOffset === parsedRange.start &&
        node.byteOffset + node.byteLength - 1 === parsedRange.end &&
        node.byteLength > 0 &&
        node.byteOffset + node.byteLength <= permit.sizeBytes,
    );
    if (!matchedNode) {
      return this.reject(416, "lod_range_not_exact_node", {
        "Content-Range": `bytes */${permit.sizeBytes}`,
      });
    }
    if (!permit.openReadStream) {
      return this.reject(500, "missing_read_stream");
    }

    return this.createBoundedStreamResponse({
      permit,
      status: 206,
      range: parsedRange,
      expectedBytes: matchedNode.byteLength,
      expectedSha256: matchedNode.sha256,
      headers: {
        ...this.baseCorsHeaders(),
        "Content-Type": "application/octet-stream",
        "Content-Length": String(matchedNode.byteLength),
        "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${permit.sizeBytes}`,
        "X-Content-SHA256": matchedNode.sha256,
      },
    });
  }

  private handleImagePyramidTile(segments: string[], permit: DesktopAssetGrantRecord): Response {
    if (!permit.tileCoord || permit.generation === undefined || !permit.taskId) {
      return this.reject(403, "pyramid_permit_incomplete");
    }
    const validOverview =
      permit.tileCoord.kind === "overview" &&
      segments.length === 6 &&
      segments[0] === "tasks" &&
      segments[1] === permit.taskId &&
      segments[2] === "image-pyramid" &&
      segments[3] === "generations" &&
      segments[4] === String(permit.generation) &&
      segments[5] === "overview";

    const validTile =
      permit.tileCoord.kind === "tile" &&
      segments.length === 9 &&
      segments[0] === "tasks" &&
      segments[1] === permit.taskId &&
      segments[2] === "image-pyramid" &&
      segments[3] === "generations" &&
      segments[4] === String(permit.generation) &&
      segments[5] === "tiles" &&
      segments[6] === String(permit.tileCoord.level) &&
      segments[7] === String(permit.tileCoord.x) &&
      segments[8] === String(permit.tileCoord.y);

    if (!validOverview && !validTile) {
      return this.reject(403, "pyramid_tile_route_mismatch");
    }
    if (!permit.openReadStream) {
      return this.reject(500, "missing_read_stream");
    }

    return this.createBoundedStreamResponse({
      permit,
      status: 200,
      expectedBytes: permit.sizeBytes,
      expectedSha256: permit.sha256,
      headers: {
        ...this.baseCorsHeaders(),
        "Content-Type": permit.mimeType || "image/webp",
        "Content-Length": String(permit.sizeBytes),
        "X-Content-SHA256": permit.sha256,
      },
    });
  }

  private handleTiffRange(
    request: Request,
    segments: string[],
    permit: DesktopAssetGrantRecord,
  ): Response {
    if (segments.length !== 2 || segments[0] !== "tiff" || segments[1] !== permit.contentId) {
      return this.reject(403, "tiff_route_mismatch");
    }
    if (!permit.versionToken || permit.versionToken.trim().length === 0) {
      return this.reject(409, "tiff_version_token_required");
    }
    const parsedRange = parseSingleByteRange(request.headers.get("range"));
    if (!parsedRange || parsedRange.end >= permit.sizeBytes) {
      return this.reject(416, "tiff_range_invalid", {
        "Content-Range": `bytes */${permit.sizeBytes}`,
      });
    }
    const rangeLength = parsedRange.end - parsedRange.start + 1;
    if (rangeLength > this.maxTiffRangeBytes) {
      return this.reject(413, "tiff_range_limit_exceeded");
    }
    if (!permit.openReadStream) {
      return this.reject(500, "missing_read_stream");
    }

    return this.createBoundedStreamResponse({
      permit,
      status: 206,
      range: parsedRange,
      expectedBytes: rangeLength,
      expectedSha256: null,
      headers: {
        ...this.baseCorsHeaders(),
        "Content-Type": "application/octet-stream",
        "Content-Length": String(rangeLength),
        "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${permit.sizeBytes}`,
        "X-Original-Content-Id": permit.contentId,
        "X-Original-Version-Token": permit.versionToken,
      },
    });
  }

  private createBoundedStreamResponse(params: {
    readonly permit: DesktopAssetGrantRecord;
    readonly status: 200 | 206;
    readonly range?: DesktopAssetByteRange;
    readonly expectedBytes: number;
    readonly expectedSha256: string | null;
    readonly headers: Record<string, string>;
  }): Response {
    const { permit, status, range, expectedBytes, expectedSha256, headers } = params;
    if (!this.isPermitAuthorized(permit)) {
      return this.reject(403, "permit_revoked");
    }

    const abortController = new AbortController();
    const opener = permit.openReadStream!;
    let iterator: AsyncIterator<Uint8Array> | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let deliveredBytes = 0;
    let settled = false;
    const hasher = expectedSha256 ? crypto.createHash("sha256") : null;

    const cleanup = () => {
      this.activeStreams.delete(activeRecord);
    };

    const activeRecord: ActiveStreamRecord = {
      permit,
      abort: () => {
        if (settled) return;
        settled = true;
        abortController.abort();
        if (streamController) {
          try {
            streamController.error(new Error("Asset authorization revoked during streaming"));
          } catch {
            return;
          }
        }
        if (iterator?.return) {
          void iterator.return().catch(() => undefined);
        }
      },
    };
    this.activeStreams.add(activeRecord);

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          streamController = controller;
          if (!this.isPermitAuthorized(permit)) {
            settled = true;
            cleanup();
            controller.error(new Error("Asset authorization revoked before stream start"));
            return;
          }
          iterator = opener(range, abortController.signal)[Symbol.asyncIterator]();
        },
        pull: async (controller) => {
          if (settled || !iterator) return;
          if (abortController.signal.aborted || !this.isPermitAuthorized(permit)) {
            settled = true;
            cleanup();
            if (iterator.return) {
              void iterator.return().catch(() => undefined);
            }
            controller.error(new Error("Asset authorization revoked during streaming"));
            return;
          }
          try {
            const next = await iterator.next();
            if (settled) return;
            if (abortController.signal.aborted || !this.isPermitAuthorized(permit)) {
              settled = true;
              cleanup();
              if (iterator.return) {
                void iterator.return().catch(() => undefined);
              }
              controller.error(new Error("Asset authorization revoked before chunk delivery"));
              return;
            }
            if (next.done) {
              if (deliveredBytes !== expectedBytes) {
                settled = true;
                cleanup();
                controller.error(new Error("Asset stream length mismatch"));
                return;
              }
              if (hasher && expectedSha256) {
                const actualDigest = hasher.digest("hex");
                if (actualDigest !== expectedSha256) {
                  settled = true;
                  cleanup();
                  controller.error(new Error("Asset stream digest mismatch"));
                  return;
                }
              }
              if (!this.isPermitAuthorized(permit)) {
                settled = true;
                cleanup();
                controller.error(new Error("Asset authorization revoked before final delivery"));
                return;
              }
              settled = true;
              cleanup();
              this.directBytesDelivered += deliveredBytes;
              this.requestsServed += 1;
              controller.close();
              return;
            }

            const chunk = next.value;
            if (chunk.byteLength === 0) return;
            const remaining = expectedBytes - deliveredBytes;
            if (chunk.byteLength > remaining) {
              settled = true;
              cleanup();
              if (iterator.return) {
                void iterator.return().catch(() => undefined);
              }
              controller.error(new Error("Asset stream exceeded declared byte length"));
              return;
            }
            deliveredBytes += chunk.byteLength;
            hasher?.update(chunk);
            controller.enqueue(chunk);
          } catch (err) {
            if (!settled) {
              settled = true;
              cleanup();
              controller.error(err instanceof Error ? err : new Error(String(err)));
            }
          }
        },
        cancel: () => {
          settled = true;
          abortController.abort();
          cleanup();
          if (iterator?.return) {
            void iterator.return().catch(() => undefined);
          }
        },
      },
      { highWaterMark: Math.max(1, Math.min(4, Math.ceil(expectedBytes / this.chunkSizeBytes))) },
    );

    return new Response(stream, { status, headers });
  }
}
