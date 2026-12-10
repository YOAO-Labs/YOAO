import {
  OPFS_CACHE_NAMESPACES,
  OpfsCacheEngine,
  computeOpfsQuotaBytes,
  type OpfsBinaryStoreBackend,
  type OpfsCacheEntryMeta,
  type OpfsCacheNamespace,
  type OpfsCacheStats,
} from "./opfsCacheEngine";

interface SyncAccessHandle {
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

interface SyncFileHandle extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
}

type WorkerRequest =
  | { id: number; op: "get"; namespace: OpfsCacheNamespace; key: string }
  | { id: number; op: "put"; namespace: OpfsCacheNamespace; key: string; buffer: ArrayBuffer }
  | { id: number; op: "delete"; namespace: OpfsCacheNamespace; key: string }
  | { id: number; op: "clear"; namespace?: OpfsCacheNamespace }
  | { id: number; op: "stats" };

type WorkerResponse =
  | { id: number; ok: true; buffer?: ArrayBuffer | null; saved?: boolean; stats?: OpfsCacheStats }
  | { id: number; ok: false; error: string };

const ROOT_DIR = "yoao-media-cache-v1";
const INDEX_FILE = "index.json";

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class OpfsSyncBackend implements OpfsBinaryStoreBackend {
  private readonly handles = new Map<string, SyncAccessHandle>();

  constructor(
    private readonly root: FileSystemDirectoryHandle,
    private readonly nsDirs: Record<OpfsCacheNamespace, FileSystemDirectoryHandle>,
    private readonly indexHandle: SyncAccessHandle,
    private readonly fileCache: Map<string, Uint8Array>,
  ) {}

  readFile(namespace: OpfsCacheNamespace, fileName: string): Uint8Array | null {
    return this.fileCache.get(`${namespace}/${fileName}`) ?? null;
  }

  writeFile(namespace: OpfsCacheNamespace, fileName: string, data: Uint8Array): void {
    this.fileCache.set(`${namespace}/${fileName}`, data);
  }

  deleteFile(namespace: OpfsCacheNamespace, fileName: string): void {
    this.fileCache.delete(`${namespace}/${fileName}`);
    const handle = this.handles.get(`${namespace}/${fileName}`);
    if (handle) {
      try {
        handle.close();
      } catch {
        return;
      }
      this.handles.delete(`${namespace}/${fileName}`);
    }
  }

  clearNamespace(namespace: OpfsCacheNamespace): void {
    const prefix = `${namespace}/`;
    for (const key of [...this.fileCache.keys()]) {
      if (key.startsWith(prefix)) this.fileCache.delete(key);
    }
  }

  readIndex(): OpfsCacheEntryMeta[] {
    try {
      const size = this.indexHandle.getSize();
      if (size <= 0) return [];
      const buf = new Uint8Array(size);
      this.indexHandle.read(buf, { at: 0 });
      const parsed: unknown = JSON.parse(decoder.decode(buf));
      return Array.isArray(parsed) ? (parsed as OpfsCacheEntryMeta[]) : [];
    } catch {
      return [];
    }
  }

  writeIndex(entries: OpfsCacheEntryMeta[]): void {
    try {
      const encoded = encoder.encode(JSON.stringify(entries));
      this.indexHandle.truncate(0);
      this.indexHandle.write(encoded, { at: 0 });
      this.indexHandle.flush();
    } catch {
      return;
    }
  }

  async readDiskFile(namespace: OpfsCacheNamespace, fileName: string): Promise<Uint8Array | null> {
    const dir = this.nsDirs[namespace];
    let handle: SyncAccessHandle | null = null;
    try {
      const fileHandle = (await dir.getFileHandle(fileName, { create: false })) as SyncFileHandle;
      handle = await fileHandle.createSyncAccessHandle();
      const size = handle.getSize();
      if (size <= 0) return null;
      const out = new Uint8Array(size);
      handle.read(out, { at: 0 });
      return out;
    } catch {
      return null;
    } finally {
      try {
        handle?.close();
      } catch {
        void 0;
      }
    }
  }

  async writeDiskFile(
    namespace: OpfsCacheNamespace,
    fileName: string,
    data: Uint8Array,
  ): Promise<boolean> {
    const dir = this.nsDirs[namespace];
    let handle: SyncAccessHandle | null = null;
    try {
      const fileHandle = (await dir.getFileHandle(fileName, { create: true })) as SyncFileHandle;
      handle = await fileHandle.createSyncAccessHandle();
      handle.truncate(0);
      handle.write(data, { at: 0 });
      handle.flush();
      return true;
    } catch {
      return false;
    } finally {
      try {
        handle?.close();
      } catch {
        void 0;
      }
    }
  }

  async removeDiskFile(namespace: OpfsCacheNamespace, fileName: string): Promise<void> {
    try {
      await this.nsDirs[namespace].removeEntry(fileName);
    } catch {
      return;
    }
  }

  async removeNamespaceFiles(namespace: OpfsCacheNamespace): Promise<void> {
    try {
      await this.root.removeEntry(namespace, { recursive: true });
      this.nsDirs[namespace] = await this.root.getDirectoryHandle(namespace, { create: true });
    } catch {
      return;
    }
  }
}

