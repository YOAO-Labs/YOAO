import type {
  AapOctreeNodeBoundsTuple,
  AapPointCloudAttribute,
  AapPointCloudLodManifestV1,
  AapPointCloudLodNodeV1,
} from "@/pages/Workbench/engine-gpu/octreeCullCompute";
import type { LidarAxisConvention } from "@/pages/Workbench/stages/three-d/geometry/axisConvention";

export type AssetTransportKind = "web" | "desktop-yoao-asset";
export type AssetOwnerKind = "dataset_asset" | "task_original";

export type AssetTransportErrorCode =
  | "authorization_revoked"
  | "desktop_capability_unannounced"
  | "desktop_capability_invalid"
  | "desktop_origin_mismatch"
  | "invalid_url"
  | "unsupported_protocol"
  | "path_traversal_rejected"
  | "unexpected_redirect"
  | "unexpected_status"
  | "size_limit_exceeded"
  | "content_length_mismatch"
  | "content_identity_mismatch"
  | "content_digest_mismatch"
  | "conditional_cache_missing"
  | "invalid_lod_manifest"
  | "uncontrolled_chunk_url"
  | "invalid_content_range"
  | "range_length_mismatch"
  | "integrity_policy_invalid";

export class AssetTransportError extends Error {
  readonly code: AssetTransportErrorCode;
  readonly status?: number;
  readonly url?: string;

  constructor(code: AssetTransportErrorCode, message: string, status?: number, url?: string) {
    super(message);
    this.name = "AssetTransportError";
    this.code = code;
    this.status = status;
    this.url = url;
  }
}

export type AssetTransportFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface AssetAuthorizationPrincipal {
  readonly ownerKey: string;
  readonly sessionId: string;
  readonly authorizationGeneration: number;
  readonly rootHandleRevision: number;
}

export interface AssetRevocationEvent {
  readonly reason: string;
  readonly previousGeneration: number;
  readonly authorizationGeneration: number;
  readonly ownerKey: string;
  readonly sessionId: string;
  readonly rootHandleRevision: number;
  readonly clearCaches: boolean;
}

export interface DesktopAssetCapabilityVerificationContext {
  readonly origin: string;
  readonly protocol: "yoao-asset:";
  readonly host: string;
  readonly rootHandleRevision: number;
  readonly capabilityToken: string;
}

export interface DesktopAssetCapabilityDeclaration {
  readonly protocol: "yoao-asset:";
  readonly host: string;
  readonly allowedOrigin: string;
  readonly rootHandleRevision: number;
  readonly capabilityToken: string;
  readonly verifier: (context: DesktopAssetCapabilityVerificationContext) => boolean;
  readonly fetchImpl?: AssetTransportFetch;
}

export interface ResolvedAssetTransport {
  readonly kind: AssetTransportKind;
  readonly url: string;
  readonly protocol: "http:" | "https:" | "yoao-asset:";
  readonly origin: string;
  readonly host: string;
  readonly fetchImpl: AssetTransportFetch;
}

export interface VerifiedOriginalMetadata {
  readonly ownerKind: AssetOwnerKind;
  readonly contentId: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly verificationState: "verified";
}

export interface FullOriginalReadRequest {
  readonly kind: "full-original";
  readonly url: string;
  readonly principal: AssetAuthorizationPrincipal;
  readonly expected: {
    readonly contentId: string;
    readonly sha256: string;
    readonly sizeBytes?: number;
    readonly ownerKind?: AssetOwnerKind;
    readonly allowedOwnerKinds?: readonly AssetOwnerKind[];
    readonly verificationState: "verified";
  };
  readonly maxBytes?: number;
  readonly verifyDigest?: boolean;
  readonly requireIdentityHeaders?: boolean;
  readonly requestCredentials?: RequestCredentials;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: AssetTransportFetch;
  readonly readBody?: (response: Response, sizeBytes: number) => Promise<Blob>;
}

export interface ConditionalReadCacheEntry {
  readonly blob: Blob;
  readonly identity: VerifiedOriginalMetadata;
}

export interface ConditionalReadRequest {
  readonly kind: "conditional-read";
  readonly url: string;
  readonly principal: AssetAuthorizationPrincipal;
  readonly cached: ConditionalReadCacheEntry | null;
  readonly expectedOwnerKinds?: readonly AssetOwnerKind[];
  readonly maxBytes?: number;
  readonly verifyDigest?: boolean;
  readonly requireIdentityHeaders?: boolean;
  readonly requestCredentials?: RequestCredentials;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: AssetTransportFetch;
  readonly readBody?: (response: Response, sizeBytes: number) => Promise<Blob>;
  readonly onVerifiedCacheWrite?: (entry: ConditionalReadCacheEntry) => void | Promise<void>;
}

export interface LodManifestReadRequest {
  readonly kind: "lod-manifest";
  readonly url: string;
  readonly taskId: string;
  readonly principal: AssetAuthorizationPrincipal;
  readonly expectedSourceContentId?: string;
  readonly expectedSourceSha256?: string;
  readonly requestCredentials?: RequestCredentials;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: AssetTransportFetch;
  readonly parseManifest?: (raw: unknown) => AapPointCloudLodManifestV1 | null;
}

export type ByteRangeIntegrity =
  | { readonly kind: "chunk-sha256"; readonly sha256: string }
  | {
      readonly kind: "immutable-verified-version";
      readonly sourceIdentity: string;
      readonly versionToken: string;
    };

export interface ByteRangeReadRequest {
  readonly kind: "byte-range";
  readonly url: string;
  readonly principal: AssetAuthorizationPrincipal;
  readonly start: number;
  readonly end: number;
  readonly expectedTotalBytes?: number;
  readonly maxRangeBytes?: number;
  readonly integrity: ByteRangeIntegrity;
  readonly requestCredentials?: RequestCredentials;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: AssetTransportFetch;
}

export type AssetReadRequest =
  | FullOriginalReadRequest
  | ConditionalReadRequest
  | LodManifestReadRequest
  | ByteRangeReadRequest;

export interface FullOriginalReadResult {
  readonly kind: "full-original";
  readonly transport: AssetTransportKind;
  readonly status: 200;
  readonly blob: Blob;
  readonly identity: VerifiedOriginalMetadata;
  readonly responseHeaders: Headers;
}

export interface ConditionalReadResult {
  readonly kind: "conditional-read";
  readonly transport: AssetTransportKind;
  readonly status: 200 | 304;
  readonly fromCache: boolean;
  readonly blob: Blob;
  readonly identity: VerifiedOriginalMetadata;
  readonly responseHeaders: Headers;
}

export interface LodManifestReadResult {
  readonly kind: "lod-manifest";
  readonly transport: AssetTransportKind;
  readonly status: 200;
  readonly manifest: AapPointCloudLodManifestV1;
  readonly sourceContentId: string;
  readonly sourceSha256: string;
  readonly chunkUrl: string | null;
}

export interface ByteRangeReadResult {
  readonly kind: "byte-range";
  readonly transport: AssetTransportKind;
  readonly status: 206;
  readonly bytes: Uint8Array;
  readonly start: number;
  readonly end: number;
  readonly totalBytes: number;
}

export type AssetReadResult =
  | FullOriginalReadResult
  | ConditionalReadResult
  | LodManifestReadResult
  | ByteRangeReadResult;

export interface ParsedContentRange {
  readonly start: number;
  readonly end: number;
  readonly totalBytes: number;
}

export const ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES = 512 * 1024 ** 2;

const AUTH_GENERATION_STORAGE_KEY = "yoao:asset-transport-auth-gen";
const AUTH_PRINCIPAL_STORAGE_KEY = "yoao:asset-transport-auth-principal";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DESKTOP_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const INTEGER_RE = /^\d+$/;
const WINDOWS_DRIVE_RE = /^[a-z]:/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const FORBIDDEN_DESKTOP_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-csrf-token",
  "x-xsrf-token",
]);

interface InflightReadRecord {
  readonly controller: AbortController;
  readonly principal: AssetAuthorizationPrincipal;
}

function readPersistedGeneration(): number {
  try {
    if (typeof localStorage === "undefined") return 1;
    const raw = localStorage.getItem(AUTH_GENERATION_STORAGE_KEY);
    if (!raw || !INTEGER_RE.test(raw)) return 1;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
  } catch {
    return 1;
  }
}

function persistGeneration(generation: number): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(AUTH_GENERATION_STORAGE_KEY, String(generation));
  } catch {
    return;
  }
}

function computePrincipalFingerprint(
  ownerKey: string,
  sessionId: string,
  revision: number,
): string {
  return computeSha256HexFallback(
    new TextEncoder().encode(`${ownerKey}\0${sessionId}\0${revision}`),
  );
}

function readPersistedPrincipalFingerprint(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(AUTH_PRINCIPAL_STORAGE_KEY);
    return raw && SHA256_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function persistPrincipalFingerprint(fingerprint: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (fingerprint === null) {
      localStorage.removeItem(AUTH_PRINCIPAL_STORAGE_KEY);
    } else {
      localStorage.setItem(AUTH_PRINCIPAL_STORAGE_KEY, fingerprint);
    }
  } catch {
    return;
  }
}

