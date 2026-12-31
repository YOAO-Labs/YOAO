import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  protocol,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from "electron";
import { IPC_CHANNELS, type DesktopNotificationRequest, type StartupState } from "../shared/ipc.js";
import {
  createFileBackedStreamOpener,
  DesktopAssetProtocolController,
  YOAO_ASSET_PRIVILEGE,
  YOAO_ASSET_SCHEME,
  type DesktopAssetGrantRecord,
  type DesktopAssetResourceKind,
  type ImagePyramidTileCoord,
  type PublishedLodNodeSpan,
} from "./assetProtocol.js";
import { setupRustfs } from "./rustfsSetup.js";
import { resolveDesktopLayout } from "./updaterLifecycle.js";
import { FolderGrantBridge } from "./folderGrants.js";
import {
  buildLocalWindowSecurityHeaders,
  GpuProfileStore,
  isPluginSandboxUrl,
} from "./graphicsPolicy.js";
import { HostRuntimeController } from "./hostBridge.js";
import { DesktopLifecycleController } from "./lifecycle.js";
import { buildDesktopMenuTemplate } from "./menu.js";
import { parseManagedRemoteTasks, RemoteComputeCoordinator } from "./remoteCompute.js";
import {
  APP_SUPPORTED_MAX_SCHEMA,
  assertPersistedSchemaCompatible,
  discoverBundledRuntime,
  ensureBundledRuntimeConfig,
  initializeManagedPostgresIfNeeded,
  managedHostStateDir,
  prepareManagedWindowsRuntimePermissions,
  resolveBundledHostBinary,
  resolveDefaultDesktopUserDataDir,
  resolveDesktopResourcesDir,
} from "./runtimeBundle.js";
import {
  buildStrictWebPreferences,
  isAuthorizedSender,
  isSafeExternalUrl,
  isSafeInAppRoute,
  validateRootHandle,
} from "./security.js";
import { DesktopUpdaterService } from "./updaterService.js";

protocol.registerSchemesAsPrivileged([YOAO_ASSET_PRIVILEGE]);

function parseArgValue(flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
    if (arg === flag && i + 1 < process.argv.length) {
      return process.argv[i + 1];
    }
  }
  return undefined;
}

function buildSplashHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" />
<title>YOAO Personal</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #e6e8ec; display: flex; align-items: center; justify-content: center; height: 100vh; }
  main { width: 520px; max-width: 90vw; padding: 24px; border: 1px solid #262b36; border-radius: 10px; background: #161922; }
  h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
  p { margin: 6px 0; font-size: 13px; color: #a7b0c0; line-height: 1.5; }
  .error { color: #f87171; white-space: pre-wrap; max-height: 140px; overflow: auto; font-family: ui-monospace, monospace; font-size: 12px; }
  .actions { display: flex; gap: 8px; margin-top: 16px; }
  button { padding: 6px 12px; border-radius: 6px; border: 1px solid #353c4c; background: #232836; color: #e6e8ec; cursor: pointer; font-size: 13px; }
  button:disabled { opacity: 0.45; cursor: default; }
  pre { display: none; margin-top: 12px; padding: 10px; background: #0d1016; border: 1px solid #262b36; border-radius: 6px; max-height: 180px; overflow: auto; font-size: 11px; color: #cbd5e1; }
</style>
</head>
<body>
<main>
  <h1>YOAO Personal</h1>
  <p id="phase">正在启动本机服务…</p>
  <p id="component"></p>
  <p id="error" class="error"></p>
  <div class="actions">
    <button id="retry" disabled>重试启动</button>
    <button id="diag">查看脱敏诊断</button>
  </div>
  <pre id="diagOut"></pre>
</main>
<script>
  const phaseEl = document.getElementById("phase");
  const compEl = document.getElementById("component");
  const errEl = document.getElementById("error");
  const retryBtn = document.getElementById("retry");
  const diagBtn = document.getElementById("diag");
  const diagOut = document.getElementById("diagOut");
  function render(state) {
    phaseEl.textContent = state.detail || state.phase;
    compEl.textContent = state.failedComponent ? ("受影响组件：" + state.failedComponent) : "";
    errEl.textContent = state.errorMessage || "";
    retryBtn.disabled = !state.canRetry;
  }
  if (window.__YOAO_DESKTOP__) {
    window.__YOAO_DESKTOP__.getStartupState().then(render);
    window.__YOAO_DESKTOP__.onStartupProgress(render);
    retryBtn.addEventListener("click", () => {
      retryBtn.disabled = true;
      window.__YOAO_DESKTOP__.retryStartup().then(render);
    });
    diagBtn.addEventListener("click", async () => {
      const snap = await window.__YOAO_DESKTOP__.openRedactedDiagnostics();
      diagOut.style.display = "block";
      diagOut.textContent = JSON.stringify(snap, null, 2);
    });
  }
</script>
</body>
</html>`;
}

const SPLASH_DATA_URL = `data:text/html;charset=utf-8,${encodeURIComponent(buildSplashHtml())}`;

function assertAuthorizedIpc(
  event: IpcMainInvokeEvent,
  authorizedOrigin: string,
  allowSplash = false,
): void {
  if (event.senderFrame && event.senderFrame !== event.sender.mainFrame) {
    throw new Error("Unauthorized IPC from subframe");
  }
  const senderUrl = event.senderFrame?.url ?? "";
  if (allowSplash && senderUrl.startsWith("data:text/html;")) {
    return;
  }
  if (!isAuthorizedSender(senderUrl, authorizedOrigin)) {
    throw new Error("Unauthorized IPC sender origin");
  }
}

async function runDesktopMain(): Promise<void> {
  const smokeCheck = process.argv.includes("--smoke-check");
  const smokeShowWindow = process.argv.includes("--smoke-show-window");

  const defaultUserDataDir = resolveDefaultDesktopUserDataDir({
    platform: process.platform,
    explicitUserDataArg: parseArgValue("--user-data-dir"),
    localAppData: process.env.LOCALAPPDATA,
    appData: app.getPath("appData"),
  });
  if (defaultUserDataDir) {
    app.setName("YOAO Personal");
    app.setPath("userData", defaultUserDataDir);
  }

  if (!smokeCheck && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  const resourcesDir = resolveDesktopResourcesDir({
    explicitArg: parseArgValue("--resources-dir"),
    envValue: process.env.YOAO_DESKTOP_RESOURCES_DIR,
    processResourcesPath: process.resourcesPath,
    isPackaged: app.isPackaged,
  });
  const bundledRuntime = discoverBundledRuntime(resourcesDir);

  const explicitPlanPath = parseArgValue("--plan") ?? process.env.YOAO_DESKTOP_PLAN_PATH;
  const explicitConfigPath = parseArgValue("--config") ?? process.env.YOAO_DESKTOP_CONFIG_PATH;
  const userDataDir = app.getPath("userData");
  const appInstallDir =
    app.isPackaged || Boolean(resourcesDir)
      ? path.dirname(app.getPath("exe"))
      : path.resolve(__dirname, "..", "..");

  const appStateDir = path.join(userDataDir, "app-state");
  assertPersistedSchemaCompatible(appStateDir, APP_SUPPORTED_MAX_SCHEMA);

  const managed =
    !smokeCheck && !explicitPlanPath && !explicitConfigPath && bundledRuntime?.hasManagedRuntime;
  const stateDir =
    parseArgValue("--state-dir") ??
    process.env.YOAO_DESKTOP_STATE_DIR ??
    (managed ? managedHostStateDir(userDataDir) : path.join(userDataDir, "host-state"));

  const graphicsStore = new GpuProfileStore({ stateDir });
  for (const sw of graphicsStore.getSwitches()) {
    if (sw.value !== undefined) {
      app.commandLine.appendSwitch(sw.name, sw.value);
    } else {
      app.commandLine.appendSwitch(sw.name);
    }
  }

  app.on("child-process-gone", (_event, details) => {
    if (details.type !== "GPU") {
      return;
    }
    const transition = graphicsStore.recordGpuProcessGone(details.reason);
    if (transition.shouldRelaunchConservative && !smokeCheck) {
      app.relaunch();
      app.exit(0);
    }
  });

  await app.whenReady();

  const preloadPath = path.join(__dirname, "..", "preload", "index.cjs");
  const mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: "YOAO Personal",
    webPreferences: buildStrictWebPreferences(preloadPath),
  });

  let bootstrapped: ReturnType<typeof ensureBundledRuntimeConfig> | null = null;
  if (managed) {
    const rustfsBinary =
      bundledRuntime.rustfsBinary ??
      (await setupRustfs(
        mainWindow,
        resolveDesktopLayout(appInstallDir, userDataDir).runtimeDir,
        bundledRuntime.pythonBinary!,
      ));
    if (!rustfsBinary) {
      app.quit();
      return;
    }
    const runtime = { ...bundledRuntime, rustfsBinary };
    bootstrapped = ensureBundledRuntimeConfig({ runtime, appDir: appInstallDir, userDataDir });
    prepareManagedWindowsRuntimePermissions({ runtime, bootstrapped });
    initializeManagedPostgresIfNeeded({ runtime, bootstrapped });
  }
  if (!smokeCheck || smokeShowWindow) mainWindow.show();

  const appUrl =
    parseArgValue("--app-url") ??
    process.env.YOAO_DESKTOP_APP_URL ??
    bootstrapped?.appUrl ??
    "http://127.0.0.1:8000";
  const hostBinary = resolveBundledHostBinary({
    explicitArg: parseArgValue("--host-bin"),
    envValue: process.env.YOAO_DESKTOP_HOST_BIN,
    resourcesDir,
  });
  const planPath = explicitPlanPath;
  const configPath = explicitConfigPath ?? bootstrapped?.configPath;
  const bootstrapTokenFile =
    parseArgValue("--bootstrap-token-file") ??
    process.env.YOAO_DESKTOP_BOOTSTRAP_TOKEN_FILE ??
    bootstrapped?.bootstrapTokenFile;
  const minimizeToTray = !smokeCheck && process.env.YOAO_DESKTOP_MINIMIZE_TO_TRAY !== "0";

  const hostController = new HostRuntimeController({
    hostBinary,
    planPath,
    configPath,
    pythonBinary: bundledRuntime?.pythonBinary ?? undefined,
    hostScriptPath: bundledRuntime?.hostScriptPath ?? undefined,
    stateDir,
    appUrl,
    bootstrapTokenFile,
    compact: true,
  });
  const authorizedOrigin = hostController.getAuthorizedOrigin();

  const smokeToken = parseArgValue("--smoke-bootstrap-token");
  if (smokeCheck && smokeToken) {
    hostController.getBootstrapVault().seed(smokeToken);
  } else if (smokeCheck && bootstrapTokenFile) {
    hostController.getBootstrapVault().loadFromFile(bootstrapTokenFile);
  }

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const nextHeaders = buildLocalWindowSecurityHeaders(
      details.responseHeaders,
      details.url,
      authorizedOrigin,
    );
    if (nextHeaders) {
      callback({ responseHeaders: nextHeaders });
      return;
    }
    callback({ responseHeaders: details.responseHeaders });
  });

  const assetProtocol = new DesktopAssetProtocolController({
    allowedOrigin: authorizedOrigin,
    onRevoked: (event) => {
      if (!mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.eventAssetRevoked, event);
      }
    },
  });

  const smokeAssetFixture =
    !app.isPackaged && smokeCheck ? parseArgValue("--smoke-asset-fixture") : undefined;
  if (smokeAssetFixture) {
    const rawFixture = JSON.parse(fs.readFileSync(smokeAssetFixture, "utf8")) as {
      roots?: Array<{ rootHandle: string; grantRevision: number }>;
      permits?: Array<{
        permitId: string;
        resourceKind: DesktopAssetResourceKind;
        accountId: string;
        rootHandle: string;
        grantRevision: number;
        ttlMs?: number;
        contentId: string;
        sha256: string;
        sizeBytes: number;
        mimeType: string;
        ownerKind?: "dataset_asset" | "task_original";
        taskId?: string;
        sourceContentId?: string;
        sourceSha256?: string;
        generation?: number;
        tileCoord?: ImagePyramidTileCoord;
        versionToken?: string;
        filePath?: string;
        lodManifest?: Record<string, unknown>;
        publishedNodes?: PublishedLodNodeSpan[];
      }>;
    };
    const cap = assetProtocol.getCapability();
    for (const root of rawFixture.roots ?? []) {
      assetProtocol.setRootGrant(root.rootHandle, root.grantRevision);
    }
    for (const p of rawFixture.permits ?? []) {
      const record: DesktopAssetGrantRecord = {
        permitId: p.permitId,
        resourceKind: p.resourceKind,
        accountId: p.accountId,
        sessionId: cap.sessionId,
        rootHandle: p.rootHandle,
        grantRevision: p.grantRevision,
        expiresAtMs: Date.now() + Math.min(Math.max(p.ttlMs ?? 60_000, 1_000), 300_000),
        contentId: p.contentId,
        sha256: p.sha256,
        sizeBytes: p.sizeBytes,
        mimeType: p.mimeType,
        ownerKind: p.ownerKind,
        taskId: p.taskId,
        sourceContentId: p.sourceContentId,
        sourceSha256: p.sourceSha256,
        generation: p.generation,
        tileCoord: p.tileCoord,
        versionToken: p.versionToken,
        lodManifest: p.lodManifest,
        publishedNodes: p.publishedNodes,
        openReadStream: p.filePath ? createFileBackedStreamOpener(p.filePath) : undefined,
      };
      assetProtocol.registerPermit(record);
    }
  }

  session.defaultSession.protocol.handle(YOAO_ASSET_SCHEME, (request) =>
    assetProtocol.handleRequest(request),
  );

  const pendingUnsaved = new Map<string, (dirty: boolean) => void>();
  ipcMain.on(
    IPC_CHANNELS.checkUnsavedResponse,
    (event, payload: { requestId?: string; dirty?: boolean }) => {
      if (!isAuthorizedSender(event.senderFrame?.url, authorizedOrigin)) {
        return;
      }
      const resolver = payload?.requestId ? pendingUnsaved.get(payload.requestId) : undefined;
      if (resolver) {
        pendingUnsaved.delete(payload.requestId!);
        resolver(Boolean(payload.dirty));
      }
    },
  );

  const checkUnsavedWork = (): Promise<boolean> => {
    if (mainWindow.isDestroyed()) {
      return Promise.resolve(false);
    }
    const currentUrl = mainWindow.webContents.getURL();
    if (!isAuthorizedSender(currentUrl, authorizedOrigin)) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const requestId = crypto.randomBytes(8).toString("hex");
      const timer = setTimeout(() => {
        pendingUnsaved.delete(requestId);
        resolve(false);
      }, 2_000);
      pendingUnsaved.set(requestId, (dirty) => {
        clearTimeout(timer);
        resolve(dirty);
      });
      mainWindow.webContents.send(IPC_CHANNELS.eventCheckUnsaved, { requestId });
    });
  };

  const lifecycle = new DesktopLifecycleController({
    minimizeToTray,
    window: {
      isDestroyed: () => mainWindow.isDestroyed(),
      isMinimized: () => mainWindow.isMinimized(),
      isVisible: () => mainWindow.isVisible(),
      restore: () => mainWindow.restore(),
      show: () => mainWindow.show(),
      hide: () => mainWindow.hide(),
      focus: () => mainWindow.focus(),
      sendFocusState: (ev) => mainWindow.webContents.send(IPC_CHANNELS.eventFocusState, ev),
      sendCommand: (cmd) => mainWindow.webContents.send(IPC_CHANNELS.eventCommand, cmd),
      sendNavigate: (route) => mainWindow.webContents.send(IPC_CHANNELS.eventNavigate, route),
    },
    checkUnsavedWork,
    confirmDiscardUnsaved: async () => {
      const res = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        buttons: ["取消", "放弃未保存更改并退出"],
        defaultId: 0,
        cancelId: 0,
        title: "存在未保存的标注更改",
        message: "当前页面还有未保存的更改，确定要退出 YOAO 吗？",
      });
      return res.response === 1;
    },
    shutdownHost: async () => {
      if (smokeCheck) {
        return { clean: true, stoppedOrder: [], leftoverCount: 0, warning: null };
      }
      const state = hostController.getState();
      if (
        state.phase === "checking" ||
        state.phase === "starting_infra" ||
        state.phase === "initializing" ||
        state.phase === "starting_app" ||
        state.phase === "handshake"
      ) {
        return hostController.abortStartup();
      }
      return hostController.shutdown(10_000);
    },
    onShutdownWarning: (warning) => {
      dialog.showErrorBox("YOAO 退出提醒", warning);
    },
    exitApp: () => {
      app.exit(0);
    },
  });

  const folderGrants = new FolderGrantBridge({
    hostBinary,
    stateDir,
    onDialogStateChange: (open) => lifecycle.setNativeDialogOpen(open),
    pickDirectory: async (title) => {
      const result = await dialog.showOpenDialog(mainWindow, {
        title,
        properties: ["openDirectory"],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return result.filePaths[0];
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (targetUrl.startsWith("data:text/html;")) {
      return;
    }
    if (!isAuthorizedSender(targetUrl, authorizedOrigin)) {
      event.preventDefault();
      if (isSafeExternalUrl(targetUrl)) {
        void shell.openExternal(targetUrl);
      }
    }
  });

  mainWindow.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) {
      return;
    }
    if (!isPluginSandboxUrl(event.url, authorizedOrigin)) {
      event.preventDefault();
    }
  });

  mainWindow.on("focus", () => lifecycle.handleFocus());
  mainWindow.on("blur", () => lifecycle.handleBlur());
  mainWindow.on("show", () => lifecycle.handleShow());
  mainWindow.on("hide", () => lifecycle.handleHide());
  mainWindow.on("close", (event) => {
    if (!lifecycle.isQuitting()) {
      event.preventDefault();
      void lifecycle.handleWindowCloseRequest();
    }
  });

  mainWindow.webContents.on("did-finish-load", () => {
    const currentUrl = mainWindow.webContents.getURL();
    const ready = isAuthorizedSender(currentUrl, authorizedOrigin);
    lifecycle.setRendererReady(ready);
    if (ready) {
      graphicsStore.markHealthy();
    }
  });

  const remoteCompute = new RemoteComputeCoordinator();
  const updaterService = new DesktopUpdaterService({
    appDir: appInstallDir,
    userDataDir,
    resourcesDir,
    appVersion: app.getVersion(),
    supportedMaxSchema: APP_SUPPORTED_MAX_SCHEMA,
    listAuthorizedRootHandles: async () => {
      try {
        const grants = await folderGrants.list();
        return grants.map((g) => g.rootHandle);
      } catch {
        return [];
      }
    },
    stopHostBeforeUpdate: async () => {
      await hostController.shutdown(10_000);
    },
  });

  powerMonitor.on("suspend", () => {
    remoteCompute.handleSystemSuspend();
    lifecycle.handleSuspend();
  });
  powerMonitor.on("resume", () => lifecycle.handleResume());

  app.on("second-instance", () => {
    lifecycle.handleSecondInstance();
  });

  app.on("activate", () => {
    lifecycle.focusExistingWindow();
  });

  app.on("before-quit", (event) => {
    if (!lifecycle.isQuitting()) {
      event.preventDefault();
      void lifecycle.requestQuit();
    }
  });

  const menu = Menu.buildFromTemplate(
    buildDesktopMenuTemplate({
      platform: process.platform,
      onCommand: (cmd) => lifecycle.dispatchCommand(cmd),
      onRequestQuit: () => void lifecycle.requestQuit(),
    }),
  );
  Menu.setApplicationMenu(menu);

  let tray: Tray | null = null;
  if (minimizeToTray) {
    tray = new Tray(nativeImage.createEmpty());
    tray.setToolTip("YOAO Personal");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "显示 YOAO", click: () => lifecycle.focusExistingWindow() },
        { type: "separator" },
        { label: "彻底退出 YOAO", click: () => void lifecycle.requestQuit() },
      ]),
    );
    tray.on("click", () => lifecycle.focusExistingWindow());
  }

  hostController.subscribe((state: StartupState) => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.eventStartupProgress, state);
    }
  });

  ipcMain.handle(IPC_CHANNELS.consumeBootstrapToken, (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    return hostController.getBootstrapVault().consumeOnce();
  });

  ipcMain.handle(IPC_CHANNELS.getStartupState, (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, true);
    return hostController.getState();
  });

  ipcMain.handle(IPC_CHANNELS.retryStartup, async (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, true);
    const state = await hostController.retry();
    if (state.phase === "ready" && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(appUrl);
    }
    return state;
  });

  ipcMain.handle(IPC_CHANNELS.openDiagnostics, async (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, true);
    return hostController.collectRedactedDiagnostics();
  });

  ipcMain.handle(
    IPC_CHANNELS.pickAndGrantFolder,
    async (event, opts?: { handle?: unknown; label?: unknown }) => {
      assertAuthorizedIpc(event, authorizedOrigin, false);
      const result = await folderGrants.pickAndGrant(opts);
      if (result.ok && result.grant) {
        assetProtocol.setRootGrant(result.grant.rootHandle, result.grant.grantRevision);
      }
      return result;
    },
  );

  ipcMain.handle(IPC_CHANNELS.relocateFolder, async (event, payload?: { rootHandle?: unknown }) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    const result = await folderGrants.relocate(payload?.rootHandle);
    if (result.ok && result.grant) {
      assetProtocol.setRootGrant(result.grant.rootHandle, result.grant.grantRevision);
    }
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.revokeFolder, async (event, payload?: { rootHandle?: unknown }) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    if (smokeAssetFixture) {
      const handle = validateRootHandle(payload?.rootHandle);
      assetProtocol.revokeRootHandle(handle, "smoke_folder_grant_revoked");
      return {
        ok: true,
        cancelled: false,
        grant: { rootHandle: handle, grantRevision: 0, status: "revoked", label: null },
      };
    }
    const result = await folderGrants.revoke(payload?.rootHandle);
    if (result.ok && payload?.rootHandle) {
      assetProtocol.revokeRootHandle(
        validateRootHandle(payload.rootHandle),
        "folder_grant_revoked",
      );
    }
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.listFolderGrants, async (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    return folderGrants.list();
  });

  ipcMain.handle(IPC_CHANNELS.getAssetCapability, (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    return assetProtocol.getCapability();
  });

  ipcMain.handle(IPC_CHANNELS.getAssetTelemetry, (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    return assetProtocol.getTelemetry();
  });

  const waitGpuBasicInfo = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        app.getGPUInfo("basic").catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  ipcMain.handle(IPC_CHANNELS.getGraphicsProfile, async (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, true);
    await waitGpuBasicInfo();
    return {
      ...graphicsStore.getProfile(),
      gpuFeatureStatus: app.getGPUFeatureStatus() as unknown as Record<string, string>,
    };
  });

  ipcMain.handle(IPC_CHANNELS.resetGraphicsProfile, async (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    await waitGpuBasicInfo();
    return {
      ...graphicsStore.resetToHardware(),
      gpuFeatureStatus: app.getGPUFeatureStatus() as unknown as Record<string, string>,
    };
  });

  ipcMain.handle(IPC_CHANNELS.getRemoteComputeSnapshot, (event, tasks: unknown) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    return remoteCompute.getSnapshot(parseManagedRemoteTasks(tasks));
  });

  ipcMain.handle(
    IPC_CHANNELS.evaluateRemoteContinuity,
    (event, payload?: { trigger?: unknown; tasks?: unknown }) => {
      assertAuthorizedIpc(event, authorizedOrigin, false);
      const trigger =
        payload?.trigger === "network_switch" || payload?.trigger === "quit"
          ? payload.trigger
          : "suspend";
      return remoteCompute.evaluateContinuity(trigger, parseManagedRemoteTasks(payload?.tasks));
    },
  );

  ipcMain.handle(IPC_CHANNELS.getReleaseInfo, (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, true);
    return updaterService.getReleaseInfo();
  });

  ipcMain.handle(IPC_CHANNELS.checkForUpdates, async (event, payload?: { feedUrl?: unknown }) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    const feedUrl = typeof payload?.feedUrl === "string" ? payload.feedUrl : "";
    return updaterService.checkForUpdates(feedUrl);
  });

  ipcMain.handle(IPC_CHANNELS.prepareUninstall, async (event) => {
    assertAuthorizedIpc(event, authorizedOrigin, false);
    return updaterService.prepareUninstallPlan();
  });

  ipcMain.handle(
    IPC_CHANNELS.showNotification,
    async (event, payload?: DesktopNotificationRequest) => {
      assertAuthorizedIpc(event, authorizedOrigin, false);
      if (!Notification.isSupported() || !payload?.title) {
        return false;
      }
      const safeRoute = isSafeInAppRoute(payload.route) ? payload.route : undefined;
      const notification = new Notification({
        title: String(payload.title).slice(0, 120),
        body: String(payload.body ?? "").slice(0, 300),
      });
      notification.on("click", () => {
        lifecycle.handleNotificationClick(safeRoute);
      });
      notification.show();
      return true;
    },
  );

  if (smokeCheck) {
    await mainWindow.loadURL(appUrl);
    const smokeWaitMs = Number(parseArgValue("--smoke-wait-ms") ?? "0");
    if (smokeWaitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, smokeWaitMs));
    }
    const result = await mainWindow.webContents.executeJavaScript(
      `Promise.resolve(
        window.__YOAO_DESKTOP_SMOKE_PROMISE__ ||
          window.__YOAO_DESKTOP_SMOKE_RESULT__ || {
            url: location.href,
            title: document.title,
            crossOriginIsolated: window.crossOriginIsolated,
            hasSharedArrayBuffer: typeof SharedArrayBuffer === "function",
            hasDesktopBridge: Boolean(window.__YOAO_DESKTOP__),
            hasBootstrapBridge: Boolean(window.__YOAO_LOCAL_SESSION_BOOTSTRAP__),
            rootChildCount: document.getElementById("root")?.childElementCount ?? 0,
            textSnippet: (document.body?.innerText || "").slice(0, 200),
          }
      )`,
      true,
    );
    const tokenConsumed = hostController.getBootstrapVault().isConsumed();
    if (tray) {
      tray.destroy();
    }
    const payload = JSON.stringify({ smoke: true, tokenConsumed, result }) + "\n";
    const smokeOutFile = parseArgValue("--smoke-output-file");
    if (smokeOutFile) {
      fs.writeFileSync(smokeOutFile, payload, "utf8");
    } else {
      process.stdout.write(payload);
    }
    app.exit(0);
    return;
  }

  await mainWindow.loadURL(SPLASH_DATA_URL);
  const startupState = await hostController.start();
  if (startupState.phase === "ready" && !mainWindow.isDestroyed()) {
    await mainWindow.loadURL(appUrl);
  }
}

void runDesktopMain().catch((err) => {
  const smokeOutFile = parseArgValue("--smoke-output-file");
  const msg = err instanceof Error ? err.stack || err.message : String(err);
  if (smokeOutFile) {
    fs.writeFileSync(smokeOutFile, JSON.stringify({ smoke: false, error: msg }) + "\n", "utf8");
  } else {
    process.stderr.write(msg + "\n");
  }
  app.exit(1);
});
