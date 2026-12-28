import { promises as fs } from "node:fs";
import path from "node:path";
import { dialog, net, type BrowserWindow, type IpcMainEvent } from "electron";
import { IPC_CHANNELS } from "../shared/ipc.js";
import {
  RustfsSetupError,
  findRustfs,
  installRustfs,
  rustfsSource,
  selectRustfs,
} from "./rustfsInstall.js";

function setupPage(version: string): string {
  const html = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>YOAO Personal</title>
<style>
  body { margin: 0; background: #101217; color: #edf0f6; font: 14px/1.6 system-ui, sans-serif;
    display: grid; min-height: 100vh; place-items: center; color-scheme: dark; }
  main { width: min(450px, 88vw); }
  header { color: #98b7ff; font-weight: 600; }
  h1 { margin: 12px 0 8px; font-size: 24px; font-weight: 600; }
  p { margin: 0; color: #b2b9c6; }
  button { font: inherit; padding: 8px 16px; border-radius: 7px; cursor: pointer; color: inherit;
    border: 1px solid #434854; background: #21252e; margin: 22px 8px 0 0; }
  #download { background: #abc5ff; color: #101827; border-color: transparent; font-weight: 600; }
  button:hover { filter: brightness(1.14); }
  #status { margin-top: 14px; }
  #error { color: #ffadad; margin-top: 12px; }
  progress { width: 100%; height: 6px; accent-color: #abc5ff; }
</style>
<main>
  <header>YOAO Personal</header>
  <h1>设置本地存储</h1>
  <p>YOAO 使用 RustFS ${version} 在这台电脑上保存数据。YOAO 会自动管理它的启动和关闭。安装完成后可离线使用。</p>
  <div id="choices">
    <button id="download" autofocus>下载并安装 RustFS</button>
    <button id="select">选择已安装的程序…</button>
  </div>
  <div id="working" hidden>
    <p id="status" role="status"></p>
    <progress aria-label="安装进度" max="100"></progress>
    <button id="cancel">取消</button>
  </div>
  <p id="error" role="alert"></p>
</main></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}#rustfs-setup`;
}

export async function setupRustfs(win: BrowserWindow, runtimeDir: string, python: string) {
  const source = rustfsSource();
  const dir = path.join(runtimeDir, "rustfs", source.version);
  const cached = await findRustfs(dir, source);
  if (cached) return cached;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const url = setupPage(source.version);
  const contents = win.webContents;
  let pending: AbortController | undefined;
  const update = (message: string, percent?: number, error?: string) => {
    if (!win.isDestroyed()) contents.send(IPC_CHANNELS.rustfsProgress, { message, percent, error });
  };
  let finish: (result: string | null) => void;
  const done = new Promise<string | null>((resolve) => {
    finish = resolve;
  });
  const close = () => {
    pending?.abort();
    if (!pending) finish(null);
  };
  const handle = async (event: IpcMainEvent, action: unknown) => {
    if (event.senderFrame !== contents.mainFrame || event.senderFrame.url !== url) return;
    if (action === "cancel") {
      pending?.abort();
      return;
    }
    if (pending || (action !== "download" && action !== "select")) return;
    pending = new AbortController();
    const { signal } = pending;
    try {
      let file: string;
      if (action === "select") {
        const result = await dialog.showOpenDialog(win, {
          title: `选择官方 RustFS ${source.version} 的 ${source.name} 可执行文件`,
          properties: ["openFile"],
          filters: [{ name: "RustFS", extensions: process.platform === "win32" ? ["exe"] : ["*"] }],
        });
        if (result.canceled) return;
        update("正在校验本地程序…");
        file = await selectRustfs(dir, source, result.filePaths[0], signal);
      } else {
        update("正在连接 GitHub…");
        file = await installRustfs(dir, source, python, net.fetch, signal, update);
      }
      update("正在启动本机服务…", 100);
      finish(file);
    } catch (err) {
      const message =
        err instanceof RustfsSetupError
          ? err.message
          : "安装失败，请检查网络和磁盘空间，或选择本机程序。";
      update("", undefined, signal.aborted ? "" : message);
    } finally {
      pending = undefined;
      if (win.isDestroyed()) finish(null);
    }
  };
  win.once("closed", close);
  contents.ipc.on(IPC_CHANNELS.rustfsSetup, handle);
  try {
    await win.loadURL(url);
    win.show();
    return await done;
  } finally {
    win.off("closed", close);
    if (!contents.isDestroyed()) contents.ipc.off(IPC_CHANNELS.rustfsSetup, handle);
  }
}