let activeOwnerKey = "";
let activeSessionId = "";
let principalInitialized = false;
let authorizationGeneration = readPersistedGeneration();
let rootHandleRevision = 0;
let activeDesktopCapability: DesktopAssetCapabilityDeclaration | null = null;
const inflightReads = new Set<InflightReadRecord>();
const revocationListeners = new Set<(event: AssetRevocationEvent) => void | Promise<void>>();

function createRevokedError(message = "Asset transport authorization revoked"): DOMException {
  return new DOMException(message, "AbortError");
}

function currentRuntimeOrigin(): string {
  try {
    if (
      typeof globalThis.location !== "undefined" &&
      typeof globalThis.location.origin === "string" &&
      globalThis.location.origin !== "null" &&
      globalThis.location.origin.length > 0
    ) {
      return globalThis.location.origin;
    }
  } catch {
    return "http://localhost";
  }
  return "http://localhost";
}

function currentRuntimeHref(): string {
  try {
    if (
      typeof globalThis.location !== "undefined" &&
      typeof globalThis.location.href === "string" &&
      globalThis.location.href.length > 0
    ) {
      return globalThis.location.href;
    }
  } catch {
    return "http://localhost/";
  }
  return "http://localhost/";
}

function normalizeOrigin(origin: string): string | null {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.origin !== origin) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function bumpGenerationAndInvalidate(reason: string, clearCaches: boolean): number {
  const previousGeneration = authorizationGeneration;
  authorizationGeneration = Math.max(authorizationGeneration, readPersistedGeneration()) + 1;
  persistGeneration(authorizationGeneration);

  const error = createRevokedError();
  for (const record of [...inflightReads]) {
    if (record.principal.authorizationGeneration < authorizationGeneration) {
      inflightReads.delete(record);
      record.controller.abort(error);
    }
  }

  const event: AssetRevocationEvent = {
    reason,
    previousGeneration,
    authorizationGeneration,
    ownerKey: activeOwnerKey,
    sessionId: activeSessionId,
    rootHandleRevision,
    clearCaches,
  };
  for (const listener of [...revocationListeners]) {
    try {
      const result = listener(event);
      if (result && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      continue;
    }
  }
  return authorizationGeneration;
}

export function getAssetAuthorizationSnapshot(): AssetAuthorizationPrincipal {
  return {
    ownerKey: activeOwnerKey,
    sessionId: activeSessionId,
    authorizationGeneration,
    rootHandleRevision,
  };
}

export function captureAssetAuthorization(overrides?: {
  readonly ownerKey?: string;
  readonly sessionId?: string;
}): AssetAuthorizationPrincipal {
  if (overrides) {
    const nextOwnerKey = overrides.ownerKey ?? activeOwnerKey;
    const nextSessionId = overrides.sessionId ?? activeSessionId;
    if (nextOwnerKey !== activeOwnerKey || nextSessionId !== activeSessionId) {
      return syncAssetTransportPrincipal({
        ownerKey: nextOwnerKey,
        sessionId: nextSessionId,
      });
    }
  }
  return getAssetAuthorizationSnapshot();
}

export function syncAssetTransportPrincipal(input: {
  readonly ownerKey: string;
  readonly sessionId: string;
  readonly rootHandleRevision?: number;
}): AssetAuthorizationPrincipal {
  const nextRevision = input.rootHandleRevision ?? rootHandleRevision;
  if (!Number.isSafeInteger(nextRevision) || nextRevision < 0) {
    throw new AssetTransportError(
      "desktop_capability_invalid",
      "Invalid rootHandleRevision for asset transport principal",
    );
  }
  const hasIdentity = input.ownerKey.length > 0 || input.sessionId.length > 0;
  const incomingFingerprint = hasIdentity
    ? computePrincipalFingerprint(input.ownerKey, input.sessionId, nextRevision)
    : null;
  if (!principalInitialized) {
    const persistedFingerprint = readPersistedPrincipalFingerprint();
    activeOwnerKey = input.ownerKey;
    activeSessionId = input.sessionId;
    rootHandleRevision = nextRevision;
    principalInitialized = true;
    const principalChangedAcrossReload =
      persistedFingerprint !== null && persistedFingerprint !== incomingFingerprint;
    persistPrincipalFingerprint(incomingFingerprint);
    if (principalChangedAcrossReload) {
      bumpGenerationAndInvalidate("principal_changed", true);
    }
    return getAssetAuthorizationSnapshot();
  }
  const changed =
    input.ownerKey !== activeOwnerKey ||
    input.sessionId !== activeSessionId ||
    nextRevision !== rootHandleRevision;
  if (changed) {
    activeOwnerKey = input.ownerKey;
    activeSessionId = input.sessionId;
    rootHandleRevision = nextRevision;
    persistPrincipalFingerprint(incomingFingerprint);
    bumpGenerationAndInvalidate("principal_changed", true);
  }
  return getAssetAuthorizationSnapshot();
}

export function revokeAssetTransportAuthorization(options?: {
  readonly reason?: string;
  readonly nextRootHandleRevision?: number;
  readonly clearCaches?: boolean;
}): number {
  if (options?.nextRootHandleRevision !== undefined) {
    if (
      !Number.isSafeInteger(options.nextRootHandleRevision) ||
      options.nextRootHandleRevision < 0
    ) {
      throw new AssetTransportError(
        "desktop_capability_invalid",
        "Invalid nextRootHandleRevision during revocation",
      );
    }
    rootHandleRevision = options.nextRootHandleRevision;
  }
  return bumpGenerationAndInvalidate(
    options?.reason ?? "explicit_revocation",
    options?.clearCaches ?? true,
  );
}

export function rehydrateAssetTransportAuthorization(options?: {
  readonly ownerKey?: string;
  readonly sessionId?: string;
  readonly rootHandleRevision?: number;
}): AssetAuthorizationPrincipal {
  const error = createRevokedError("Asset transport rehydrated");
  for (const record of [...inflightReads]) {
    inflightReads.delete(record);
    record.controller.abort(error);
  }
  authorizationGeneration = readPersistedGeneration();
  activeOwnerKey = options?.ownerKey ?? "";
  activeSessionId = options?.sessionId ?? "";
  rootHandleRevision = options?.rootHandleRevision ?? 0;
  principalInitialized = activeOwnerKey.length > 0 || activeSessionId.length > 0;
  if (principalInitialized) {
    persistPrincipalFingerprint(
      computePrincipalFingerprint(activeOwnerKey, activeSessionId, rootHandleRevision),
    );
  }
  activeDesktopCapability = null;
  return getAssetAuthorizationSnapshot();
}

export function isAssetAuthorizationCurrent(
  principal: AssetAuthorizationPrincipal | null | undefined,
): boolean {
  if (!principal) return false;
  return (
    principal.ownerKey === activeOwnerKey &&
    principal.sessionId === activeSessionId &&
    principal.authorizationGeneration === authorizationGeneration &&
    principal.rootHandleRevision === rootHandleRevision
  );
}

export function assertAssetAuthorizationCurrent(
  principal: AssetAuthorizationPrincipal | null | undefined,
  signal?: AbortSignal,
): void {
  signal?.throwIfAborted();
  if (!isAssetAuthorizationCurrent(principal)) {
    throw createRevokedError();
  }
}

export function registerAssetCacheInvalidator(
  listener: (event: AssetRevocationEvent) => void | Promise<void>,
): () => void {
  revocationListeners.add(listener);
  return () => {
    revocationListeners.delete(listener);
  };
}

export function buildAuthorizedCacheKey(
  principal: AssetAuthorizationPrincipal,
  namespace: string,
  contentKey: string,
): string {
  return JSON.stringify([
    principal.ownerKey,
    principal.sessionId,
    principal.authorizationGeneration,
    principal.rootHandleRevision,
    namespace,
    contentKey,
  ]);
}

function verifyDesktopCapabilityForOrigin(
  declaration: DesktopAssetCapabilityDeclaration,
  origin: string,
): void {
  if (declaration.protocol !== "yoao-asset:") {
    throw new AssetTransportError(
      "desktop_capability_invalid",
      "Desktop capability must declare yoao-asset: protocol",
    );
  }
  const normalizedHost = declaration.host.toLowerCase();
  if (!DESKTOP_HOST_RE.test(normalizedHost)) {
    throw new AssetTransportError(
      "desktop_capability_invalid",
      "Desktop capability host is invalid",
    );
  }
  const normalizedAllowedOrigin = normalizeOrigin(declaration.allowedOrigin);
  if (!normalizedAllowedOrigin) {
    throw new AssetTransportError(
      "desktop_capability_invalid",
      "Desktop capability allowedOrigin is invalid",
    );
  }
  const normalizedCurrentOrigin = normalizeOrigin(origin);
  if (!normalizedCurrentOrigin || normalizedCurrentOrigin !== normalizedAllowedOrigin) {
    throw new AssetTransportError(
      "desktop_origin_mismatch",
      "Desktop capability origin does not match current runtime origin",
    );
  }
  if (!Number.isSafeInteger(declaration.rootHandleRevision) || declaration.rootHandleRevision < 1) {
    throw new AssetTransportError(
      "desktop_capability_invalid",
      "Desktop capability rootHandleRevision must be a positive safe integer",
    );
  }
  if (
    typeof declaration.capabilityToken !== "string" ||
    declaration.capabilityToken.trim().length === 0 ||
    hasControlChar(declaration.capabilityToken) ||
    /\s/.test(declaration.capabilityToken)
  ) {
    throw new AssetTransportError(
      "desktop_capability_invalid",
      "Desktop capability token is invalid",
    );
  }
  if (typeof declaration.verifier !== "function") {
    throw new AssetTransportError(
      "desktop_capability_invalid",
      "Desktop capability verifier must be a function",
    );
  }
  let verified = false;
  try {
    verified = declaration.verifier({
      origin: normalizedCurrentOrigin,
      protocol: "yoao-asset:",
      host: normalizedHost,
      rootHandleRevision: declaration.rootHandleRevision,
      capabilityToken: declaration.capabilityToken,
    });
  } catch {
    verified = false;
  }
  if (!verified) {
    throw new AssetTransportError(
      "desktop_origin_mismatch",
      "Desktop capability failed origin verification",
    );
  }
}

export function registerDesktopAssetCapability(
  declaration: DesktopAssetCapabilityDeclaration,
  runtimeOrigin: string = currentRuntimeOrigin(),
): () => void {
  verifyDesktopCapabilityForOrigin(declaration, runtimeOrigin);
  const normalized: DesktopAssetCapabilityDeclaration = {
    ...declaration,
    host: declaration.host.toLowerCase(),
  };
  const previousRevision = rootHandleRevision;
  const previousCapability = activeDesktopCapability;
  activeDesktopCapability = normalized;
  rootHandleRevision = normalized.rootHandleRevision;
  if (previousCapability !== null || previousRevision !== normalized.rootHandleRevision) {
    bumpGenerationAndInvalidate("desktop_capability_updated", true);
  }
  return () => {
    if (activeDesktopCapability === normalized) {
      activeDesktopCapability = null;
      bumpGenerationAndInvalidate("desktop_capability_revoked", true);
    }
  };
}

export const revokeAssetAuthorization = revokeAssetTransportAuthorization;

export function getActiveDesktopAssetCapabilityMetadata(): {
  readonly protocol: "yoao-asset:";
  readonly host: string;
  readonly allowedOrigin: string;
  readonly rootHandleRevision: number;
  readonly capabilityToken: string;
} | null {
  if (!activeDesktopCapability) return null;
  return {
    protocol: activeDesktopCapability.protocol,
    host: activeDesktopCapability.host,
    allowedOrigin: activeDesktopCapability.allowedOrigin,
    rootHandleRevision: activeDesktopCapability.rootHandleRevision,
    capabilityToken: activeDesktopCapability.capabilityToken,
  };
}

export function clearDesktopAssetCapability(): void {
  if (!activeDesktopCapability) return;
  activeDesktopCapability = null;
  bumpGenerationAndInvalidate("desktop_capability_cleared", true);
}

export function isDesktopAssetCapabilityActive(
  runtimeOrigin: string = currentRuntimeOrigin(),
): boolean {
  if (!activeDesktopCapability) return false;
  try {
    verifyDesktopCapabilityForOrigin(activeDesktopCapability, runtimeOrigin);
    return true;
  } catch {
    return false;
  }
}

function decodeSegmentStrict(rawSegment: string, rawUrl: string): string {
  let decoded = rawSegment;
  for (let pass = 0; pass < 3; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new AssetTransportError(
        "path_traversal_rejected",
        "Malformed percent-encoding in desktop asset path",
        400,
        rawUrl,
      );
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
      throw new AssetTransportError(
        "path_traversal_rejected",
        "Desktop asset URL rejected due to path traversal or raw path segment",
        400,
        rawUrl,
      );
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function assertSafeDesktopAssetUrl(
  rawUrl: string,
  capability: DesktopAssetCapabilityDeclaration,
): URL {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    hasControlChar(rawUrl) ||
    rawUrl.includes("\\") ||
    /%5c/i.test(rawUrl) ||
    /%00/i.test(rawUrl)
  ) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Desktop asset URL contains disallowed characters",
      400,
      rawUrl,
    );
  }
  if (!/^yoao-asset:\/\//i.test(rawUrl)) {
    throw new AssetTransportError(
      "invalid_url",
      "Desktop asset URL must use yoao-asset:// authority form",
      400,
      rawUrl,
    );
  }

  const afterScheme = rawUrl.slice("yoao-asset://".length);
  const queryIndex = afterScheme.indexOf("?");
  const hashIndex = afterScheme.indexOf("#");
  if (hashIndex >= 0) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Desktop asset URL must not contain fragments",
      400,
      rawUrl,
    );
  }
  const authorityAndPath = queryIndex >= 0 ? afterScheme.slice(0, queryIndex) : afterScheme;
  const slashIndex = authorityAndPath.indexOf("/");
  if (slashIndex <= 0) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Desktop asset URL must include host and explicit path",
      400,
      rawUrl,
    );
  }
  const rawAuthority = authorityAndPath.slice(0, slashIndex);
  const rawPath = authorityAndPath.slice(slashIndex);
  if (
    rawAuthority.includes("@") ||
    rawAuthority.includes(":") ||
    rawAuthority.toLowerCase() !== capability.host
  ) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Desktop asset URL host does not match verified desktop capability",
      403,
      rawUrl,
    );
  }
  if (rawPath.includes("//")) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Desktop asset URL must not contain empty path segments",
      400,
      rawUrl,
    );
  }
  const rawSegments = rawPath.slice(1).split("/");
  if (rawSegments.length === 0 || rawSegments.some((segment) => segment.length === 0)) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Desktop asset URL has empty path segment",
      400,
      rawUrl,
    );
  }
  for (const rawSegment of rawSegments) {
    decodeSegmentStrict(rawSegment, rawUrl);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AssetTransportError("invalid_url", "Malformed desktop asset URL", 400, rawUrl);
  }
  if (
    parsed.protocol !== "yoao-asset:" ||
    parsed.hostname.toLowerCase() !== capability.host ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.hash !== ""
  ) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Parsed desktop asset URL failed canonical checks",
      400,
      rawUrl,
    );
  }
  for (const [, value] of parsed.searchParams) {
    if (hasControlChar(value)) {
      throw new AssetTransportError(
        "path_traversal_rejected",
        "Desktop asset URL query contains control characters",
        400,
        rawUrl,
      );
    }
  }
  return parsed;
}

