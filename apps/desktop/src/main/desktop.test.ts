import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopCommandId, DesktopFocusStateEvent } from "../shared/ipc.js";
import { FolderGrantBridge } from "./folderGrants.js";
import {
  HostRuntimeController,
  OneTimeBootstrapVault,
  type HostCommandRunner,
} from "./hostBridge.js";
import { DesktopLifecycleController, type DesktopWindowAdapter } from "./lifecycle.js";
import { buildDesktopMenuTemplate } from "./menu.js";
import {
  buildStrictWebPreferences,
  isAuthorizedSender,
  isSafeExternalUrl,
  isSafeInAppRoute,
  parseAuthorizedOrigin,
  redactSensitiveText,
  validateOptionalLabel,
  validateRootHandle,
} from "./security.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("security boundary", () => {
  it("accepts only loopback http origins and rejects remote or credentialed URLs", () => {
    expect(parseAuthorizedOrigin("http://127.0.0.1:8000/projects")).toBe("http://127.0.0.1:8000");
    expect(parseAuthorizedOrigin("http://localhost:18080")).toBe("http://localhost:18080");
    expect(() => parseAuthorizedOrigin("https://127.0.0.1:8000")).toThrow();
    expect(() => parseAuthorizedOrigin("http://192.168.1.20:8000")).toThrow();
    expect(() => parseAuthorizedOrigin("http://user:pass@127.0.0.1:8000")).toThrow();
    expect(() => parseAuthorizedOrigin("file:///etc/passwd")).toThrow();
  });

  it("verifies sender origins strictly", () => {
    const origin = "http://127.0.0.1:8000";
    expect(isAuthorizedSender("http://127.0.0.1:8000/workbench/1", origin)).toBe(true);
    expect(isAuthorizedSender("http://127.0.0.1:8001/workbench/1", origin)).toBe(false);
    expect(isAuthorizedSender("http://localhost:8000/workbench/1", origin)).toBe(false);
    expect(isAuthorizedSender("file:///tmp/index.html", origin)).toBe(false);
    expect(isAuthorizedSender("javascript:alert(1)", origin)).toBe(false);
    expect(isAuthorizedSender(null, origin)).toBe(false);
  });

  it("validates external URLs and in-app notification routes", () => {
    expect(isSafeExternalUrl("https://yoao-labs.github.io/YOAO-Docs/")).toBe(true);
    expect(isSafeExternalUrl("http://example.com")).toBe(false);
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);

    expect(isSafeInAppRoute("/projects/42?task=7")).toBe(true);
    expect(isSafeInAppRoute("//evil.example/phish")).toBe(false);
    expect(isSafeInAppRoute("https://evil.example")).toBe(false);
    expect(isSafeInAppRoute("/projects/../admin")).toBe(false);
    expect(isSafeInAppRoute("/projects/\nfoo")).toBe(false);
  });

  it("validates root handles and labels", () => {
    expect(validateRootHandle("dataset_01-a.b")).toBe("dataset_01-a.b");
    expect(() => validateRootHandle("../escape")).toThrow();
    expect(() => validateRootHandle("/Users/me/data")).toThrow();
    expect(validateOptionalLabel("  My Dataset \n ")).toBe("My Dataset");
    expect(validateOptionalLabel("   ")).toBeUndefined();
  });

  it("redacts tokens, DSN passwords, and secret env vars", () => {
    const raw =
      "Bearer abc.def.ghi yoao_lbt_secret123 postgresql+asyncpg://yoao:superpass@127.0.0.1:5432/db SECRET_KEY=topsecret";
    const cleaned = redactSensitiveText(raw);
    expect(cleaned).not.toContain("abc.def.ghi");
    expect(cleaned).not.toContain("secret123");
    expect(cleaned).not.toContain("superpass");
    expect(cleaned).not.toContain("topsecret");
    expect(cleaned).toContain("[REDACTED]");
    expect(cleaned).toContain("[REDACTED_BOOTSTRAP_TOKEN]");
  });

  it("enforces strict sandboxed Electron webPreferences", () => {
    const prefs = buildStrictWebPreferences("/app/preload.cjs");
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.nodeIntegrationInWorker).toBe(false);
    expect(prefs.nodeIntegrationInSubFrames).toBe(false);
    expect(prefs.webSecurity).toBe(true);
    expect(prefs.webviewTag).toBe(false);
  });
});

