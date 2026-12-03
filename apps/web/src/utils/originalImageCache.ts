import {
  describeOriginal,
  isOriginalOwnerCurrent,
  originalResourcePath,
  promoteOriginalRead,
  readOriginal,
  readTaskOriginalImage,
  type OriginalIdentity,
  type OriginalOwner,
  type OriginalResource,
} from "@/api/originals";
import { useAuthStore } from "@/stores/authStore";

const PREFETCH_BYTES = 64 * 1024 * 1024;
const READY_ENTRIES = 2;
type Download = { identity: OriginalIdentity; blob: Blob };
type Priority = "active" | "prefetch";
interface Options {
  owner: OriginalOwner;
  signal: AbortSignal;
  priority?: Priority;
}
interface Entry {
  owner: OriginalOwner;
  controller: AbortController;
  consumers: Set<symbol>;
  priority: Priority;
  identity?: OriginalIdentity;
  pending: Promise<Download | null>;
  ready: Download | null;
}
const entries = new Map<string, Entry>();

function aborted() {
  return new DOMException("Image owner retired", "AbortError");
}
function retire(key: string, entry: Entry) {
  if (entries.get(key) === entry) entries.delete(key);
  entry.controller.abort();
  entry.ready = null;
}
const unsubscribe = useAuthStore.subscribe(() => {
  for (const [key, entry] of entries) if (!isOriginalOwnerCurrent(entry.owner)) retire(key, entry);
});
import.meta.hot?.dispose(() => {
  unsubscribe();
  for (const [key, entry] of entries) retire(key, entry);
});

function trim() {
  let count = 0,
    bytes = 0;
  for (const [key, entry] of [...entries].reverse()) {
    if (!entry.ready) continue;
    count += 1;
    bytes += entry.ready.blob.size;
    if (count > READY_ENTRIES || bytes > PREFETCH_BYTES) entries.delete(key);
  }
}

function sameBinding(a: OriginalIdentity, b: OriginalIdentity): boolean {
  return (
    a.download_path === b.download_path &&
    a.owner_kind === b.owner_kind &&
    a.size_bytes === b.size_bytes &&
    a.media_type === b.media_type
  );
}

function startEntry(
  key: string,
  resource: OriginalResource,
  { owner, priority = "active" }: Options,
  identity?: OriginalIdentity,
): Entry {
  const controller = new AbortController();
  const signal = controller.signal;
  const entry: Entry = {
    owner,
    controller,
    consumers: new Set(),
    priority,
    identity,
    ready: null,
    pending: null!,
  };
  entries.set(key, entry);
  async function load(): Promise<Download | null> {
    if (!identity && priority === "active" && resource.kind === "task") {
      return readTaskOriginalImage(resource, { owner, signal, priority });
    }
    entry.identity = identity ?? (await describeOriginal(resource, { owner, signal }));
    if (priority === "prefetch" && entry.identity.size_bytes > PREFETCH_BYTES) return null;
    return readOriginal(resource, {
      owner,
      signal,
      priority: entry.priority,
      identity: entry.identity,
    });
  }
  entry.pending = load()
    .then((download) => {
      if (signal.aborted || !isOriginalOwnerCurrent(owner)) throw aborted();
      if (entries.get(key) === entry) {
        if (download && download.blob.size <= PREFETCH_BYTES) {
          entry.identity = download.identity;
          entry.ready = download;
          entries.delete(key);
          entries.set(key, entry);
          trim();
        } else entries.delete(key);
      }
      return download;
    })
    .catch((error) => {
      retire(key, entry);
      throw error;
    });
  return entry;
}

function consume(
  key: string,
  entry: Entry,
  { owner, signal, priority = "active" }: Options,
): Promise<Download | null> {
  const current = () => !signal.aborted && isOriginalOwnerCurrent(owner);
  if (!current()) throw aborted();
  if (entry.ready) {
    entries.delete(key);
    entries.set(key, entry);
    return Promise.resolve(entry.ready);
  }
  if (priority === "active") {
    entry.priority = "active";
    promoteOriginalRead(entry.controller.signal);
  }
  const consumer = Symbol();
  entry.consumers.add(consumer);
  return new Promise((resolve, reject) => {
    let settled = false;
    const release = () => {
      signal.removeEventListener("abort", abort);
      entry.consumers.delete(consumer);
      if (!entry.ready && entry.consumers.size === 0) retire(key, entry);
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      release();
      reject(aborted());
    };
    signal.addEventListener("abort", abort, { once: true });
    void entry.pending.then(
      (download) => {
        if (settled) return;
        settled = true;
        release();
        if (current()) resolve(download);
        else reject(aborted());
      },
      (error) => {
        if (settled) return;
        settled = true;
        release();
        reject(current() ? error : aborted());
      },
    );
    if (!current()) abort();
  });
}

export async function readOriginalImage(
  resource: OriginalResource,
  options: Options,
): Promise<Download | null> {
  const { owner, signal, priority } = options;
  const assertCurrent = () => {
    if (signal.aborted || !isOriginalOwnerCurrent(owner)) throw aborted();
  };
  assertCurrent();
  const key = JSON.stringify([owner.userId, owner.sessionId, originalResourcePath(resource)]);
  if (!entries.has(key)) return consume(key, startEntry(key, resource, options), options);

  const identity = await describeOriginal(resource, { owner, signal });
  assertCurrent();
  if (priority === "prefetch" && identity.size_bytes > PREFETCH_BYTES) return null;
  let entry = entries.get(key);
  while (entry && (!entry.identity || sameBinding(entry.identity, identity))) {
    const download = await consume(key, entry, options);
    assertCurrent();
    if (download && sameBinding(download.identity, identity))
      return { identity, blob: download.blob };
    const latest = entries.get(key);
    if (latest === entry) break;
    entry = latest;
  }
  return consume(key, startEntry(key, resource, options, identity), options);
}