interface InitializedWorkerState {
  engine: OpfsCacheEngine;
  backend: OpfsSyncBackend;
  pendingDeletes: Array<{ namespace: OpfsCacheNamespace; fileName: string }>;
}

let initPromise: Promise<InitializedWorkerState> | null = null;

async function ensureInitialized(): Promise<InitializedWorkerState> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const storageRoot = await navigator.storage.getDirectory();
    const root = await storageRoot.getDirectoryHandle(ROOT_DIR, { create: true });
    const nsDirs = {} as Record<OpfsCacheNamespace, FileSystemDirectoryHandle>;
    for (const ns of OPFS_CACHE_NAMESPACES) {
      nsDirs[ns] = await root.getDirectoryHandle(ns, { create: true });
    }
    const indexFileHandle = (await root.getFileHandle(INDEX_FILE, {
      create: true,
    })) as SyncFileHandle;
    const indexHandle = await indexFileHandle.createSyncAccessHandle();

    let maxBytes = computeOpfsQuotaBytes(null);
    try {
      const estimate = await navigator.storage.estimate();
      maxBytes = computeOpfsQuotaBytes(estimate.quota ?? null);
    } catch {
      void 0;
    }

    const fileCache = new Map<string, Uint8Array>();
    const pendingDeletes: Array<{ namespace: OpfsCacheNamespace; fileName: string }> = [];
    const backend = new OpfsSyncBackend(root, nsDirs, indexHandle, fileCache);
    const trackingBackend: OpfsBinaryStoreBackend = {
      readFile: (ns, file) => backend.readFile(ns, file),
      writeFile: (ns, file, data) => backend.writeFile(ns, file, data),
      deleteFile: (ns, file) => {
        backend.deleteFile(ns, file);
        pendingDeletes.push({ namespace: ns, fileName: file });
      },
      clearNamespace: (ns) => backend.clearNamespace(ns),
      readIndex: () => backend.readIndex(),
      writeIndex: (entries) => backend.writeIndex(entries),
    };
    const engine = new OpfsCacheEngine(trackingBackend, maxBytes, "opfs");
    for (const item of pendingDeletes.splice(0)) {
      await backend.removeDiskFile(item.namespace, item.fileName);
    }
    return { engine, backend, pendingDeletes };
  })();
  return initPromise;
}

let queue: Promise<void> = Promise.resolve();

workerScope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  queue = queue.then(async () => {
    try {
      const { engine, backend, pendingDeletes } = await ensureInitialized();
      if (req.op === "get") {
        const metaList = backend.readIndex();
        const found = metaList.find((m) => m.namespace === req.namespace && m.key === req.key);
        if (!found) {
          const msg: WorkerResponse = { id: req.id, ok: true, buffer: null };
          workerScope.postMessage(msg);
          return;
        }
        const disk = await backend.readDiskFile(req.namespace, found.fileName);
        if (disk) {
          backend.writeFile(req.namespace, found.fileName, disk);
        }
        const result = engine.get(req.namespace, req.key);
        backend.deleteFile(req.namespace, found.fileName);
        if (!result) {
          const msg: WorkerResponse = { id: req.id, ok: true, buffer: null };
          workerScope.postMessage(msg);
          return;
        }
        const copy = result.slice();
        const msg: WorkerResponse = { id: req.id, ok: true, buffer: copy.buffer };
        workerScope.postMessage(msg, [copy.buffer]);
        return;
      }

      if (req.op === "put") {
        const bytes = new Uint8Array(req.buffer);
        const saved = engine.put(req.namespace, req.key, bytes);
        if (saved) {
          const metaList = backend.readIndex();
          const savedMeta = metaList.find(
            (m) => m.namespace === req.namespace && m.key === req.key,
          );
          if (savedMeta) {
            const ok = await backend.writeDiskFile(req.namespace, savedMeta.fileName, bytes);
            backend.deleteFile(req.namespace, savedMeta.fileName);
            if (!ok) {
              engine.delete(req.namespace, req.key);
            }
          }
        }
        for (const item of pendingDeletes.splice(0)) {
          await backend.removeDiskFile(item.namespace, item.fileName);
        }
        const msg: WorkerResponse = { id: req.id, ok: true, saved };
        workerScope.postMessage(msg);
        return;
      }

      if (req.op === "delete") {
        const removed = engine.delete(req.namespace, req.key);
        for (const item of pendingDeletes.splice(0)) {
          await backend.removeDiskFile(item.namespace, item.fileName);
        }
        const msg: WorkerResponse = { id: req.id, ok: true, saved: removed };
        workerScope.postMessage(msg);
        return;
      }

      if (req.op === "clear") {
        engine.clear(req.namespace);
        if (req.namespace) {
          await backend.removeNamespaceFiles(req.namespace);
        } else {
          for (const ns of OPFS_CACHE_NAMESPACES) {
            await backend.removeNamespaceFiles(ns);
          }
        }
        pendingDeletes.length = 0;
        const msg: WorkerResponse = { id: req.id, ok: true };
        workerScope.postMessage(msg);
        return;
      }

      const msg: WorkerResponse = { id: req.id, ok: true, stats: engine.stats() };
      workerScope.postMessage(msg);
    } catch (error) {
      const msg: WorkerResponse = {
        id: req.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      workerScope.postMessage(msg);
    }
  });
};