describe("HostRuntimeController & OneTimeBootstrapVault", () => {
  it("consumes bootstrap token exactly once", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "yoao-desktop-token-"));
    tempDirs.push(dir);
    const tokenFile = path.join(dir, "bootstrap.token");
    writeFileSync(tokenFile, "yoao_lbt_one_time_value\n", { mode: 0o600 });

    const vault = new OneTimeBootstrapVault();
    vault.loadFromFile(tokenFile);
    expect(vault.consumeOnce()).toBe("yoao_lbt_one_time_value");
    expect(vault.consumeOnce()).toBeNull();
    expect(vault.isConsumed()).toBe(true);
  });

  it("runs check -> up -> handshake -> ready and loads bootstrap token", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "yoao-desktop-host-"));
    tempDirs.push(dir);
    const tokenFile = path.join(dir, "bootstrap.token");
    writeFileSync(tokenFile, "yoao_lbt_ready_token", { mode: 0o600 });

    const calls: string[][] = [];
    const runner: HostCommandRunner = async (_bin, args) => {
      calls.push(args);
      return { stdout: '{"ok":true}', stderr: "" };
    };
    const controller = new HostRuntimeController({
      hostBinary: "yoao-host",
      planPath: "/tmp/plan.json",
      stateDir: dir,
      appUrl: "http://127.0.0.1:18000",
      bootstrapTokenFile: tokenFile,
      compact: true,
      runner,
    });
    const phases: string[] = [];
    controller.subscribe((s) => phases.push(s.phase));

    const finalState = await controller.start();
    expect(finalState.phase).toBe("ready");
    expect(phases).toEqual(["checking", "starting_infra", "handshake", "ready"]);
    expect(calls[0]).toContain("check");
    expect(calls[1]).toContain("up");
    expect(controller.getBootstrapVault().consumeOnce()).toBe("yoao_lbt_ready_token");
    expect(controller.getBootstrapVault().consumeOnce()).toBeNull();
  });

  it("attributes startup failure to component and redacts secrets", async () => {
    const runner: HostCommandRunner = async (_bin, args) => {
      if (args.includes("up")) {
        const err = new Error(
          'service "postgres" failed: postgresql://yoao:pw123@127.0.0.1:5432/db',
        );
        throw err;
      }
      return { stdout: '{"ok":true}', stderr: "" };
    };
    const controller = new HostRuntimeController({
      hostBinary: "yoao-host",
      stateDir: "/tmp/state",
      appUrl: "http://127.0.0.1:18000",
      runner,
    });

    const state = await controller.start();
    expect(state.phase).toBe("failed");
    expect(state.failedComponent).toBe("postgres");
    expect(state.canRetry).toBe(true);
    expect(state.errorMessage).not.toContain("pw123");
    expect(state.errorMessage).toContain("[REDACTED]");
  });

  it("reports clean vs unverifiable shutdown and redacts diagnostics", async () => {
    let downResponse = JSON.stringify({
      ok: true,
      stopped_order: ["api", "postgres"],
      leftover_owned_processes: [],
      leftover_descendant_pids: [],
      unverifiable_processes: [],
    });
    const runner: HostCommandRunner = async (_bin, args) => {
      if (args.includes("down")) {
        return { stdout: downResponse, stderr: "" };
      }
      if (args.includes("status")) {
        return { stdout: "status SECRET_KEY=abc123", stderr: "" };
      }
      return { stdout: "log Bearer tok_999", stderr: "" };
    };

    const controller = new HostRuntimeController({
      hostBinary: "yoao-host",
      stateDir: "/tmp/state",
      appUrl: "http://127.0.0.1:18000",
      runner,
    });

    const cleanRes = await controller.shutdown(5000);
    expect(cleanRes.clean).toBe(true);
    expect(cleanRes.warning).toBeNull();

    downResponse = JSON.stringify({
      ok: false,
      stopped_order: ["api"],
      leftover_owned_processes: [{ name: "postgres", pid: 4321 }],
      leftover_descendant_pids: [],
      unverifiable_processes: [],
    });
    const dirtyRes = await controller.shutdown(5000);
    expect(dirtyRes.clean).toBe(false);
    expect(dirtyRes.leftoverCount).toBe(1);
    expect(dirtyRes.warning).toContain("未能证实");

    const diag = await controller.collectRedactedDiagnostics();
    expect(diag.hostStatus).not.toContain("abc123");
    expect(diag.recentLogs).not.toContain("tok_999");
  });
});

