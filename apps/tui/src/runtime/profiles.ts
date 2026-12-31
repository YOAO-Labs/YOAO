import { plain, serverAddress, type Credential, type Identity, type Method } from "./session.ts";

export interface Profile {
  id: string;
  alias: string;
  url: string;
  account: string;
  actorId: string;
  method: Method;
  saved: boolean;
  lastJobId?: string;
}

type Vault = {
  available(): Promise<boolean>;
  read(id: string): Promise<string | null>;
  write(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
};
type Preferences = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

const recordKey = "connections";

export class Profiles {
  private storage: Preferences;
  private vault: Vault;
  private selected?: string;
  private pending = Promise.resolve();
  items: Profile[] = [];
  secure = false;

  constructor(storage: Preferences, vault: Vault) {
    this.storage = storage;
    this.vault = vault;
  }

  async load() {
    this.secure = await this.vault.available();
    const raw = await this.storage.getItem(recordKey);
    if (!raw) return;
    const { items, selected } = JSON.parse(raw);
    this.items = items.map((p: Profile) => ({
      id: p.id,
      alias: plain(p.alias),
      url: serverAddress(p.url),
      actorId: p.actorId,
      account: plain(p.account),
      method: p.method,
      saved: p.saved,
      lastJobId: p.lastJobId,
    }));
    this.selected = selected;
  }

  startup(env: Record<string, string | undefined>) {
    const address = env.YOAO_BASE_URL?.trim();
    const key = env.YOAO_API_KEY?.trim();
    if (address) {
      const url = serverAddress(address);
      return key ? { kind: "environment" as const, url, key } : { kind: "manual" as const, url };
    }
    if (key)
      return { kind: "manual" as const, url: "", note: "缺少 YOAO_BASE_URL，未使用环境密钥" };
    const profile =
      this.items.find((item) => item.id === this.selected) ??
      (this.items.length === 1 ? this.items[0] : undefined);
    if (profile) return { kind: "profile" as const, profile };
    if (this.items.length) return { kind: "list" as const };
    return { kind: "manual" as const, url: "http://localhost:8000" };
  }

  async restore(profile: Profile): Promise<Credential | null> {
    await this.pending;
    if (!profile.saved || !this.secure) return null;
    const value = await this.vault.read(profile.id);
    if (!value) return null;
    let saved;
    try {
      saved = JSON.parse(value);
    } catch {
      throw new Error("无法读取密钥环会话，请重新登录");
    }
    const { url, actorId, method, token } = saved;
    if (url !== profile.url || actorId !== profile.actorId || method !== profile.method || !token) {
      throw new Error("保存的会话与目标账号不匹配，请重新登录");
    }
    return { method, token };
  }

  private enqueue(change: () => Promise<void>) {
    this.pending = this.pending.then(change, change);
    return this.pending;
  }

  private async commit(items: Profile[], selected?: string) {
    await this.storage.setItem(recordKey, JSON.stringify({ items, selected }));
    this.items = items;
    this.selected = selected;
  }

  async remember(
    url: string,
    alias: string,
    actor: Identity,
    method: Method,
    credential?: Credential,
  ) {
    const existing = this.items.find(
      (p) => p.url === url && p.actorId === actor.id && p.method === method,
    );
    const id = existing?.id ?? crypto.randomUUID();
    const profile: Profile = {
      id,
      alias: plain(alias.trim()),
      url,
      account: actor.name,
      actorId: actor.id,
      method,
      saved: !!credential,
      lastJobId: existing?.lastJobId,
    };
    await this.enqueue(async () => {
      if (credential)
        await this.vault.write(id, JSON.stringify({ ...credential, url, actorId: actor.id }));
      else if (existing?.saved) await this.vault.remove(id);
      try {
        await this.commit([profile, ...this.items.filter((p) => p.id !== id)], id);
      } catch (error) {
        if (credential) await this.vault.remove(id);
        throw error;
      }
    });
    return profile;
  }

  rememberJob(id: string, lastJobId: string) {
    return this.enqueue(() =>
      this.commit(
        this.items.map((item) => (item.id === id ? { ...item, lastJobId } : item)),
        this.selected,
      ),
    );
  }

  renew(profile: Profile, credential: Credential) {
    return this.enqueue(async () => {
      if (this.items.some((item) => item.id === profile.id && item.saved)) {
        await this.vault.write(
          profile.id,
          JSON.stringify({ ...credential, url: profile.url, actorId: profile.actorId }),
        );
      }
    });
  }

  change(profile: Profile, operation: "logout" | "remove" | "rename", alias = "") {
    return this.enqueue(async () => {
      if (profile.saved && operation !== "rename") await this.vault.remove(profile.id);
      const items = this.items.flatMap((item) => {
        if (item.id !== profile.id) return [item];
        if (operation === "remove") return [];
        return [
          operation === "rename"
            ? { ...item, alias: plain(alias.trim()) }
            : { ...item, saved: false },
        ];
      });
      await this.commit(
        items,
        operation === "remove" && this.selected === profile.id ? undefined : this.selected,
      );
    });
  }
}
