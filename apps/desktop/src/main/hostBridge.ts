import { execFile as nodeExecFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import type { DesktopDiagnosticsSnapshot, StartupPhase, StartupState } from "../shared/ipc.js";
import { parseAuthorizedOrigin, redactSensitiveText } from "./security.js";

const execFileAsync = promisify(nodeExecFile);

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type HostCommandRunner = (
  binary: string,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<ExecResult>;

export const defaultHostCommandRunner: HostCommandRunner = async (binary, args, options) => {
  const { stdout, stderr } = await execFileAsync(binary, args, {
    timeout: options.timeoutMs ?? 60_000,
    signal: options.signal,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
};

export class OneTimeBootstrapVault {
  private token: string | null;
  private consumed = false;

  constructor(initialToken: string | null = null) {
    this.token = initialToken && initialToken.trim().length > 0 ? initialToken.trim() : null;
  }

  seed(rawToken: string): void {
    const trimmed = rawToken.trim();
    this.token = trimmed.length > 0 ? trimmed : null;
    this.consumed = false;
  }

  loadFromFile(filePath: string): void {
    this.seed(readFileSync(filePath, "utf8"));
  }

  consumeOnce(): string | null {
    if (this.consumed || !this.token) {
      return null;
    }
    const value = this.token;
    this.token = null;
    this.consumed = true;
    return value;
  }

  isConsumed(): boolean {
    return this.consumed;
  }
}

export interface HostBridgeOptions {
  hostBinary: string;
  planPath?: string;
  configPath?: string;
  pythonBinary?: string;
  hostScriptPath?: string;
  stateDir: string;
  serviceSlot?: string;
  appUrl: string;
  bootstrapTokenFile?: string;
  compact?: boolean;
  runner?: HostCommandRunner;
}

export interface ShutdownResult {
  clean: boolean;
  stoppedOrder: string[];
  leftoverCount: number;
  warning: string | null;
}

function inferFailedComponent(message: string): string {
  const match = message.match(/service\s+"([^"]+)"/i) ?? message.match(/init step\s+"([^"]+)"/i);
  if (match && match[1]) {
    return match[1];
  }
  if (/postgres|database|migrate/i.test(message)) return "postgres";
  if (/redis|valkey|queue/i.test(message)) return "queue";
  if (/rustfs|s3|object-storage/i.test(message)) return "object-storage";
  if (/port busy/i.test(message)) return "port-check";
  if (/lock held|already running/i.test(message)) return "supervisor-lock";
  return "yoao-host";
}

export class HostRuntimeController {
  private readonly options: HostBridgeOptions;
  private readonly runner: HostCommandRunner;
  private readonly authorizedOrigin: string;
  private readonly listeners = new Set<(state: StartupState) => void>();
  private readonly vault = new OneTimeBootstrapVault();
  private state: StartupState;
  private activeAbort: AbortController | null = null;

  constructor(options: HostBridgeOptions) {
    this.options = options;
    this.runner = options.runner ?? defaultHostCommandRunner;
    this.authorizedOrigin = parseAuthorizedOrigin(options.appUrl);
    this.state = {
      phase: "idle",
      detail: "等待启动本机服务",
      failedComponent: null,
      errorMessage: null,
      canRetry: true,
      appOrigin: this.authorizedOrigin,
    };
  }

  getAuthorizedOrigin(): string {
    return this.authorizedOrigin;
  }

  getState(): StartupState {
    return { ...this.state };
  }

  getBootstrapVault(): OneTimeBootstrapVault {
    return this.vault;
  }

  subscribe(listener: (state: StartupState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(
    phase: StartupPhase,
    detail: string,
    extra: Partial<Pick<StartupState, "failedComponent" | "errorMessage" | "canRetry">> = {},
  ): StartupState {
    this.state = {
      phase,
      detail,
      failedComponent: extra.failedComponent ?? null,
      errorMessage: extra.errorMessage ? redactSensitiveText(extra.errorMessage) : null,
      canRetry: extra.canRetry ?? phase === "failed",
      appOrigin: this.authorizedOrigin,
    };
    for (const listener of this.listeners) {
      listener(this.getState());
    }
    return this.getState();
  }

  private baseArgs(): string[] {
    const args: string[] = [];
    if (this.options.planPath) {
      args.push("--plan", this.options.planPath);
    } else if (this.options.configPath) {
      args.push("--config", this.options.configPath);
      if (this.options.pythonBinary) {
        args.push("--python", this.options.pythonBinary);
      }
      if (this.options.hostScriptPath) {
        args.push("--host-script", this.options.hostScriptPath);
      }
    }
    args.push("--state-dir", this.options.stateDir);
    if (this.options.serviceSlot) {
      args.push("--service-slot", this.options.serviceSlot);
    }
    return args;
  }

  async start(): Promise<StartupState> {
    this.activeAbort = new AbortController();
    const signal = this.activeAbort.signal;
    try {
      this.setState("checking", "正在核对运行环境与端口");
      const checkArgs = [...this.baseArgs(), "check"];
      if (this.options.compact) checkArgs.push("--compact");
      await this.runner(this.options.hostBinary, checkArgs, { timeoutMs: 30_000, signal });

      this.setState("starting_infra", "正在启动本地数据库、队列与核心服务");
      const upArgs = [...this.baseArgs(), "up"];
      if (this.options.compact) upArgs.push("--compact");
      const upTimeoutMs = process.platform === "win32" ? 240_000 : 180_000;
      await this.runner(this.options.hostBinary, upArgs, { timeoutMs: upTimeoutMs, signal });

      this.setState("handshake", "正在完成个人桌面会话握手");
      if (this.options.bootstrapTokenFile) {
        this.vault.loadFromFile(this.options.bootstrapTokenFile);
      }

      return this.setState("ready", "本机服务已就绪", { canRetry: false });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const stderr =
        typeof err === "object" && err !== null && "stderr" in err
          ? String((err as { stderr?: unknown }).stderr ?? "")
          : "";
      const stdout =
        typeof err === "object" && err !== null && "stdout" in err
          ? String((err as { stdout?: unknown }).stdout ?? "")
          : "";
      const combined = [rawMessage, stderr, stdout].filter(Boolean).join("\n");
      return this.setState("failed", "启动失败，可重试或查看脱敏诊断", {
        failedComponent: inferFailedComponent(combined),
        errorMessage: redactSensitiveText(combined),
        canRetry: true,
      });
    } finally {
      this.activeAbort = null;
    }
  }

  async abortStartup(): Promise<ShutdownResult> {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    return this.shutdown(8_000);
  }

  async retry(): Promise<StartupState> {
    await this.shutdown(5_000).catch(() => undefined);
    return this.start();
  }

  async shutdown(timeoutMs = 10_000): Promise<ShutdownResult> {
    this.setState("stopping", "正在按逆序停止本机受管服务", { canRetry: false });
    const downArgs = [
      "--state-dir",
      this.options.stateDir,
      ...(this.options.serviceSlot ? ["--service-slot", this.options.serviceSlot] : []),
      "down",
      "--timeout-ms",
      String(timeoutMs),
    ];
    try {
      const res = await this.runner(this.options.hostBinary, downArgs, {
        timeoutMs: Math.max(60_000, timeoutMs + 5_000),
      });
      const parsed = JSON.parse(res.stdout || "{}") as {
        ok?: boolean;
        stopped_order?: string[];
        leftover_owned_processes?: unknown[];
        leftover_descendant_pids?: unknown[];
        unverifiable_processes?: unknown[];
      };
      const leftoverCount =
        (parsed.leftover_owned_processes?.length ?? 0) +
        (parsed.leftover_descendant_pids?.length ?? 0) +
        (parsed.unverifiable_processes?.length ?? 0);
      const clean = Boolean(parsed.ok) && leftoverCount === 0;
      return {
        clean,
        stoppedOrder: Array.isArray(parsed.stopped_order) ? parsed.stopped_order : [],
        leftoverCount,
        warning: clean
          ? null
          : "未能证实全部本机受管进程已安全退出，已保留可恢复回执供下次启动核验。",
      };
    } catch (err) {
      const msg = redactSensitiveText(err instanceof Error ? err.message : String(err));
      return {
        clean: false,
        stoppedOrder: [],
        leftoverCount: -1,
        warning: `未能证实安全退出，已保留可恢复回执：${msg}`,
      };
    }
  }

  async collectRedactedDiagnostics(): Promise<DesktopDiagnosticsSnapshot> {
    const statusArgs = [
      "--state-dir",
      this.options.stateDir,
      ...(this.options.serviceSlot ? ["--service-slot", this.options.serviceSlot] : []),
      "status",
    ];
    let hostStatus = "";
    try {
      const res = await this.runner(this.options.hostBinary, statusArgs, { timeoutMs: 8_000 });
      hostStatus = redactSensitiveText(res.stdout || res.stderr);
    } catch (err) {
      hostStatus = redactSensitiveText(err instanceof Error ? err.message : String(err));
    }

    const logTarget = this.state.failedComponent || "api";
    let recentLogs = "";
    try {
      const res = await this.runner(
        this.options.hostBinary,
        [
          "--state-dir",
          this.options.stateDir,
          ...(this.options.serviceSlot ? ["--service-slot", this.options.serviceSlot] : []),
          "logs",
          logTarget,
          "--tail",
          "120",
        ],
        { timeoutMs: 8_000 },
      );
      recentLogs = redactSensitiveText(res.stdout || res.stderr);
    } catch {
      recentLogs = "";
    }

    return {
      generatedAt: new Date().toISOString(),
      startupState: this.getState(),
      hostStatus,
      recentLogs,
    };
  }
}
