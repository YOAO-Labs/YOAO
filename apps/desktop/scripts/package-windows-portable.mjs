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

if (process.platform !== "win32") {
  console.error("package-windows-portable.mjs requires Windows (win32)");
  process.exit(1);
}

const outDir = path.resolve(parseArg("--out-dir", path.join(desktopDir, "release-win")));
const appVersion = parseArg(
  "--version",
  JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version,
);
const electronDistSrc = path.join(desktopDir, "node_modules/electron/dist");
const desktopDistSrc = path.join(desktopDir, "dist");
const webDistSrc = path.join(repoRoot, "apps/web/dist");
const yoaoHostSrc = path.join(repoRoot, "native/target/release/yoao-host.exe");

for (const required of [electronDistSrc, desktopDistSrc, yoaoHostSrc]) {
  if (!fs.existsSync(required)) {
    console.error(`Missing required build artifact: ${required}`);
    process.exit(1);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
const stageName = `YOAO-Personal-${appVersion}-win-${process.arch}`;
const stageDir = path.join(outDir, stageName);
fs.mkdirSync(stageDir, { recursive: true });
fs.cpSync(electronDistSrc, stageDir, { recursive: true });

const resourcesDir = path.join(stageDir, "resources");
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
fs.cpSync(desktopDistSrc, path.join(bundledAppDir, "dist"), { recursive: true });
if (fs.existsSync(webDistSrc)) {
  fs.cpSync(webDistSrc, path.join(resourcesDir, "web-dist"), { recursive: true });
}

fs.mkdirSync(path.join(resourcesDir, "bin"), { recursive: true });
fs.copyFileSync(yoaoHostSrc, path.join(resourcesDir, "bin/yoao-host.exe"));

fs.writeFileSync(
  path.join(resourcesDir, "release-metadata.json"),
  JSON.stringify(
    {
      name: "YOAO Personal",
      version: appVersion,
      platform: "win32",
      arch: process.arch,
      signing: "unsigned_local_dev",
      notarization: "not_applicable",
      releaseEligible: false,
      bundledComponents: ["electron-35", "apps/desktop", "yoao-host.exe"],
      licenses: {
        electron: "MIT",
        yoao: "Repository LICENSE",
        postgresql: "PostgreSQL License",
        rustfs: "Apache-2.0",
      },
    },
    null,
    2,
  ) + "\n",
);

const zipPath = path.join(outDir, `${stageName}.zip`);
execFileSync("tar.exe", ["-a", "-cf", zipPath, "-C", outDir, stageName]);

const stat = fs.statSync(zipPath);
process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      format: "portable_zip",
      stageDir,
      artifactPath: zipPath,
      sizeBytes: stat.size,
      sha256: sha256File(zipPath),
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