describe("D1d FolderGrantBridge", () => {
  it("strips canonical_root and raw filesystem paths from renderer results", async () => {
    const dialogEvents: boolean[] = [];
    const runner: HostCommandRunner = async (_bin, args) => {
      expect(args).toContain("grants");
      expect(args).toContain("grant");
      return {
        stdout: JSON.stringify({
          root_handle: "raw_images",
          grant_revision: 1,
          status: "active",
          label: "Raw Images",
          canonical_root: "/Users/alice/Private/raw_images",
          raw_path: "/Users/alice/Private/raw_images",
        }),
        stderr: "",
      };
    };

    const bridge = new FolderGrantBridge({
      hostBinary: "yoao-host",
      stateDir: "/tmp/state",
      pickDirectory: async () => "/Users/alice/Private/raw_images",
      onDialogStateChange: (open) => dialogEvents.push(open),
      runner,
    });

    const res = await bridge.pickAndGrant({ handle: "raw_images", label: "Raw Images" });
    expect(res.ok).toBe(true);
    expect(res.cancelled).toBe(false);
    expect(res.grant).toEqual({
      rootHandle: "raw_images",
      grantRevision: 1,
      status: "active",
      label: "Raw Images",
    });
    expect(JSON.stringify(res)).not.toContain("/Users/alice");
    expect(dialogEvents).toEqual([true, false]);
  });

  it("treats picker cancel as a no-op without calling yoao-host", async () => {
    const runner = vi.fn<HostCommandRunner>();
    const bridge = new FolderGrantBridge({
      hostBinary: "yoao-host",
      stateDir: "/tmp/state",
      pickDirectory: async () => null,
      runner,
    });

    const res = await bridge.pickAndGrant();
    expect(res).toEqual({ ok: true, cancelled: true, grant: null });
    expect(runner).not.toHaveBeenCalled();
  });

  it("lists and revokes grants without leaking paths", async () => {
    const runner: HostCommandRunner = async (_bin, args) => {
      if (args.includes("list")) {
        return {
          stdout: JSON.stringify([
            {
              root_handle: "ds_1",
              grant_revision: 2,
              status: "active",
              label: "DS 1",
              canonical_root: "/Volumes/SSD/ds_1",
            },
          ]),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify({
          root_handle: "ds_1",
          grant_revision: 3,
          status: "revoked",
          label: "DS 1",
          canonical_root: "/Volumes/SSD/ds_1",
        }),
        stderr: "",
      };
    };

    const bridge = new FolderGrantBridge({
      hostBinary: "yoao-host",
      stateDir: "/tmp/state",
      pickDirectory: async () => null,
      runner,
    });

    const listed = await bridge.list();
    expect(listed).toEqual([
      { rootHandle: "ds_1", grantRevision: 2, status: "active", label: "DS 1" },
    ]);
    expect(JSON.stringify(listed)).not.toContain("/Volumes/SSD");

    const revoked = await bridge.revoke("ds_1");
    expect(revoked.grant?.status).toBe("revoked");
    expect(JSON.stringify(revoked)).not.toContain("/Volumes/SSD");
  });
});

describe("DesktopLifecycleController & native menu", () => {
  function createMockWindow() {
    let visible = true;
    let minimized = false;
    const focusEvents: DesktopFocusStateEvent[] = [];
    const commands: DesktopCommandId[] = [];
    const routes: string[] = [];

    const adapter: DesktopWindowAdapter = {
      isDestroyed: () => false,
      isMinimized: () => minimized,
      isVisible: () => visible,
      restore: () => {
        minimized = false;
      },
      show: () => {
        visible = true;
      },
      hide: () => {
        visible = false;
      },
      focus: vi.fn(),
      sendFocusState: (e) => focusEvents.push(e),
      sendCommand: (c) => commands.push(c),
      sendNavigate: (r) => routes.push(r),
    };

    return {
      adapter,
      focusEvents,
      commands,
      routes,
      setMinimized: (v: boolean) => {
        minimized = v;
      },
      setVisible: (v: boolean) => {
        visible = v;
      },
    };
  }

  it("gates commands strictly on focus, visibility, readiness, and native dialogs", () => {
    const win = createMockWindow();
    const lifecycle = new DesktopLifecycleController({
      minimizeToTray: true,
      window: win.adapter,
      checkUnsavedWork: async () => false,
      confirmDiscardUnsaved: async () => true,
      shutdownHost: async () => ({
        clean: true,
        stoppedOrder: [],
        leftoverCount: 0,
        warning: null,
      }),
      exitApp: vi.fn(),
    });

    expect(lifecycle.dispatchCommand("open_folder")).toBe(false);
    lifecycle.setRendererReady(true);
    lifecycle.handleFocus();
    expect(lifecycle.dispatchCommand("open_folder")).toBe(true);
    expect(win.commands).toEqual(["open_folder"]);

    lifecycle.setNativeDialogOpen(true);
    expect(lifecycle.dispatchCommand("open_diagnostics")).toBe(false);
    lifecycle.setNativeDialogOpen(false);

    lifecycle.handleBlur();
    expect(lifecycle.dispatchCommand("open_diagnostics")).toBe(false);

    lifecycle.handleFocus();
    lifecycle.handleSuspend();
    expect(lifecycle.dispatchCommand("open_diagnostics")).toBe(false);
    expect(win.focusEvents.map((e) => e.reason)).toContain("suspend");
  });

  it("restores existing window on second instance without firing background commands", () => {
    const win = createMockWindow();
    win.setMinimized(true);
    win.setVisible(false);
    const lifecycle = new DesktopLifecycleController({
      minimizeToTray: true,
      window: win.adapter,
      checkUnsavedWork: async () => false,
      confirmDiscardUnsaved: async () => true,
      shutdownHost: async () => ({
        clean: true,
        stoppedOrder: [],
        leftoverCount: 0,
        warning: null,
      }),
      exitApp: vi.fn(),
    });

    lifecycle.handleSecondInstance();
    expect(win.adapter.isMinimized()).toBe(false);
    expect(win.adapter.isVisible()).toBe(true);
    expect(win.adapter.focus).toHaveBeenCalledTimes(1);
    expect(win.commands).toEqual([]);
  });

  it("distinguishes hide-to-tray from full quit with unsaved guard and shutdown warning", async () => {
    const win = createMockWindow();
    const shutdownHost = vi.fn(async () => ({
      clean: false,
      stoppedOrder: ["api"],
      leftoverCount: 1,
      warning: "未能证实全部进程退出",
    }));
    const onShutdownWarning = vi.fn();
    const exitApp = vi.fn();
    let dirty = true;
    let confirmDiscard = false;

    const lifecycle = new DesktopLifecycleController({
      minimizeToTray: true,
      window: win.adapter,
      checkUnsavedWork: async () => dirty,
      confirmDiscardUnsaved: async () => confirmDiscard,
      shutdownHost,
      onShutdownWarning,
      exitApp,
    });

    const closeRes = await lifecycle.handleWindowCloseRequest();
    expect(closeRes).toEqual({ action: "hide_to_tray" });
    expect(win.adapter.isVisible()).toBe(false);
    expect(shutdownHost).not.toHaveBeenCalled();

    const cancelledQuit = await lifecycle.requestQuit();
    expect(cancelledQuit).toEqual({ action: "cancelled_unsaved" });
    expect(shutdownHost).not.toHaveBeenCalled();

    confirmDiscard = true;
    const confirmedQuit = await lifecycle.requestQuit();
    expect(confirmedQuit.action).toBe("quit");
    expect(shutdownHost).toHaveBeenCalledTimes(1);
    expect(onShutdownWarning).toHaveBeenCalledWith("未能证实全部进程退出");
    expect(exitApp).toHaveBeenCalledTimes(1);
  });

  it("validates notification click routes before navigating", () => {
    const win = createMockWindow();
    const lifecycle = new DesktopLifecycleController({
      minimizeToTray: true,
      window: win.adapter,
      checkUnsavedWork: async () => false,
      confirmDiscardUnsaved: async () => true,
      shutdownHost: async () => ({
        clean: true,
        stoppedOrder: [],
        leftoverCount: 0,
        warning: null,
      }),
      exitApp: vi.fn(),
    });

    expect(lifecycle.handleNotificationClick("/projects/9/tasks/12")).toBe(true);
    expect(lifecycle.handleNotificationClick("https://evil.example")).toBe(false);
    expect(lifecycle.handleNotificationClick("//evil.example")).toBe(false);
    expect(win.routes).toEqual(["/projects/9/tasks/12"]);
  });

  it("builds macOS menu preserving native edit/window/quit roles without single-key conflicts", () => {
    const onCommand = vi.fn();
    const onRequestQuit = vi.fn();
    const template = buildDesktopMenuTemplate({
      platform: "darwin",
      onCommand,
      onRequestQuit,
    });

    expect(template.map((m) => m.label)).toEqual(["YOAO", "文件", "编辑", "窗口"]);
    const fileSub = template[1].submenu as Array<{ id?: string; accelerator?: string }>;
    expect(fileSub.find((i) => i.id === "desktop.open_folder")?.accelerator).toBeUndefined();
    expect(fileSub.find((i) => i.id === "desktop.open_diagnostics")?.accelerator).toBeUndefined();
  });
});