export function isVerifiedDesktopAssetUrl(
  url: string,
  runtimeOrigin: string = currentRuntimeOrigin(),
): boolean {
  if (!/^yoao-asset:/i.test(url)) return false;
  if (!activeDesktopCapability) return false;
  try {
    verifyDesktopCapabilityForOrigin(activeDesktopCapability, runtimeOrigin);
    assertSafeDesktopAssetUrl(url, activeDesktopCapability);
    return true;
  } catch {
    return false;
  }
}

export function resolveAssetTransport(
  rawUrl: string,
  options?: {
    readonly fetchImpl?: AssetTransportFetch;
    readonly runtimeOrigin?: string;
    readonly baseHref?: string;
  },
): ResolvedAssetTransport {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0 || hasControlChar(rawUrl)) {
    throw new AssetTransportError("invalid_url", "Asset URL must be a non-empty string", 400);
  }
  if (WINDOWS_DRIVE_RE.test(rawUrl) || rawUrl.startsWith("\\\\")) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "Raw filesystem paths are not allowed as asset URLs",
      400,
      rawUrl,
    );
  }

  const runtimeOrigin = options?.runtimeOrigin ?? currentRuntimeOrigin();

  if (/^yoao-asset:/i.test(rawUrl)) {
    if (!activeDesktopCapability) {
      throw new AssetTransportError(
        "desktop_capability_unannounced",
        "yoao-asset: transport requires an origin-verified desktop capability declaration",
        403,
        rawUrl,
      );
    }
    verifyDesktopCapabilityForOrigin(activeDesktopCapability, runtimeOrigin);
    const parsed = assertSafeDesktopAssetUrl(rawUrl, activeDesktopCapability);
    return {
      kind: "desktop-yoao-asset",
      url: parsed.href,
      protocol: "yoao-asset:",
      origin: `yoao-asset://${activeDesktopCapability.host}`,
      host: activeDesktopCapability.host,
      fetchImpl:
        options?.fetchImpl ??
        activeDesktopCapability.fetchImpl ??
        ((input, init) => fetch(input, init)),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, options?.baseHref ?? currentRuntimeHref());
  } catch {
    throw new AssetTransportError("invalid_url", "Failed to parse asset URL", 400, rawUrl);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AssetTransportError(
      "unsupported_protocol",
      `Unsupported asset transport protocol: ${parsed.protocol}`,
      400,
      rawUrl,
    );
  }

  return {
    kind: "web",
    url: rawUrl,
    protocol: parsed.protocol,
    origin: parsed.origin,
    host: parsed.host,
    fetchImpl: options?.fetchImpl ?? ((input, init) => fetch(input, init)),
  };
}

function toHeaderEntries(rawHeaders: HeadersInit | undefined): [string, string][] {
  if (!rawHeaders) return [];
  if (rawHeaders instanceof Headers) {
    return [...rawHeaders.entries()];
  }
  if (Array.isArray(rawHeaders)) {
    return rawHeaders.map(([k, v]) => [String(k), String(v)]);
  }
  return Object.entries(rawHeaders).map(([k, v]) => [k, String(v)]);
}

