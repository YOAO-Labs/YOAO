import crypto from "node:crypto";
import path from "node:path";
import type { FolderGrantActionResult, OpaqueFolderGrant } from "../shared/ipc.js";
import { defaultHostCommandRunner, type HostCommandRunner } from "./hostBridge.js";
import { redactSensitiveText, validateOptionalLabel, validateRootHandle } from "./security.js";

export type DirectoryPicker = (title: string) => Promise<string | null>;

interface RawGrantRecord {
  root_handle?: unknown;
  grant_revision?: unknown;
  status?: unknown;
  label?: unknown;
}

function toOpaqueGrant(raw: RawGrantRecord): OpaqueFolderGrant {
  return {
    rootHandle: validateRootHandle(raw.root_handle),
    grantRevision: Number(raw.grant_revision ?? 0),
    status: typeof raw.status === "string" ? raw.status : "unknown",
    label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : null,
  };
}

function defaultHandleFromFolder(selectedPath: string): string {
  const base = path
    .basename(selectedPath)
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
  const suffix = crypto.randomBytes(4).toString("hex");
  return base && /^[a-zA-Z0-9]/.test(base) ? `${base}_${suffix}` : `folder_${suffix}`;
}

export interface FolderGrantBridgeOptions {
  hostBinary: string;
  stateDir: string;
  pickDirectory: DirectoryPicker;
  runner?: HostCommandRunner;
  onDialogStateChange?: (open: boolean) => void;
}

export class FolderGrantBridge {
  private readonly options: FolderGrantBridgeOptions;
  private readonly runner: HostCommandRunner;

  constructor(options: FolderGrantBridgeOptions) {
    this.options = options;
    this.runner = options.runner ?? defaultHostCommandRunner;
  }

  private async pickWithGuard(title: string): Promise<string | null> {
    this.options.onDialogStateChange?.(true);
    try {
      return await this.options.pickDirectory(title);
    } finally {
      this.options.onDialogStateChange?.(false);
    }
  }

  async pickAndGrant(opts?: {
    handle?: unknown;
    label?: unknown;
  }): Promise<FolderGrantActionResult> {
    const explicitHandle =
      opts?.handle !== undefined && opts?.handle !== null && opts?.handle !== ""
        ? validateRootHandle(opts.handle)
        : null;
    const explicitLabel = validateOptionalLabel(opts?.label);

    const selectedPath = await this.pickWithGuard("选择要授权给 YOAO 的本机文件夹");
    if (!selectedPath) {
      return { ok: true, cancelled: true, grant: null };
    }

    const handle = explicitHandle ?? defaultHandleFromFolder(selectedPath);
    const label = explicitLabel ?? (path.basename(selectedPath).slice(0, 120) || handle);
    const args = [
      "--state-dir",
      this.options.stateDir,
      "grants",
      "grant",
      "--handle",
      handle,
      "--path",
      selectedPath,
      "--label",
      label,
    ];
    try {
      const { stdout } = await this.runner(this.options.hostBinary, args, {
        timeoutMs: 15_000,
      });
      const parsed = JSON.parse(stdout) as RawGrantRecord;
      return { ok: true, cancelled: false, grant: toOpaqueGrant(parsed) };
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        grant: null,
        error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async relocate(rawHandle: unknown): Promise<FolderGrantActionResult> {
    const handle = validateRootHandle(rawHandle);
    const selectedPath = await this.pickWithGuard("重新定位已授权的本机文件夹");
    if (!selectedPath) {
      return { ok: true, cancelled: true, grant: null };
    }
    const args = [
      "--state-dir",
      this.options.stateDir,
      "grants",
      "relocate",
      "--handle",
      handle,
      "--path",
      selectedPath,
    ];
    try {
      const { stdout } = await this.runner(this.options.hostBinary, args, {
        timeoutMs: 15_000,
      });
      const parsed = JSON.parse(stdout) as RawGrantRecord;
      return { ok: true, cancelled: false, grant: toOpaqueGrant(parsed) };
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        grant: null,
        error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async revoke(rawHandle: unknown): Promise<FolderGrantActionResult> {
    const handle = validateRootHandle(rawHandle);
    const args = ["--state-dir", this.options.stateDir, "grants", "revoke", "--handle", handle];
    try {
      const { stdout } = await this.runner(this.options.hostBinary, args, {
        timeoutMs: 15_000,
      });
      const parsed = JSON.parse(stdout) as RawGrantRecord;
      return { ok: true, cancelled: false, grant: toOpaqueGrant(parsed) };
    } catch (err) {
      return {
        ok: false,
        cancelled: false,
        grant: null,
        error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async list(): Promise<OpaqueFolderGrant[]> {
    const args = ["--state-dir", this.options.stateDir, "grants", "list"];
    const { stdout } = await this.runner(this.options.hostBinary, args, {
      timeoutMs: 15_000,
    });
    const parsed = JSON.parse(stdout) as RawGrantRecord[] | { grants?: RawGrantRecord[] };
    const items = Array.isArray(parsed) ? parsed : (parsed.grants ?? []);
    return items.map(toOpaqueGrant);
  }
}
