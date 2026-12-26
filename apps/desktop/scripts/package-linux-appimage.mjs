import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopDir, "..", "..");

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function hasCommand(cmd) {
  try {
    execFileSync("sh", ["-c", `command -v ${cmd} >/dev/null 2>&1`]);
    return true;
  } catch {
    return false;
  }
}

if (process.platform !== "linux") {
  console.error("package-linux-appimage.mjs requires Linux");
  process.exit(1);
}

const outDir = path.resolve(parseArg("--out-dir", path.join(desktopDir, "release-linux")));
const appVersion = parseArg(
  "--version",
  JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version,
);
const electronDistSrc = path.join(desktopDir, "node_modules/electron/dist");
const desktopDistSrc = path.join(desktopDir, "dist");
const webDistSrc = path.join(repoRoot, "apps/web/dist");
const yoaoHostSrc = path.join(repoRoot, "native/target/release/yoao-host");

for (const required of [electronDistSrc, desktopDistSrc, yoaoHostSrc]) {
  if (!fs.existsSync(required)) {
    console.error(`Missing required build artifact: ${required}`);
    process.exit(1);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
const appDir = path.join(outDir, "YOAO-Personal.AppDir");
fs.mkdirSync(appDir, { recursive: true });
fs.cpSync(electronDistSrc, appDir, { recursive: true, verbatimSymlinks: true });

const resourcesDir = path.join(appDir, "resources");
const defaultAsar = path.join(resourcesDir, "default_app.asar");
if (fs.existsSync(defaultAsar)) {
  fs.rmSync(defaultAsar, { force: true });
}

const bundledAppDir = path.join(resourcesDir, "app");
fs.mkdirSync(bundledAppDir, { recursive: true });
fs.writeFileSync(
  path.join(bundledAppDir, "package.json"),
  JSON.stringify(
    {
      name: "@yoao/desktop",
      version: appVersion,
      main: "dist/main/index.cjs",
      private: true,
    },
    null,
    2,
  ) + "\n",
);
fs.cpSync(desktopDistSrc, path.join(bundledAppDir, "dist"), {
  recursive: true,
  verbatimSymlinks: true,
});
if (fs.existsSync(webDistSrc)) {
  fs.cpSync(webDistSrc, path.join(resourcesDir, "web-dist"), {
    recursive: true,
    verbatimSymlinks: true,
  });
}

fs.mkdirSync(path.join(resourcesDir, "bin"), { recursive: true });
fs.copyFileSync(yoaoHostSrc, path.join(resourcesDir, "bin/yoao-host"));
fs.chmodSync(path.join(resourcesDir, "bin/yoao-host"), 0o755);

fs.writeFileSync(
  path.join(resourcesDir, "release-metadata.json"),
  JSON.stringify(
    {
      name: "YOAO Personal",
      version: appVersion,
      platform: "linux",
      arch: process.arch,
      signing: "unsigned_local_dev",
      notarization: "not_applicable",
      releaseEligible: false,
      bundledComponents: ["electron-35", "apps/desktop", "yoao-host"],
      licenses: {
        electron: "MIT",
        yoao: "Repository LICENSE",
        postgresql: "PostgreSQL License",
        valkey: "BSD-3-Clause",
        rustfs: "Apache-2.0",
      },
    },
    null,
    2,
  ) + "\n",
);

const appRunPath = path.join(appDir, "AppRun");
fs.writeFileSync(
  appRunPath,
  '#!/bin/sh\nHERE="$(dirname "$(readlink -f "$0")")"\nexec "$HERE/electron" "$@"\n',
  { mode: 0o755 },
);

fs.writeFileSync(
  path.join(appDir, "yoao-personal.desktop"),
  [
    "[Desktop Entry]",
    "Type=Application",
    "Name=YOAO Personal",
    "Exec=AppRun %U",
    "Categories=Graphics;Science;",
    "Terminal=false",
  ].join("\n") + "\n",
);

let artifactPath;
let format;
if (hasCommand("appimagetool")) {
  artifactPath = path.join(outDir, `YOAO-Personal-${appVersion}-linux-${process.arch}.AppImage`);
  execFileSync("appimagetool", [appDir, artifactPath], {
    env: { ...process.env, ARCH: process.arch === "x64" ? "x86_64" : process.arch },
  });
  format = "appimage";
} else {
  artifactPath = path.join(
    outDir,
    `YOAO-Personal-${appVersion}-linux-${process.arch}.AppDir.tar.gz`,
  );
  execFileSync("tar", ["-czf", artifactPath, "-C", outDir, "YOAO-Personal.AppDir"]);
  format = "appdir_tar_gz";
}

const stat = fs.statSync(artifactPath);
process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      format,
      appDir,
      artifactPath,
      sizeBytes: stat.size,
      sha256: sha256File(artifactPath),
      appVersion,
      arch: process.arch,
      signing: "unsigned_local_dev",
      notarization: "not_applicable",
      releaseEligible: false,
    },
    null,
    2,
  ) + "\n",
);
