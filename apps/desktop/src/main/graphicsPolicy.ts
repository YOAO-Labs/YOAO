import fs from "node:fs";
import path from "node:path";
import type { DesktopGraphicsMode, DesktopGraphicsProfile } from "../shared/ipc.js";
import { isAuthorizedSender } from "./security.js";

export const MAX_CONSECUTIVE_GPU_CRASHES = 2;
export const PLUGIN_SANDBOX_PATH = "/plugin-sandbox.html";
export const PLUGIN_SANDBOX_STYLE_HASH = "sha256-OJXNRfrzs2RDBIz1QEGDe9hRWW6u+YUXGoCPw/Qoqyo=";
export const PLUGIN_SANDBOX_SCRIPT_HASH = "sha256-Am48U3KFjYihMhn7d4oX5vz1ZpkdnTXk+x2BXN8qMF4=";

const LOCAL_EXPOSED_HEADERS =
  "Content-Length, Content-Range, ETag, X-Original-Owner-Kind, X-Original-Content-Id, X-Content-SHA256, X-Original-Size-Bytes, X-Original-Version-Token, X-Yoao-Asset-Transport";

export interface ChromiumSwitchPair {
  readonly name: string;
  readonly value?: string;
}

export function expectedHardwareBackend(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "metal-videotoolbox";
  if (platform === "win32") return "d3d11-mediafoundation";
  if (platform === "linux") return "vulkan-vaapi";
  return "software";
}

export function getVerifiedChromiumSwitches(
  platform: NodeJS.Platform,
  mode: DesktopGraphicsMode,
): ChromiumSwitchPair[] {
  if (mode === "conservative") {
    return [
      { name: "disable-gpu-compositing" },
      { name: "disable-accelerated-video-decode" },
      { name: "use-angle", value: "swiftshader" },
    ];
  }
  if (platform === "darwin") {
    return [
      { name: "use-angle", value: "metal" },
      { name: "enable-features", value: "Metal,VideoToolboxVideoDecoder" },
    ];
  }
  if (platform === "win32") {
    return [
      { name: "use-angle", value: "d3d11" },
      { name: "enable-features", value: "D3D11VideoDecoder,MediaFoundationVideoDecoder" },
    ];
  }
  if (platform === "linux") {
    return [
      { name: "use-angle", value: "gl" },
      { name: "enable-features", value: "Vulkan,VaapiVideoDecodeLinuxGL" },
      { name: "enable-unsafe-webgpu" },
    ];
  }
  return [];
}

function setHeaderCaseInsensitive(
  headers: Record<string, string[]>,
  targetName: string,
  value: string,
): void {
  const lower = targetName.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      delete headers[key];
    }
  }
  headers[targetName] = [value];
}