function sanitizeHeadersForTransport(
  transport: ResolvedAssetTransport,
  rawHeaders: HeadersInit | undefined,
): Record<string, string> {
  if (!rawHeaders) return {};
  const cleaned: Record<string, string> = {};
  for (const [key, value] of toHeaderEntries(rawHeaders)) {
    if (
      transport.kind === "desktop-yoao-asset" &&
      FORBIDDEN_DESKTOP_HEADERS.has(key.toLowerCase())
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

function verifyNoUnexpectedRedirect(
  transport: ResolvedAssetTransport,
  response: Response,
  allowStatus304: boolean,
): void {
  if (response.redirected) {
    throw new AssetTransportError(
      "unexpected_redirect",
      "Unexpected redirect encountered on asset transport",
      response.status,
      transport.url,
    );
  }
  if (
    response.status >= 300 &&
    response.status < 400 &&
    !(allowStatus304 && response.status === 304)
  ) {
    throw new AssetTransportError(
      "unexpected_redirect",
      `Disallowed redirect status HTTP ${response.status} on asset transport`,
      response.status,
      transport.url,
    );
  }
  if (typeof response.url === "string" && response.url.length > 0) {
    let resolvedResponseUrl: URL;
    try {
      resolvedResponseUrl = new URL(response.url, currentRuntimeHref());
    } catch {
      throw new AssetTransportError(
        "unexpected_redirect",
        "Malformed response URL on asset transport",
        response.status,
        transport.url,
      );
    }
    if (resolvedResponseUrl.protocol !== transport.protocol) {
      throw new AssetTransportError(
        "unexpected_redirect",
        `Cross-protocol redirect rejected: ${transport.protocol} -> ${resolvedResponseUrl.protocol}`,
        response.status,
        transport.url,
      );
    }
    if (transport.kind === "desktop-yoao-asset") {
      if (!activeDesktopCapability) {
        throw new AssetTransportError(
          "desktop_capability_unannounced",
          "Desktop capability disappeared during asset read",
          403,
          transport.url,
        );
      }
      assertSafeDesktopAssetUrl(resolvedResponseUrl.href, activeDesktopCapability);
    }
  }
}

export async function withAuthorizedTransportFetch<T>(
  transport: ResolvedAssetTransport,
  options: {
    readonly principal: AssetAuthorizationPrincipal;
    readonly signal?: AbortSignal;
    readonly headers?: HeadersInit;
    readonly credentials?: RequestCredentials;
    readonly cache?: RequestCache;
    readonly allowStatus304?: boolean;
  },
  consume: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  assertAssetAuthorizationCurrent(options.principal, options.signal);

  const controller = new AbortController();
  const record: InflightReadRecord = {
    controller,
    principal: options.principal,
  };
  const onParentAbort = () => controller.abort(options.signal?.reason ?? createRevokedError());
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  inflightReads.add(record);

  let response: Response | null = null;
  try {
    if (options.signal?.aborted || !isAssetAuthorizationCurrent(options.principal)) {
      controller.abort(createRevokedError());
      throw createRevokedError();
    }

    const headers = sanitizeHeadersForTransport(transport, options.headers);
    const init: RequestInit = {
      signal: controller.signal,
      redirect: "error",
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(options.cache ? { cache: options.cache } : {}),
      credentials:
        transport.kind === "desktop-yoao-asset" ? "omit" : (options.credentials ?? "omit"),
    };

    response = await transport.fetchImpl(transport.url, init);
    assertAssetAuthorizationCurrent(options.principal, controller.signal);
    verifyNoUnexpectedRedirect(transport, response, options.allowStatus304 === true);
    return await consume(response, controller.signal);
  } finally {
    if (response && !response.bodyUsed) {
      await response.body?.cancel().catch(() => undefined);
    }
    inflightReads.delete(record);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function performAuthorizedTransportFetch(
  transport: ResolvedAssetTransport,
  options: {
    readonly principal: AssetAuthorizationPrincipal;
    readonly signal?: AbortSignal;
    readonly headers?: HeadersInit;
    readonly credentials?: RequestCredentials;
    readonly cache?: RequestCache;
    readonly allowStatus304?: boolean;
  },
): Promise<Response> {
  assertAssetAuthorizationCurrent(options.principal, options.signal);

  const controller = new AbortController();
  const record: InflightReadRecord = {
    controller,
    principal: options.principal,
  };
  const onParentAbort = () => controller.abort(options.signal?.reason ?? createRevokedError());
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  inflightReads.add(record);

  try {
    if (options.signal?.aborted || !isAssetAuthorizationCurrent(options.principal)) {
      controller.abort(createRevokedError());
      throw createRevokedError();
    }

    const headers = sanitizeHeadersForTransport(transport, options.headers);
    const init: RequestInit = {
      signal: controller.signal,
      redirect: "error",
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(options.cache ? { cache: options.cache } : {}),
      credentials:
        transport.kind === "desktop-yoao-asset" ? "omit" : (options.credentials ?? "omit"),
    };

    const response = await transport.fetchImpl(transport.url, init);
    try {
      assertAssetAuthorizationCurrent(options.principal, controller.signal);
      verifyNoUnexpectedRedirect(transport, response, options.allowStatus304 === true);
    } catch (error) {
      if (!response.bodyUsed) {
        await response.body?.cancel().catch(() => undefined);
      }
      throw error;
    }
    return response;
  } finally {
    inflightReads.delete(record);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

const SHA256_ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function computeSha256HexFallback(source: Uint8Array): string {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const schedule = new Uint32Array(64);
  const compressBlock = (block: Uint8Array, offset: number): void => {
    for (let i = 0; i < 16; i += 1) {
      const base = offset + i * 4;
      schedule[i] =
        ((block[base] << 24) |
          (block[base + 1] << 16) |
          (block[base + 2] << 8) |
          block[base + 3]) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = schedule[i - 15];
      const w2 = schedule[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      schedule[i] = (schedule[i - 16] + s0 + schedule[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_ROUND_CONSTANTS[i] + schedule[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  };

  const byteLength = source.byteLength;
  const remainderLength = byteLength % 64;
  const fullBlocksLength = byteLength - remainderLength;
  for (let offset = 0; offset < fullBlocksLength; offset += 64) {
    compressBlock(source, offset);
  }

  const tailLength = remainderLength + 9 <= 64 ? 64 : 128;
  const tail = new Uint8Array(tailLength);
  if (remainderLength > 0) {
    tail.set(source.subarray(fullBlocksLength));
  }
  tail[remainderLength] = 0x80;

  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const bitLengthHigh = Math.floor(byteLength / 0x20000000) >>> 0;
  const bitLengthLow = (byteLength << 3) >>> 0;
  tailView.setUint32(tailLength - 8, bitLengthHigh, false);
  tailView.setUint32(tailLength - 4, bitLengthLow, false);

  for (let offset = 0; offset < tailLength; offset += 64) {
    compressBlock(tail, offset);
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export async function computeSha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const source = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (typeof globalThis.crypto?.subtle?.digest !== "function") {
    return computeSha256HexFallback(source);
  }
  const owned = new Uint8Array(source.byteLength);
  owned.set(source);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", owned);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  principal: AssetAuthorizationPrincipal,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  assertAssetAuthorizationCurrent(principal, signal);
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        assertAssetAuthorizationCurrent(principal, signal);
        const { done, value } = await reader.read();
        assertAssetAuthorizationCurrent(principal, signal);
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          throw new AssetTransportError(
            "size_limit_exceeded",
            `Asset body exceeded limit of ${maxBytes} bytes`,
            413,
          );
        }
        const chunkCopy = new Uint8Array(value.byteLength);
        chunkCopy.set(value);
        chunks.push(chunkCopy);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await reader.cancel().catch(() => undefined);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    assertAssetAuthorizationCurrent(principal, signal);
    return merged;
  }

  const arrayBuffer = await response.arrayBuffer();
  assertAssetAuthorizationCurrent(principal, signal);
  if (arrayBuffer.byteLength > maxBytes) {
    throw new AssetTransportError(
      "size_limit_exceeded",
      `Asset body exceeded limit of ${maxBytes} bytes`,
      413,
    );
  }
  const bytes = new Uint8Array(arrayBuffer.byteLength);
  bytes.set(new Uint8Array(arrayBuffer));
  return bytes;
}

export async function readAssetBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer.byteLength);
    bytes.set(new Uint8Array(buffer));
    return bytes;
  }
  if (typeof FileReader !== "undefined") {
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) resolve(reader.result);
        else reject(new Error("Failed to read Blob as ArrayBuffer"));
      };
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read Blob"));
      reader.readAsArrayBuffer(blob);
    });
    const bytes = new Uint8Array(buffer.byteLength);
    bytes.set(new Uint8Array(buffer));
    return bytes;
  }
  const response = new Response(blob);
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer.byteLength);
  bytes.set(new Uint8Array(buffer));
  return bytes;
}

function isAssetOwnerKind(value: string | null): value is AssetOwnerKind {
  return value === "dataset_asset" || value === "task_original";
}

function validateOwnerKind(
  ownerKind: AssetOwnerKind,
  allowedOwnerKinds?: readonly AssetOwnerKind[],
): void {
  if (allowedOwnerKinds && !allowedOwnerKinds.includes(ownerKind)) {
    throw new AssetTransportError(
      "content_identity_mismatch",
      `Owner kind ${ownerKind} is not permitted for this resource`,
      409,
    );
  }
}

export function parseContentRangeHeader(headerValue: string | null): ParsedContentRange | null {
  if (!headerValue) return null;
  const match = CONTENT_RANGE_RE.exec(headerValue.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const totalBytes = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(totalBytes) ||
    start < 0 ||
    end < start ||
    totalBytes <= end
  ) {
    return null;
  }
  return { start, end, totalBytes };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseVec3(value: unknown): readonly [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [x, y, z] = value;
  return isFiniteNumber(x) && isFiniteNumber(y) && isFiniteNumber(z) ? [x, y, z] : null;
}

function parseBounds6(value: unknown): AapOctreeNodeBoundsTuple | null {
  if (!Array.isArray(value) || value.length !== 6) return null;
  const [x0, y0, z0, x1, y1, z1] = value;
  return isFiniteNumber(x0) &&
    isFiniteNumber(y0) &&
    isFiniteNumber(z0) &&
    isFiniteNumber(x1) &&
    isFiniteNumber(y1) &&
    isFiniteNumber(z1)
    ? [x0, y0, z0, x1, y1, z1]
    : null;
}

function isValidAxisConvention(value: unknown): value is LidarAxisConvention {
  return value === "iso_8855" || value === "kitti_cam" || value === "nuscenes_lidar";
}

export function parseLodManifestV1Schema(raw: unknown): AapPointCloudLodManifestV1 | null {
  if (!isRecord(raw)) return null;
  if (raw.schema_version !== "aap-pointcloud-lod/v1") return null;
  if (raw.node_format !== "aap-pcnode-packed-v1") return null;
  if (!isNonNegativeInt(raw.generation) || raw.generation < 1) return null;
  if (typeof raw.source_fingerprint !== "string" || raw.source_fingerprint.length === 0) {
    return null;
  }
  if (!isNonNegativeInt(raw.total_points)) return null;
  if (!isValidAxisConvention(raw.axis_convention)) return null;
  if (!isRecord(raw.bounds)) return null;
  const minVec = parseVec3(raw.bounds.min);
  const maxVec = parseVec3(raw.bounds.max);
  if (!minVec || !maxVec || minVec.some((min, axis) => min > maxVec[axis])) return null;
  if (!Array.isArray(raw.attributes) || raw.attributes.length === 0) return null;
  const attributes: AapPointCloudAttribute[] = [];
  for (const attr of raw.attributes) {
    if (attr === "xyz" || attr === "intensity" || attr === "rgb") {
      if (!attributes.includes(attr)) attributes.push(attr);
    } else {
      return null;
    }
  }
  if (!attributes.includes("xyz")) return null;
  if (!isRecord(raw.chunk_file)) return null;
  if (
    typeof raw.chunk_file.content_id !== "string" ||
    typeof raw.chunk_file.sha256 !== "string" ||
    !isNonNegativeInt(raw.chunk_file.size_bytes)
  ) {
    return null;
  }
  const chunkUrl =
    typeof raw.chunk_file.url === "string" && raw.chunk_file.url.length > 0
      ? raw.chunk_file.url
      : undefined;
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) return null;
  const nodes: AapPointCloudLodNodeV1[] = [];
  const ids = new Set<string>();
  for (const item of raw.nodes) {
    if (!isRecord(item)) return null;
    if (typeof item.id !== "string" || item.id.length === 0 || ids.has(item.id)) return null;
    ids.add(item.id);
    if (item.parent !== null && typeof item.parent !== "string") return null;
    if (
      !isNonNegativeInt(item.depth) ||
      !isNonNegativeInt(item.point_count) ||
      !isFiniteNumber(item.spacing) ||
      item.spacing < 0 ||
      !isNonNegativeInt(item.byte_offset) ||
      !isNonNegativeInt(item.byte_length) ||
      item.byte_offset > raw.chunk_file.size_bytes - item.byte_length
    ) {
      return null;
    }
    const nodeBounds = parseBounds6(item.bounds);
    if (
      !nodeBounds ||
      nodeBounds[0] > nodeBounds[3] ||
      nodeBounds[1] > nodeBounds[4] ||
      nodeBounds[2] > nodeBounds[5]
    ) {
      return null;
    }
    nodes.push({
      id: item.id,
      parent: item.parent,
      depth: item.depth,
      point_count: item.point_count,
      spacing: item.spacing,
      bounds: nodeBounds,
      byte_offset: item.byte_offset,
      byte_length: item.byte_length,
    });
  }
  return {
    schema_version: "aap-pointcloud-lod/v1",
    generation: raw.generation,
    source_fingerprint: raw.source_fingerprint,
    total_points: raw.total_points,
    axis_convention: raw.axis_convention,
    bounds: { min: minVec, max: maxVec },
    attributes,
    node_format: "aap-pcnode-packed-v1",
    chunk_file: {
      content_id: raw.chunk_file.content_id,
      sha256: raw.chunk_file.sha256,
      size_bytes: raw.chunk_file.size_bytes,
      ...(chunkUrl ? { url: chunkUrl } : {}),
    },
    nodes,
  };
}

export interface ValidatedTaskLodBinding {
  readonly transport: ResolvedAssetTransport;
  readonly manifestUrl: URL;
  readonly manifestPath: string;
  readonly sourceContentId: string;
  readonly sourceSha256: string;
}

export function validateTaskLodManifestUrl(
  manifestUrlInput: string,
  taskId: string,
  options?: {
    readonly expectedSourceContentId?: string;
    readonly expectedSourceSha256?: string;
    readonly fetchImpl?: AssetTransportFetch;
    readonly runtimeOrigin?: string;
    readonly baseHref?: string;
  },
): ValidatedTaskLodBinding {
  if (
    typeof taskId !== "string" ||
    taskId.length === 0 ||
    taskId.includes("/") ||
    taskId.includes("..") ||
    hasControlChar(taskId)
  ) {
    throw new AssetTransportError("invalid_url", "Invalid taskId for LOD manifest", 400);
  }
  const transport = resolveAssetTransport(manifestUrlInput, options);
  const baseHref = options?.baseHref ?? currentRuntimeHref();
  const parsed =
    transport.kind === "desktop-yoao-asset"
      ? new URL(transport.url)
      : new URL(manifestUrlInput, baseHref);
  const encodedTaskId = encodeURIComponent(taskId);
  const webManifestPath = `/api/v1/tasks/${encodedTaskId}/point-cloud/lod`;
  const desktopManifestPath = `/tasks/${encodedTaskId}/point-cloud/lod`;

  if (transport.kind === "web") {
    const expectedOrigin = options?.runtimeOrigin ?? currentRuntimeOrigin();
    if (parsed.origin !== expectedOrigin || parsed.pathname !== webManifestPath) {
      throw new AssetTransportError(
        "uncontrolled_chunk_url",
        "Task LOD manifest URL must match same-origin task route",
        403,
        manifestUrlInput,
      );
    }
  } else if (parsed.pathname !== webManifestPath && parsed.pathname !== desktopManifestPath) {
    throw new AssetTransportError(
      "uncontrolled_chunk_url",
      "Desktop LOD manifest URL does not match task LOD route",
      403,
      manifestUrlInput,
    );
  }

  const rawSourceContentId = parsed.searchParams.get("source_content_id");
  const rawSourceSha256 = parsed.searchParams.get("source_sha256");
  const sourceContentId = rawSourceContentId ?? "";
  const sourceSha256 = rawSourceSha256 ?? "";
  const hasPartialIdentityQuery = Boolean(sourceContentId) !== Boolean(sourceSha256);
  const requiresIdentityQuery =
    transport.kind === "desktop-yoao-asset" ||
    Boolean(options?.expectedSourceContentId) ||
    Boolean(options?.expectedSourceSha256);
  if (hasPartialIdentityQuery || (requiresIdentityQuery && (!sourceContentId || !sourceSha256))) {
    throw new AssetTransportError(
      "content_identity_mismatch",
      "LOD manifest URL must bind source_content_id and source_sha256",
      409,
      manifestUrlInput,
    );
  }
  if (options?.expectedSourceContentId && sourceContentId !== options.expectedSourceContentId) {
    throw new AssetTransportError(
      "content_identity_mismatch",
      "LOD manifest source_content_id mismatch",
      409,
      manifestUrlInput,
    );
  }
  if (options?.expectedSourceSha256 && sourceSha256 !== options.expectedSourceSha256) {
    throw new AssetTransportError(
      "content_identity_mismatch",
      "LOD manifest source_sha256 mismatch",
      409,
      manifestUrlInput,
    );
  }

  return {
    transport,
    manifestUrl: parsed,
    manifestPath: parsed.pathname,
    sourceContentId,
    sourceSha256,
  };
}

export function validateControlledLodResourceUrl(
  binding: ValidatedTaskLodBinding,
  candidateInput: string,
): URL {
  if (
    typeof candidateInput !== "string" ||
    candidateInput.length === 0 ||
    hasControlChar(candidateInput) ||
    candidateInput.includes("\\") ||
    /%5c/i.test(candidateInput) ||
    /%00/i.test(candidateInput) ||
    /(?:^|\/)\.\.(?:\/|$|\?)/.test(candidateInput) ||
    /%2e%2e/i.test(candidateInput) ||
    /%252e/i.test(candidateInput)
  ) {
    throw new AssetTransportError(
      "path_traversal_rejected",
      "LOD resource URL contains disallowed path traversal sequence",
      400,
      candidateInput,
    );
  }
  if (binding.transport.kind === "desktop-yoao-asset") {
    if (!activeDesktopCapability) {
      throw new AssetTransportError(
        "desktop_capability_unannounced",
        "Desktop capability is no longer active for LOD chunk resolution",
        403,
        candidateInput,
      );
    }
    const candidateResolved = new URL(candidateInput, binding.manifestUrl);
    assertSafeDesktopAssetUrl(candidateResolved.href, activeDesktopCapability);
    const chunkPrefix = `${binding.manifestPath}/chunks/`;
    const chunkHash = candidateResolved.pathname.startsWith(chunkPrefix)
      ? candidateResolved.pathname.slice(chunkPrefix.length)
      : "";
    const isManifestItself = candidateResolved.href === binding.manifestUrl.href;
    if (
      (!isManifestItself && !SHA256_RE.test(chunkHash)) ||
      candidateResolved.searchParams.get("source_content_id") !== binding.sourceContentId ||
      candidateResolved.searchParams.get("source_sha256") !== binding.sourceSha256
    ) {
      throw new AssetTransportError(
        "uncontrolled_chunk_url",
        "Desktop LOD resource URL failed controlled route verification",
        403,
        candidateInput,
      );
    }
    return candidateResolved;
  }

  const candidate = new URL(candidateInput, binding.manifestUrl);
  const chunkPrefix = `${binding.manifestPath}/chunks/`;
  const chunkHash = candidate.pathname.startsWith(chunkPrefix)
    ? candidate.pathname.slice(chunkPrefix.length)
    : "";
  const isManifestItself = candidate.href === binding.manifestUrl.href;
  const candidateContentId = candidate.searchParams.get("source_content_id") ?? "";
  const candidateSha256 = candidate.searchParams.get("source_sha256") ?? "";
  if (
    candidate.protocol !== binding.manifestUrl.protocol ||
    candidate.origin !== binding.manifestUrl.origin ||
    (!isManifestItself && !SHA256_RE.test(chunkHash)) ||
    candidateContentId !== binding.sourceContentId ||
    candidateSha256 !== binding.sourceSha256
  ) {
    throw new AssetTransportError(
      "uncontrolled_chunk_url",
      "Task LOD resource URL failed controlled origin/route verification",
      403,
      candidateInput,
    );
  }
  return candidate;
}

async function executeFullOriginalRead(
  request: FullOriginalReadRequest,
): Promise<FullOriginalReadResult> {
  assertAssetAuthorizationCurrent(request.principal, request.signal);
  const maxBytes = request.maxBytes ?? ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES;
  if (
    request.expected.verificationState !== "verified" ||
    !UUID_RE.test(request.expected.contentId) ||
    !SHA256_RE.test(request.expected.sha256)
  ) {
    throw new AssetTransportError(
      "content_identity_mismatch",
      "Full original read requires verified content_id and SHA-256 identity",
      409,
      request.url,
    );
  }
  if (request.expected.ownerKind) {
    validateOwnerKind(request.expected.ownerKind, request.expected.allowedOwnerKinds);
  }
  if (request.expected.sizeBytes !== undefined) {
    if (!Number.isSafeInteger(request.expected.sizeBytes) || request.expected.sizeBytes < 0) {
      throw new AssetTransportError(
        "content_length_mismatch",
        "Expected original size must be a non-negative integer",
        409,
        request.url,
      );
    }
    if (request.expected.sizeBytes > maxBytes) {
      throw new AssetTransportError(
        "size_limit_exceeded",
        `Full original exceeds maximum size limit of ${maxBytes} bytes`,
        413,
        request.url,
      );
    }
  }

  const transport = resolveAssetTransport(request.url, { fetchImpl: request.fetchImpl });
  return withAuthorizedTransportFetch(
    transport,
    {
      principal: request.principal,
      signal: request.signal,
      headers: request.headers,
      credentials: request.requestCredentials,
      cache: "no-store",
    },
    async (response, fetchSignal) => {
      if (response.status !== 200) {
        throw new AssetTransportError(
          "unexpected_status",
          `Full original read expected HTTP 200, got HTTP ${response.status}`,
          response.status,
          request.url,
        );
      }

      const headerOwnerKind = response.headers.get("X-Original-Owner-Kind");
      const headerContentId = response.headers.get("X-Original-Content-Id");
      const headerSha256 = response.headers.get("X-Content-SHA256");
      const headerLength = response.headers.get("Content-Length");

      if (
        request.requireIdentityHeaders &&
        (headerOwnerKind === null || headerContentId === null || headerSha256 === null)
      ) {
        throw new AssetTransportError(
          "content_identity_mismatch",
          "Full original response is missing required identity headers",
          409,
          request.url,
        );
      }

      let resolvedOwnerKind: AssetOwnerKind = request.expected.ownerKind ?? "dataset_asset";
      if (headerOwnerKind !== null) {
        if (!isAssetOwnerKind(headerOwnerKind)) {
          throw new AssetTransportError(
            "content_identity_mismatch",
            "Response X-Original-Owner-Kind is invalid",
            409,
            request.url,
          );
        }
        validateOwnerKind(headerOwnerKind, request.expected.allowedOwnerKinds);
        if (request.expected.ownerKind && headerOwnerKind !== request.expected.ownerKind) {
          throw new AssetTransportError(
            "content_identity_mismatch",
            "Response owner kind does not match expected resource ownership",
            409,
            request.url,
          );
        }
        resolvedOwnerKind = headerOwnerKind;
      }

      if (
        headerContentId !== null &&
        headerContentId.toLowerCase() !== request.expected.contentId.toLowerCase()
      ) {
        throw new AssetTransportError(
          "content_identity_mismatch",
          "Response X-Original-Content-Id does not match expected content_id",
          409,
          request.url,
        );
      }
      if (headerSha256 !== null && headerSha256 !== request.expected.sha256) {
        throw new AssetTransportError(
          "content_digest_mismatch",
          "Response X-Content-SHA256 does not match expected SHA-256",
          409,
          request.url,
        );
      }

      let declaredLength: number | null = null;
      if (headerLength !== null) {
        if (!INTEGER_RE.test(headerLength)) {
          throw new AssetTransportError(
            "content_length_mismatch",
            "Response Content-Length header is invalid",
            409,
            request.url,
          );
        }
        declaredLength = Number(headerLength);
        if (declaredLength > maxBytes) {
          throw new AssetTransportError(
            "size_limit_exceeded",
            `Response Content-Length ${declaredLength} exceeds limit ${maxBytes}`,
            413,
            request.url,
          );
        }
        if (
          request.expected.sizeBytes !== undefined &&
          declaredLength !== request.expected.sizeBytes
        ) {
          throw new AssetTransportError(
            "content_length_mismatch",
            `Response Content-Length ${declaredLength} does not match expected ${request.expected.sizeBytes}`,
            409,
            request.url,
          );
        }
      }

      let blob: Blob;
      let bodyBytes: Uint8Array | null = null;
      if (request.readBody) {
        const sizeHint = declaredLength ?? request.expected.sizeBytes ?? maxBytes;
        blob = await request.readBody(response, sizeHint);
        assertAssetAuthorizationCurrent(request.principal, request.signal);
        if (blob.size > maxBytes) {
          throw new AssetTransportError(
            "size_limit_exceeded",
            `Full original body size ${blob.size} exceeds limit ${maxBytes}`,
            413,
            request.url,
          );
        }
      } else {
        bodyBytes = await readBoundedBytes(response, maxBytes, request.principal, fetchSignal);
        const bufferCopy = new ArrayBuffer(bodyBytes.byteLength);
        new Uint8Array(bufferCopy).set(bodyBytes);
        blob = new Blob([bufferCopy], {
          type: response.headers.get("Content-Type") || "application/octet-stream",
        });
      }

      if (declaredLength !== null && blob.size !== declaredLength) {
        throw new AssetTransportError(
          "content_length_mismatch",
          `Full original byte length ${blob.size} does not match Content-Length ${declaredLength}`,
          409,
          request.url,
        );
      }
      if (request.expected.sizeBytes !== undefined && blob.size !== request.expected.sizeBytes) {
        throw new AssetTransportError(
          "content_length_mismatch",
          `Full original byte length ${blob.size} does not match expected ${request.expected.sizeBytes}`,
          409,
          request.url,
        );
      }

      if (request.verifyDigest !== false) {
        const bytesToHash = bodyBytes ?? (await readAssetBlobBytes(blob));
        assertAssetAuthorizationCurrent(request.principal, fetchSignal);
        const actualSha256 = await computeSha256Hex(bytesToHash);
        if (actualSha256 !== request.expected.sha256) {
          throw new AssetTransportError(
            "content_digest_mismatch",
            "Full original body SHA-256 verification failed",
            409,
            request.url,
          );
        }
      }

      assertAssetAuthorizationCurrent(request.principal, fetchSignal);
      return {
        kind: "full-original",
        transport: transport.kind,
        status: 200,
        blob,
        identity: {
          ownerKind: resolvedOwnerKind,
          contentId: request.expected.contentId,
          sha256: request.expected.sha256,
          sizeBytes: blob.size,
          verificationState: "verified",
        },
        responseHeaders: response.headers,
      };
    },
  );
}

async function executeConditionalRead(
  request: ConditionalReadRequest,
): Promise<ConditionalReadResult> {
  assertAssetAuthorizationCurrent(request.principal, request.signal);
  const maxBytes = request.maxBytes ?? ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES;

  const validatedCache =
    request.cached &&
    request.cached.identity.verificationState === "verified" &&
    UUID_RE.test(request.cached.identity.contentId) &&
    SHA256_RE.test(request.cached.identity.sha256) &&
    isAssetOwnerKind(request.cached.identity.ownerKind) &&
    Number.isSafeInteger(request.cached.identity.sizeBytes) &&
    request.cached.identity.sizeBytes >= 0 &&
    request.cached.identity.sizeBytes <= maxBytes &&
    request.cached.blob.size === request.cached.identity.sizeBytes
      ? request.cached
      : null;

  const conditionalHeaders: Record<string, string> = {
    ...(request.headers ?? {}),
    ...(validatedCache
      ? {
          "If-None-Match": `"sha256:${validatedCache.identity.sha256}"`,
          "X-If-Original-Content-Id": validatedCache.identity.contentId,
        }
      : {}),
  };

  const transport = resolveAssetTransport(request.url, { fetchImpl: request.fetchImpl });
  return withAuthorizedTransportFetch(
    transport,
    {
      principal: request.principal,
      signal: request.signal,
      headers: conditionalHeaders,
      credentials: request.requestCredentials,
      cache: "no-store",
      allowStatus304: true,
    },
    async (response, fetchSignal) => {
      const ownerKind = response.headers.get("X-Original-Owner-Kind");
      const contentId = response.headers.get("X-Original-Content-Id") ?? "";
      const sha256 = response.headers.get("X-Content-SHA256") ?? "";

      if (response.status === 304) {
        if (!validatedCache) {
          throw new AssetTransportError(
            "conditional_cache_missing",
            "Received HTTP 304 without a matching verified cache entry",
            409,
            request.url,
          );
        }
        assertAssetAuthorizationCurrent(request.principal, request.signal);
        const sizeHeader =
          response.headers.get("X-Original-Size-Bytes") ??
          String(validatedCache.identity.sizeBytes);
        if (
          !isAssetOwnerKind(ownerKind) ||
          ownerKind !== validatedCache.identity.ownerKind ||
          contentId !== validatedCache.identity.contentId ||
          sha256 !== validatedCache.identity.sha256 ||
          !INTEGER_RE.test(sizeHeader) ||
          Number(sizeHeader) !== validatedCache.identity.sizeBytes ||
          validatedCache.blob.size !== validatedCache.identity.sizeBytes
        ) {
          throw new AssetTransportError(
            "content_identity_mismatch",
            "HTTP 304 metadata does not match verified cache entry",
            409,
            request.url,
          );
        }
        validateOwnerKind(ownerKind, request.expectedOwnerKinds);
        assertAssetAuthorizationCurrent(request.principal, request.signal);
        return {
          kind: "conditional-read",
          transport: transport.kind,
          status: 304,
          fromCache: true,
          blob: validatedCache.blob,
          identity: validatedCache.identity,
          responseHeaders: response.headers,
        };
      }

      if (response.status !== 200) {
        throw new AssetTransportError(
          "unexpected_status",
          `Conditional read expected HTTP 200 or 304, got HTTP ${response.status}`,
          response.status,
          request.url,
        );
      }

      const lengthHeader = response.headers.get("Content-Length");
      if (
        !isAssetOwnerKind(ownerKind) ||
        !UUID_RE.test(contentId) ||
        !SHA256_RE.test(sha256) ||
        lengthHeader === null ||
        !INTEGER_RE.test(lengthHeader)
      ) {
        throw new AssetTransportError(
          "content_identity_mismatch",
          "Conditional read HTTP 200 response is missing verified identity headers",
          409,
          request.url,
        );
      }
      validateOwnerKind(ownerKind, request.expectedOwnerKinds);

      const declaredLength = Number(lengthHeader);
      if (declaredLength > maxBytes) {
        throw new AssetTransportError(
          "size_limit_exceeded",
          `Conditional read body ${declaredLength} exceeds limit ${maxBytes}`,
          413,
          request.url,
        );
      }

      let blob: Blob;
      let bodyBytes: Uint8Array | null = null;
      if (request.readBody) {
        blob = await request.readBody(response, declaredLength);
        assertAssetAuthorizationCurrent(request.principal, request.signal);
        if (blob.size > maxBytes) {
          throw new AssetTransportError(
            "size_limit_exceeded",
            `Conditional read body size ${blob.size} exceeds limit ${maxBytes}`,
            413,
            request.url,
          );
        }
      } else {
        bodyBytes = await readBoundedBytes(response, maxBytes, request.principal, fetchSignal);
        const bufferCopy = new ArrayBuffer(bodyBytes.byteLength);
        new Uint8Array(bufferCopy).set(bodyBytes);
        blob = new Blob([bufferCopy], {
          type: response.headers.get("Content-Type") || "application/octet-stream",
        });
      }

      if (blob.size !== declaredLength) {
        throw new AssetTransportError(
          "content_length_mismatch",
          `Conditional read byte length ${blob.size} does not match Content-Length ${declaredLength}`,
          409,
          request.url,
        );
      }

      if (request.verifyDigest !== false) {
        const bytesToHash = bodyBytes ?? (await readAssetBlobBytes(blob));
        assertAssetAuthorizationCurrent(request.principal, fetchSignal);
        const actualSha256 = await computeSha256Hex(bytesToHash);
        if (actualSha256 !== sha256) {
          throw new AssetTransportError(
            "content_digest_mismatch",
            "Conditional read HTTP 200 SHA-256 verification failed",
            409,
            request.url,
          );
        }
      }

      const identity: VerifiedOriginalMetadata = {
        ownerKind,
        contentId,
        sha256,
        sizeBytes: declaredLength,
        verificationState: "verified",
      };

      assertAssetAuthorizationCurrent(request.principal, fetchSignal);
      if (request.onVerifiedCacheWrite) {
        await request.onVerifiedCacheWrite({ blob, identity });
        assertAssetAuthorizationCurrent(request.principal, fetchSignal);
      }

      return {
        kind: "conditional-read",
        transport: transport.kind,
        status: 200,
        fromCache: false,
        blob,
        identity,
        responseHeaders: response.headers,
      };
    },
  );
}

async function executeLodManifestRead(
  request: LodManifestReadRequest,
): Promise<LodManifestReadResult> {
  assertAssetAuthorizationCurrent(request.principal, request.signal);
  const binding = validateTaskLodManifestUrl(request.url, request.taskId, {
    expectedSourceContentId: request.expectedSourceContentId,
    expectedSourceSha256: request.expectedSourceSha256,
    fetchImpl: request.fetchImpl,
  });

  return withAuthorizedTransportFetch(
    binding.transport,
    {
      principal: request.principal,
      signal: request.signal,
      headers: {
        Accept: "application/json",
        ...(request.headers ?? {}),
      },
      credentials: request.requestCredentials,
      cache: "no-store",
    },
    async (response, fetchSignal) => {
      if (response.status !== 200) {
        throw new AssetTransportError(
          "unexpected_status",
          `LOD manifest read expected HTTP 200, got HTTP ${response.status}`,
          response.status,
          request.url,
        );
      }
      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        assertAssetAuthorizationCurrent(request.principal, fetchSignal);
        throw new AssetTransportError(
          "invalid_lod_manifest",
          "LOD manifest response was not valid JSON",
          422,
          request.url,
        );
      }
      assertAssetAuthorizationCurrent(request.principal, fetchSignal);

      if (isRecord(raw)) {
        if (
          typeof raw.source_content_id === "string" &&
          raw.source_content_id !== binding.sourceContentId
        ) {
          throw new AssetTransportError(
            "content_identity_mismatch",
            "LOD manifest payload source_content_id does not match bound source",
            409,
            request.url,
          );
        }
        if (typeof raw.source_sha256 === "string" && raw.source_sha256 !== binding.sourceSha256) {
          throw new AssetTransportError(
            "content_identity_mismatch",
            "LOD manifest payload source_sha256 does not match bound source",
            409,
            request.url,
          );
        }
      }

      const parseFn = request.parseManifest ?? parseLodManifestV1Schema;
      const parsed = parseFn(raw);
      if (!parsed) {
        throw new AssetTransportError(
          "invalid_lod_manifest",
          "LOD manifest payload failed aap-pointcloud-lod/v1 schema validation",
          422,
          request.url,
        );
      }

      let resolvedChunkUrl: string | null = null;
      if (parsed.chunk_file.url) {
        const validatedChunkUrl = validateControlledLodResourceUrl(binding, parsed.chunk_file.url);
        const chunkPrefix = `${binding.manifestPath}/chunks/`;
        if (!validatedChunkUrl.pathname.startsWith(chunkPrefix)) {
          throw new AssetTransportError(
            "uncontrolled_chunk_url",
            "LOD manifest chunk URL must target controlled chunks path",
            403,
            parsed.chunk_file.url,
          );
        }
        const chunkHash = validatedChunkUrl.pathname.slice(chunkPrefix.length);
        if (SHA256_RE.test(parsed.chunk_file.sha256) && chunkHash !== parsed.chunk_file.sha256) {
          throw new AssetTransportError(
            "content_digest_mismatch",
            "LOD manifest chunk URL digest does not match chunk_file.sha256",
            409,
            parsed.chunk_file.url,
          );
        }
        resolvedChunkUrl = validatedChunkUrl.href;
      }

      assertAssetAuthorizationCurrent(request.principal, request.signal);
      const normalizedManifest: AapPointCloudLodManifestV1 = resolvedChunkUrl
        ? {
            ...parsed,
            chunk_file: {
              ...parsed.chunk_file,
              url: resolvedChunkUrl,
            },
          }
        : parsed;

      return {
        kind: "lod-manifest",
        transport: binding.transport.kind,
        status: 200,
        manifest: normalizedManifest,
        sourceContentId: binding.sourceContentId,
        sourceSha256: binding.sourceSha256,
        chunkUrl: resolvedChunkUrl,
      };
    },
  );
}

async function executeByteRangeRead(request: ByteRangeReadRequest): Promise<ByteRangeReadResult> {
  assertAssetAuthorizationCurrent(request.principal, request.signal);

  if (
    !Number.isSafeInteger(request.start) ||
    !Number.isSafeInteger(request.end) ||
    request.start < 0 ||
    request.end < request.start
  ) {
    throw new AssetTransportError(
      "invalid_content_range",
      "Byte range start/end bounds are invalid",
      400,
      request.url,
    );
  }
  const expectedLength = request.end - request.start + 1;
  if (!Number.isSafeInteger(expectedLength) || expectedLength <= 0) {
    throw new AssetTransportError(
      "invalid_content_range",
      "Byte range length is invalid",
      400,
      request.url,
    );
  }
  if (request.maxRangeBytes !== undefined && expectedLength > request.maxRangeBytes) {
    throw new AssetTransportError(
      "size_limit_exceeded",
      `Byte range length ${expectedLength} exceeds limit ${request.maxRangeBytes}`,
      413,
      request.url,
    );
  }
  if (
    request.expectedTotalBytes !== undefined &&
    (!Number.isSafeInteger(request.expectedTotalBytes) || request.expectedTotalBytes <= request.end)
  ) {
    throw new AssetTransportError(
      "invalid_content_range",
      "Expected total byte length is inconsistent with requested range",
      400,
      request.url,
    );
  }

  switch (request.integrity.kind) {
    case "chunk-sha256":
      if (!SHA256_RE.test(request.integrity.sha256)) {
        throw new AssetTransportError(
          "integrity_policy_invalid",
          "Byte-range chunk-sha256 integrity policy requires a 64-hex SHA-256 digest",
          400,
          request.url,
        );
      }
      break;
    case "immutable-verified-version":
      if (
        request.integrity.sourceIdentity.trim().length === 0 ||
        request.integrity.versionToken.trim().length === 0
      ) {
        throw new AssetTransportError(
          "integrity_policy_invalid",
          "Byte-range immutable-verified-version policy requires non-empty sourceIdentity and versionToken",
          400,
          request.url,
        );
      }
      break;
    default: {
      const exhaustive: never = request.integrity;
      throw new AssetTransportError(
        "integrity_policy_invalid",
        `Unsupported byte-range integrity policy: ${String(exhaustive)}`,
        400,
        request.url,
      );
    }
  }

  const transport = resolveAssetTransport(request.url, { fetchImpl: request.fetchImpl });
  return withAuthorizedTransportFetch(
    transport,
    {
      principal: request.principal,
      signal: request.signal,
      headers: {
        ...(request.headers ?? {}),
        Range: `bytes=${request.start}-${request.end}`,
      },
      credentials: request.requestCredentials,
    },
    async (response, fetchSignal) => {
      if (response.status !== 206) {
        throw new AssetTransportError(
          "unexpected_status",
          `Byte-range read expected HTTP 206, got HTTP ${response.status}`,
          response.status,
          request.url,
        );
      }

      const parsedRange = parseContentRangeHeader(response.headers.get("Content-Range"));
      if (
        !parsedRange ||
        parsedRange.start !== request.start ||
        parsedRange.end !== request.end ||
        (request.expectedTotalBytes !== undefined &&
          parsedRange.totalBytes !== request.expectedTotalBytes)
      ) {
        throw new AssetTransportError(
          "invalid_content_range",
          `Content-Range mismatch for bytes ${request.start}-${request.end}`,
          409,
          request.url,
        );
      }

      let bytes: Uint8Array;
      try {
        bytes = await readBoundedBytes(response, expectedLength, request.principal, fetchSignal);
      } catch (error) {
        if (error instanceof AssetTransportError && error.code === "size_limit_exceeded") {
          throw new AssetTransportError(
            "range_length_mismatch",
            `Byte-range response exceeded expected ${expectedLength} bytes`,
            409,
            request.url,
          );
        }
        throw error;
      }
      if (bytes.byteLength !== expectedLength) {
        throw new AssetTransportError(
          "range_length_mismatch",
          `Byte-range returned ${bytes.byteLength} bytes, expected ${expectedLength}`,
          409,
          request.url,
        );
      }

      if (request.integrity.kind === "chunk-sha256") {
        const actualChunkSha256 = await computeSha256Hex(bytes);
        assertAssetAuthorizationCurrent(request.principal, fetchSignal);
        if (actualChunkSha256 !== request.integrity.sha256) {
          throw new AssetTransportError(
            "content_digest_mismatch",
            "Byte-range chunk SHA-256 verification failed",
            409,
            request.url,
          );
        }
      }

      assertAssetAuthorizationCurrent(request.principal, fetchSignal);
      return {
        kind: "byte-range",
        transport: transport.kind,
        status: 206,
        bytes,
        start: parsedRange.start,
        end: parsedRange.end,
        totalBytes: parsedRange.totalBytes,
      };
    },
  );
}

export async function executeAssetRead(
  request: FullOriginalReadRequest,
): Promise<FullOriginalReadResult>;
export async function executeAssetRead(
  request: ConditionalReadRequest,
): Promise<ConditionalReadResult>;
export async function executeAssetRead(
  request: LodManifestReadRequest,
): Promise<LodManifestReadResult>;
export async function executeAssetRead(request: ByteRangeReadRequest): Promise<ByteRangeReadResult>;
export async function executeAssetRead(request: AssetReadRequest): Promise<AssetReadResult>;
export async function executeAssetRead(request: AssetReadRequest): Promise<AssetReadResult> {
  switch (request.kind) {
    case "full-original":
      return executeFullOriginalRead(request);
    case "conditional-read":
      return executeConditionalRead(request);
    case "lod-manifest":
      return executeLodManifestRead(request);
    case "byte-range":
      return executeByteRangeRead(request);
    default: {
      const exhaustive: never = request;
      throw new AssetTransportError(
        "invalid_url",
        `Unsupported asset read kind: ${String(exhaustive)}`,
        400,
      );
    }
  }
}

export async function fetchAssetBlobWithTransport(
  url: string,
  options: {
    readonly principal: AssetAuthorizationPrincipal;
    readonly signal?: AbortSignal;
    readonly credentials?: RequestCredentials;
    readonly cache?: RequestCache;
    readonly headers?: Record<string, string>;
    readonly fetchImpl?: AssetTransportFetch;
  },
): Promise<{ readonly blob: Blob; readonly transport: AssetTransportKind }> {
  assertAssetAuthorizationCurrent(options.principal, options.signal);
  const transport = resolveAssetTransport(url, { fetchImpl: options.fetchImpl });
  return withAuthorizedTransportFetch(
    transport,
    {
      principal: options.principal,
      signal: options.signal,
      headers: options.headers,
      credentials: options.credentials,
      cache: options.cache,
    },
    async (response, fetchSignal) => {
      if (!response.ok) {
        throw new AssetTransportError(
          "unexpected_status",
          `Asset blob fetch failed with HTTP ${response.status}`,
          response.status,
          url,
        );
      }
      let blob: Blob;
      if (response.body && typeof response.body.getReader === "function") {
        const bytes = await readBoundedBytes(
          response,
          ASSET_TRANSPORT_MAX_FULL_ORIGINAL_BYTES,
          options.principal,
          fetchSignal,
        );
        const copy = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copy).set(bytes);
        blob = new Blob([copy], {
          type: response.headers.get("Content-Type") || "application/octet-stream",
        });
      } else {
        blob = await response.blob();
      }
      assertAssetAuthorizationCurrent(options.principal, fetchSignal);
      return { blob, transport: transport.kind };
    },
  );
}

export function resetAssetTransportForTests(): void {
  const error = createRevokedError("Asset transport reset");
  for (const record of [...inflightReads]) {
    inflightReads.delete(record);
    record.controller.abort(error);
  }
  activeOwnerKey = "";
  activeSessionId = "";
  principalInitialized = false;
  authorizationGeneration = 1;
  rootHandleRevision = 0;
  activeDesktopCapability = null;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(AUTH_GENERATION_STORAGE_KEY);
      localStorage.removeItem(AUTH_PRINCIPAL_STORAGE_KEY);
    }
  } catch {
    return;
  }
}
