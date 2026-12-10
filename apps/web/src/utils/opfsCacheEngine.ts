export type OpfsCacheNamespace = "image-tiles-v1" | "video-chunks-v1" | "pcd-decoded-v1";

export interface OpfsCacheEntryMeta {
  namespace: OpfsCacheNamespace;
  key: string;
  fileName: string;
  bytes: number;
  lastAccessMs: number;
}

export interface OpfsCacheStats {
  backend: "opfs" | "memory";
  totalBytes: number;
  maxBytes: number;
  entryCount: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface OpfsBinaryStoreBackend {
  readFile(namespace: OpfsCacheNamespace, fileName: string): Uint8Array | null;
  writeFile(namespace: OpfsCacheNamespace, fileName: string, data: Uint8Array): void;
  deleteFile(namespace: OpfsCacheNamespace, fileName: string): void;
  clearNamespace(namespace: OpfsCacheNamespace): void;
  readIndex(): OpfsCacheEntryMeta[];
  writeIndex(entries: OpfsCacheEntryMeta[]): void;
}

export const OPFS_CACHE_NAMESPACES: readonly OpfsCacheNamespace[] = [
  "image-tiles-v1",
  "video-chunks-v1",
  "pcd-decoded-v1",
];

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MIN_QUOTA_BYTES = 64 * 1024 * 1024;

export function computeOpfsQuotaBytes(storageQuota?: number | null): number {
  if (typeof storageQuota !== "number" || !Number.isFinite(storageQuota) || storageQuota <= 0) {
    return 256 * 1024 * 1024;
  }
  return Math.max(MIN_QUOTA_BYTES, Math.min(DEFAULT_MAX_BYTES, Math.floor(storageQuota * 0.2)));
}

export function hashCacheFileName(namespace: OpfsCacheNamespace, key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const input = `${namespace}\0${key}`;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}_${input.length.toString(16)}.bin`;
}

function compositeKey(namespace: OpfsCacheNamespace, key: string): string {
  return `${namespace}\0${key}`;
}

export class OpfsCacheEngine {
  private readonly entries = new Map<string, OpfsCacheEntryMeta>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(
    private readonly backend: OpfsBinaryStoreBackend,
    private maxBytes: number,
    private readonly kind: "opfs" | "memory",
    private readonly now: () => number = () => Date.now(),
  ) {
    for (const meta of backend.readIndex()) {
      if (!meta || typeof meta.key !== "string" || typeof meta.bytes !== "number") continue;
      if (meta.bytes < 0) continue;
      const id = compositeKey(meta.namespace, meta.key);
      this.entries.set(id, meta);
      this.totalBytes += meta.bytes;
    }
    this.evictToBudget(0);
  }

  setMaxBytes(maxBytes: number): void {
    this.maxBytes = Math.max(1024, Math.floor(maxBytes));
    this.evictToBudget(0);
  }

  get(namespace: OpfsCacheNamespace, key: string): Uint8Array | null {
    const id = compositeKey(namespace, key);
    const meta = this.entries.get(id);
    if (!meta) {
      this.misses += 1;
      return null;
    }
    const bytes = this.backend.readFile(namespace, meta.fileName);
    if (!bytes) {
      this.entries.delete(id);
      this.totalBytes = Math.max(0, this.totalBytes - meta.bytes);
      this.persistIndex();
      this.misses += 1;
      return null;
    }
    meta.lastAccessMs = this.now();
    this.entries.delete(id);
    this.entries.set(id, meta);
    this.hits += 1;
    return bytes;
  }

  put(namespace: OpfsCacheNamespace, key: string, data: Uint8Array): boolean {
    const size = data.byteLength;
    if (size === 0 || size > this.maxBytes) return false;
    const id = compositeKey(namespace, key);
    const existing = this.entries.get(id);
    if (existing) {
      this.entries.delete(id);
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
      this.backend.deleteFile(namespace, existing.fileName);
    }
    this.evictToBudget(size);
    if (this.totalBytes + size > this.maxBytes) return false;

    const fileName = hashCacheFileName(namespace, key);
    this.backend.writeFile(namespace, fileName, data);
    this.entries.set(id, {
      namespace,
      key,
      fileName,
      bytes: size,
      lastAccessMs: this.now(),
    });
    this.totalBytes += size;
    this.persistIndex();
    return true;
  }

  delete(namespace: OpfsCacheNamespace, key: string): boolean {
    const id = compositeKey(namespace, key);
    const existing = this.entries.get(id);
    if (!existing) return false;
    this.entries.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    this.backend.deleteFile(namespace, existing.fileName);
    this.persistIndex();
    return true;
  }

  clear(namespace?: OpfsCacheNamespace): void {
    if (!namespace) {
      this.entries.clear();
      this.totalBytes = 0;
      for (const ns of OPFS_CACHE_NAMESPACES) this.backend.clearNamespace(ns);
      this.persistIndex();
      return;
    }
    for (const [id, meta] of [...this.entries.entries()]) {
      if (meta.namespace !== namespace) continue;
      this.entries.delete(id);
      this.totalBytes = Math.max(0, this.totalBytes - meta.bytes);
    }
    this.backend.clearNamespace(namespace);
    this.persistIndex();
  }

  stats(): OpfsCacheStats {
    return {
      backend: this.kind,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes,
      entryCount: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }

  private evictToBudget(incomingBytes: number): void {
    if (this.totalBytes + incomingBytes <= this.maxBytes) return;
    let evicted = false;
    for (const [id, meta] of [...this.entries.entries()]) {
      if (this.totalBytes + incomingBytes <= this.maxBytes) break;
      this.entries.delete(id);
      this.totalBytes = Math.max(0, this.totalBytes - meta.bytes);
      this.backend.deleteFile(meta.namespace, meta.fileName);
      this.evictions += 1;
      evicted = true;
    }
    if (evicted) this.persistIndex();
  }

  private persistIndex(): void {
    this.backend.writeIndex([...this.entries.values()]);
  }
}

export function createMemoryOpfsBackend(): OpfsBinaryStoreBackend {
  const files = new Map<string, Uint8Array>();
  let index: OpfsCacheEntryMeta[] = [];
  const fileKey = (namespace: OpfsCacheNamespace, fileName: string) => `${namespace}/${fileName}`;
  return {
    readFile(namespace, fileName) {
      const stored = files.get(fileKey(namespace, fileName));
      return stored ? stored.slice() : null;
    },
    writeFile(namespace, fileName, data) {
      files.set(fileKey(namespace, fileName), data.slice());
    },
    deleteFile(namespace, fileName) {
      files.delete(fileKey(namespace, fileName));
    },
    clearNamespace(namespace) {
      const prefix = `${namespace}/`;
      for (const k of [...files.keys()]) {
        if (k.startsWith(prefix)) files.delete(k);
      }
    },
    readIndex() {
      return index.map((item) => ({ ...item }));
    },
    writeIndex(entries) {
      index = entries.map((item) => ({ ...item }));
    },
  };
}