export function isPluginSandboxUrl(requestUrl: string, authorizedOrigin: string): boolean {
  if (!isAuthorizedSender(requestUrl, authorizedOrigin)) {
    return false;
  }
  try {
    const parsed = new URL(requestUrl);
    return parsed.pathname === PLUGIN_SANDBOX_PATH && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

export function buildPluginSandboxCsp(): string {
  return [
    "default-src 'none'",
    `script-src '${PLUGIN_SANDBOX_SCRIPT_HASH}' blob:`,
    "worker-src blob:",
    "child-src blob:",
    `style-src '${PLUGIN_SANDBOX_STYLE_HASH}'`,
    "img-src 'none'",
    "media-src 'none'",
    "connect-src 'none'",
    "font-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

export function buildLocalWindowCsp(authorizedOrigin: string): string {
  const wsOrigin = authorizedOrigin.replace(/^http:/i, "ws:");
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' ${authorizedOrigin}`,
    `style-src 'self' 'unsafe-inline' ${authorizedOrigin}`,
    `img-src 'self' ${authorizedOrigin} yoao-asset: blob: data:`,
    `media-src 'self' ${authorizedOrigin} yoao-asset: blob: data:`,
    `connect-src 'self' ${authorizedOrigin} ${wsOrigin} yoao-asset: blob: data:`,
    `frame-src 'self' ${authorizedOrigin}`,
    `worker-src 'self' ${authorizedOrigin} blob:`,
    `font-src 'self' ${authorizedOrigin} data:`,
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function buildLocalWindowSecurityHeaders(
  existingHeaders: Record<string, string[]> | undefined,
  requestUrl: string,
  authorizedOrigin: string,
): Record<string, string[]> | null {
  if (!isAuthorizedSender(requestUrl, authorizedOrigin)) {
    return null;
  }
  const next: Record<string, string[]> = {};
  if (existingHeaders) {
    for (const [key, value] of Object.entries(existingHeaders)) {
      next[key] = [...value];
    }
  }
  if (isPluginSandboxUrl(requestUrl, authorizedOrigin)) {
    setHeaderCaseInsensitive(next, "Cross-Origin-Embedder-Policy", "require-corp");
    setHeaderCaseInsensitive(next, "Cross-Origin-Resource-Policy", "same-origin");
    setHeaderCaseInsensitive(next, "Referrer-Policy", "no-referrer");
    setHeaderCaseInsensitive(next, "X-Content-Type-Options", "nosniff");
    setHeaderCaseInsensitive(next, "Content-Security-Policy", buildPluginSandboxCsp());
    return next;
  }
  setHeaderCaseInsensitive(next, "Cross-Origin-Opener-Policy", "same-origin");
  setHeaderCaseInsensitive(next, "Cross-Origin-Embedder-Policy", "require-corp");
  setHeaderCaseInsensitive(next, "Cross-Origin-Resource-Policy", "same-origin");
  setHeaderCaseInsensitive(next, "Access-Control-Expose-Headers", LOCAL_EXPOSED_HEADERS);
  setHeaderCaseInsensitive(next, "Content-Security-Policy", buildLocalWindowCsp(authorizedOrigin));
  return next;
}

export interface GpuCrashTransitionResult {
  readonly profile: DesktopGraphicsProfile;
  readonly switchedToConservative: boolean;
  readonly shouldRelaunchConservative: boolean;
}

export class GpuProfileStore {
  private readonly filePath: string;
  private readonly platform: NodeJS.Platform;
  private readonly maxConsecutiveCrashes: number;
  private readonly now: () => string;
  private state: DesktopGraphicsProfile;

  constructor(options: {
    stateDir: string;
    platform?: NodeJS.Platform;
    maxConsecutiveCrashes?: number;
    now?: () => string;
  }) {
    this.filePath = path.join(options.stateDir, "graphics-profile.json");
    this.platform = options.platform ?? process.platform;
    this.maxConsecutiveCrashes = options.maxConsecutiveCrashes ?? MAX_CONSECUTIVE_GPU_CRASHES;
    this.now = options.now ?? (() => new Date().toISOString());
    this.state = this.loadOrDefault();
  }

  private defaultState(): DesktopGraphicsProfile {
    return {
      mode: "hardware",
      consecutiveCrashes: 0,
      lastCrashAt: null,
      lastCrashReason: null,
      platform: this.platform,
      hardwareBackend: expectedHardwareBackend(this.platform),
      switches: getVerifiedChromiumSwitches(this.platform, "hardware").map((s) =>
        s.value ? `--${s.name}=${s.value}` : `--${s.name}`,
      ),
      updatedAt: this.now(),
    };
  }

  private loadOrDefault(): DesktopGraphicsProfile {
    try {
      const raw = JSON.parse(
        fs.readFileSync(this.filePath, "utf8"),
      ) as Partial<DesktopGraphicsProfile>;
      const mode: DesktopGraphicsMode = raw.mode === "conservative" ? "conservative" : "hardware";
      const consecutiveCrashes =
        typeof raw.consecutiveCrashes === "number" &&
        Number.isInteger(raw.consecutiveCrashes) &&
        raw.consecutiveCrashes >= 0
          ? raw.consecutiveCrashes
          : 0;
      return {
        mode,
        consecutiveCrashes,
        lastCrashAt: typeof raw.lastCrashAt === "string" ? raw.lastCrashAt : null,
        lastCrashReason: typeof raw.lastCrashReason === "string" ? raw.lastCrashReason : null,
        platform: this.platform,
        hardwareBackend: expectedHardwareBackend(this.platform),
        switches: getVerifiedChromiumSwitches(this.platform, mode).map((s) =>
          s.value ? `--${s.name}=${s.value}` : `--${s.name}`,
        ),
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : this.now(),
      };
    } catch {
      return this.defaultState();
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }

  getProfile(): DesktopGraphicsProfile {
    return { ...this.state, switches: [...this.state.switches] };
  }

  getSwitches(): ChromiumSwitchPair[] {
    return getVerifiedChromiumSwitches(this.platform, this.state.mode);
  }

  recordGpuProcessGone(reason: string): GpuCrashTransitionResult {
    if (reason === "clean-exit") {
      return {
        profile: this.getProfile(),
        switchedToConservative: false,
        shouldRelaunchConservative: false,
      };
    }
    const nextCrashes = this.state.consecutiveCrashes + 1;
    const wasHardware = this.state.mode === "hardware";
    const switchedToConservative = wasHardware && nextCrashes >= this.maxConsecutiveCrashes;
    const nextMode: DesktopGraphicsMode = switchedToConservative ? "conservative" : this.state.mode;
    this.state = {
      ...this.state,
      mode: nextMode,
      consecutiveCrashes: nextCrashes,
      lastCrashAt: this.now(),
      lastCrashReason: reason,
      switches: getVerifiedChromiumSwitches(this.platform, nextMode).map((s) =>
        s.value ? `--${s.name}=${s.value}` : `--${s.name}`,
      ),
      updatedAt: this.now(),
    };
    this.persist();
    return {
      profile: this.getProfile(),
      switchedToConservative,
      shouldRelaunchConservative: switchedToConservative,
    };
  }

  markHealthy(): DesktopGraphicsProfile {
    if (this.state.consecutiveCrashes === 0) {
      return this.getProfile();
    }
    this.state = {
      ...this.state,
      consecutiveCrashes: 0,
      updatedAt: this.now(),
    };
    this.persist();
    return this.getProfile();
  }

  resetToHardware(): DesktopGraphicsProfile {
    this.state = this.defaultState();
    this.persist();
    return this.getProfile();
  }
}
