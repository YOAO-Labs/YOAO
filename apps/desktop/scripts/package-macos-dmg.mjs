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

function copyTree(src, dst) {
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
}

if (process.platform !== "darwin") {
  console.error("package-macos-dmg.mjs requires macOS (darwin)");
  process.exit(1);
}

const outDir = path.resolve(parseArg("--out-dir", path.join(desktopDir, "release-macos")));
const appVersion = parseArg(
  "--version",
  JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version,
);
const electronAppSrc = path.join(desktopDir, "node_modules/electron/dist/Electron.app");
const desktopDistSrc = path.join(desktopDir, "dist");
const webDistSrc = path.join(repoRoot, "apps/web/dist");
const yoaoHostSrc = path.join(repoRoot, "native/target/release/yoao-host");

for (const required of [electronAppSrc, desktopDistSrc, webDistSrc, yoaoHostSrc]) {
  if (!fs.existsSync(required)) {
    console.error(`Missing required build artifact: ${required}`);
    process.exit(1);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
const stagingDir = path.join(outDir, "dmg-staging");
const appBundleDir = path.join(stagingDir, "YOAO Personal.app");
fs.mkdirSync(stagingDir, { recursive: true });

copyTree(electronAppSrc, appBundleDir);

const resourcesDir = path.join(appBundleDir, "Contents/Resources");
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
copyTree(desktopDistSrc, path.join(bundledAppDir, "dist"));
copyTree(webDistSrc, path.join(resourcesDir, "web-dist"));
fs.mkdirSync(path.join(resourcesDir, "bin"), { recursive: true });
fs.copyFileSync(yoaoHostSrc, path.join(resourcesDir, "bin/yoao-host"));
fs.chmodSync(path.join(resourcesDir, "bin/yoao-host"), 0o755);

fs.writeFileSync(
  path.join(resourcesDir, "release-metadata.json"),
  JSON.stringify(
    {
      name: "YOAO Personal",
      version: appVersion,
      platform: "darwin",
      arch: process.arch,
      signing: "unsigned_local_dev",
      notarization: "unnotarized_local_dev",
      releaseEligible: false,
      bundledComponents: ["electron-35", "apps/desktop", "apps/web", "yoao-host"],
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

const plistPath = path.join(appBundleDir, "Contents/Info.plist");
execFileSync("/usr/libexec/PlistBuddy", [
  "-c",
  "Set :CFBundleDisplayName YOAO Personal",
  plistPath,
]);
execFileSync("/usr/libexec/PlistBuddy", ["-c", "Set :CFBundleName YOAO Personal", plistPath]);
execFileSync("/usr/libexec/PlistBuddy", [
  "-c",
  "Set :CFBundleIdentifier ai.yoao.personal.desktop",
  plistPath,
]);
execFileSync("/usr/libexec/PlistBuddy", [
  "-c",
  `Set :CFBundleShortVersionString ${appVersion}`,
  plistPath,
]);
execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleVersion ${appVersion}`, plistPath]);

fs.symlinkSync("/Applications", path.join(stagingDir, "Applications"));

const dmgPath = path.join(outDir, `YOAO-Personal-${appVersion}-mac-${process.arch}.dmg`);
execFileSync("hdiutil", [
  "create",
  "-volname",
  "YOAO Personal",
  "-srcfolder",
  stagingDir,
  "-ov",
  "-format",
  "UDZO",
  dmgPath,
]);
execFileSync("hdiutil", ["verify", dmgPath]);

const stat = fs.statSync(dmgPath);
const result = {
  ok: true,
  dmgPath,
  sizeBytes: stat.size,
  sha256: sha256File(dmgPath),
  appVersion,
  arch: process.arch,
  signing: "unsigned_local_dev",
  notarization: "unnotarized_local_dev",
  releaseEligible: false,
};
process.stdout.write(JSON.stringify(result, null, 2) + "\n");
