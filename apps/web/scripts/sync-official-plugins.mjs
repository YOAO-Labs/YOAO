#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const PLUGINS_REPO =
  process.env.YOAO_PLUGINS_DIR || path.resolve(REPO_ROOT, "../../YOAO-plugins/main");
const PLUGINS_DIR = path.join(PLUGINS_REPO, "plugins");
const OUTPUT_DIR = path.join(WEB_ROOT, "public/plugin-icons");
const MAX_ICON_BYTES = 65_536;

const PLUGIN_ICON_MAP = [
  { rel: "theme/github", outBase: "github" },
  { rel: "theme/gruvbox", outBase: "gruvbox" },
  { rel: "theme/catppuccin", outBase: "catppuccin" },
  { rel: "theme/nord", outBase: "nord" },
  { rel: "inference/yolo", outBase: "yolo" },
  { rel: "inference/libreyolo", outBase: "libreyolo" },
  { rel: "inference/rapidocr", outBase: "rapidocr" },
  { rel: "inference/onnxtools", outBase: "onnxtools" },
  { rel: "inference/grounded-sam2", outBase: "grounded-sam2" },
  { rel: "inference/sam3", outBase: "sam3" },
  { rel: "trainer/ultralytics", outBase: "trainer-ultralytics" },
  { rel: "trainer/libreyolo", outBase: "trainer-libreyolo" },
  { rel: "notification-channel/feishu-dm", outBase: "feishu-dm" },
  { rel: "notification-channel/dingtalk-dm", outBase: "dingtalk-dm" },
  { rel: "notification-channel/wecom-dm", outBase: "wecom-dm" },
  { rel: "format-adapter/labelme-json", outBase: "labelme-json" },
];

if (!fs.existsSync(PLUGINS_DIR)) {
  console.error(
    `[sync-official-plugins] 未找到本地官方插件仓库目录：${PLUGINS_DIR}\n` +
      `请通过环境变量 YOAO_PLUGINS_DIR 指定本地 YOAO-Plugins 路径。`,
  );
  process.exit(1);
}

fs.mkdirSync(OUTPUT_DIR, { recursive: true });
const written = new Set();

for (const entry of PLUGIN_ICON_MAP) {
  const pluginDir = path.join(PLUGINS_DIR, entry.rel);
  let matchedFile = null;
  for (const ext of ["png", "webp", "svg"]) {
    const candidate = path.join(pluginDir, `icon.${ext}`);
    if (fs.existsSync(candidate)) {
      matchedFile = { candidate, ext };
      break;
    }
  }
  if (!matchedFile) {
    console.warn(`[sync-official-plugins] skip ${entry.rel}: 未发现 icon.{png,webp,svg}`);
    continue;
  }
  const stat = fs.statSync(matchedFile.candidate);
  if (stat.size > MAX_ICON_BYTES) {
    console.error(
      `[sync-official-plugins] ${entry.rel}/icon.${matchedFile.ext} (${stat.size}B) 超过 64KB 限制`,
    );
    process.exit(1);
  }
  const destName = `${entry.outBase}.${matchedFile.ext}`;
  fs.copyFileSync(matchedFile.candidate, path.join(OUTPUT_DIR, destName));
  written.add(destName);
}

for (const existing of fs.readdirSync(OUTPUT_DIR)) {
  if (!written.has(existing)) {
    fs.unlinkSync(path.join(OUTPUT_DIR, existing));
  }
}

console.log(
  `✓ sync-official-plugins: 已从 ${PLUGINS_DIR} 离线同步 ${written.size} 个官方插件图标至 apps/web/public/plugin-icons/`,
);
