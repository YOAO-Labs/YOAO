import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  auditBinaryRelocatability,
  bundleSharedAssets,
  copyTree,
  desktopDir,
  hasCommand,
  hasFlag,
  integrateRuntimeIntoResources,
  normalizeReleaseArch,
  parseArg,
  repoRoot,
  scanTreeForCredentialLeaks,
  sha256File,
  writeSha256Sidecar,
} from "./package-common.mjs";

if (process.platform !== "linux") {
  console.error("package-linux-appimage.mjs requires Linux");
  process.exit(1);
}

const outDir = path.resolve(parseArg("--out-dir", path.join(desktopDir, "release-linux")));
const appVersion = parseArg(
  "--version",
  JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version,
);
const runtimeDirArg = parseArg("--runtime-dir", process.env.YOAO_DESKTOP_RUNTIME_DIR);
const appimagetoolBin = parseArg("--appimagetool", process.env.APPIMAGETOOL_BIN || "appimagetool");
const gpgKeyId = parseArg("--gpg-key", process.env.YOAO_GPG_KEY_ID || "");
const gpgPassphraseFile = parseArg(
  "--gpg-passphrase-file",
  process.env.YOAO_GPG_PASSPHRASE_FILE || "",
);
const gpgPassphrase = process.env.YOAO_GPG_PASSPHRASE || "";
const strictRelease = hasFlag("--strict-release");

const electronDistSrc = path.join(desktopDir, "node_modules/electron/dist");
const desktopDistSrc = path.join(desktopDir, "dist");
const webDistSrc = path.join(repoRoot, "apps/web/dist");
const webIndexSrc = path.join(webDistSrc, "index.html");
const yoaoHostSrc = path.join(repoRoot, "native/target/release/yoao-host");

for (const required of [electronDistSrc, desktopDistSrc, webIndexSrc, yoaoHostSrc]) {
  if (!fs.existsSync(required)) {
    console.error(`Missing required build artifact: ${required}`);
    process.exit(1);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
const appDir = path.join(outDir, "YOAO-Personal.AppDir");
fs.mkdirSync(appDir, { recursive: true });
copyTree(electronDistSrc, appDir);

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
copyTree(desktopDistSrc, path.join(bundledAppDir, "dist"));
copyTree(webDistSrc, path.join(resourcesDir, "web-dist"));

fs.mkdirSync(path.join(resourcesDir, "bin"), { recursive: true });
const bundledHostPath = path.join(resourcesDir, "bin/yoao-host");
fs.copyFileSync(yoaoHostSrc, bundledHostPath);
fs.chmodSync(bundledHostPath, 0o755);

const sharedAssets = bundleSharedAssets(resourcesDir);
const runtimeIntegration = integrateRuntimeIntoResources(resourcesDir, runtimeDirArg, "linux");

const pngIconSrc = path.join(resourcesDir, "icons", "yoao-personal.png");
if (fs.existsSync(pngIconSrc)) {
  fs.copyFileSync(pngIconSrc, path.join(appDir, "yoao-personal.png"));
  fs.copyFileSync(pngIconSrc, path.join(appDir, ".DirIcon"));
  const hicolorDir = path.join(appDir, "usr/share/icons/hicolor/512x512/apps");
  fs.mkdirSync(hicolorDir, { recursive: true });
  fs.copyFileSync(pngIconSrc, path.join(hicolorDir, "yoao-personal.png"));
}

const uninstallScriptPath = path.join(resourcesDir, "bin", "yoao-uninstall.sh");
fs.writeFileSync(
  uninstallScriptPath,
  [
    "#!/bin/sh",
    "set -eu",
    "# YOAO Personal Desktop safe uninstaller: preserves user data by default and never deletes authorized originals.",
    'APP_PATH="${1:-}"',
    'DATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/YOAO Personal"',
    'if [ -n "$APP_PATH" ] && [ -e "$APP_PATH" ]; then',
    '  rm -rf "$APP_PATH"',
    "fi",
    'echo "YOAO Personal application removed. User data preserved at: $DATA_DIR"',
    'echo "Authorized original folders are never touched."',
  ].join("\n") + "\n",
  { mode: 0o755 },
);

const complianceBlockers = [...runtimeIntegration.complianceBlockers];
const hostReloc = auditBinaryRelocatability(bundledHostPath, "linux");
if (!hostReloc.relocatable) {
  complianceBlockers.push(...hostReloc.issues.map((i) => `yoao-host:${i}`));
}

const hasAppImageTool =
  (path.isAbsolute(appimagetoolBin) && fs.existsSync(appimagetoolBin)) ||
  hasCommand(appimagetoolBin);
if (!hasAppImageTool) {
  complianceBlockers.push("missing_appimagetool");
}
if (!gpgKeyId) {
  complianceBlockers.push("unsigned_gpg_key_missing");
}

const credentialLeaks = scanTreeForCredentialLeaks(resourcesDir);
if (credentialLeaks.length > 0) {
  complianceBlockers.push(...credentialLeaks.map((f) => `credential_leak:${f}`));
}

const signing = gpgKeyId ? "verified_gpg" : "unsigned_local_dev";
const releaseEligible = signing === "verified_gpg" && complianceBlockers.length === 0;

fs.writeFileSync(
  path.join(resourcesDir, "release-metadata.json"),
  JSON.stringify(
    {
      name: "YOAO Personal",
      version: appVersion,
      platform: "linux",
      arch: process.arch,
      signing,
      notarization: "not_applicable",
      releaseEligible,
      runtimeIncluded: runtimeIntegration.runtimeIncluded,
      complianceBlockers,
      bundledComponents: [
        "electron-35",
        "apps/desktop",
        "apps/web",
        "yoao-host",
        ...sharedAssets,
        ...runtimeIntegration.bundledComponents,
      ],
      licenses: {
        electron: "MIT",
        yoao: "Repository LICENSE",
        icc: "CC0-1.0",
        postgresql: "PostgreSQL License",
        ffmpeg: runtimeIntegration.runtimeManifest?.components?.ffmpeg?.license,
        ffprobe: runtimeIntegration.runtimeManifest?.components?.ffprobe?.license,
        valkey: "BSD-3-Clause",
      },
    },
    null,
    2,
  ) + "\n",
);

const appRunPath = path.join(appDir, "AppRun");
fs.writeFileSync(
  appRunPath,
  '#!/bin/sh\nHERE="$(dirname "$(readlink -f "$0")")"\nexport YOAO_DESKTOP_RESOURCES_DIR="$HERE/resources"\nexec "$HERE/electron" "$@"\n',
  { mode: 0o755 },
);

fs.writeFileSync(
  path.join(appDir, "yoao-personal.desktop"),
  [
    "[Desktop Entry]",
    "Type=Application",
    "Name=YOAO Personal",
    "Comment=Local-first multimodal annotation workbench",
    "Icon=yoao-personal",
    "Exec=AppRun %U",
    "Categories=Graphics;Science;",
    "Terminal=false",
  ].join("\n") + "\n",
);

const releaseArch = normalizeReleaseArch(process.arch);
let artifactPath;
let format;
if (hasAppImageTool) {
  artifactPath = path.join(outDir, `yoao-desktop-${appVersion}-linux-${releaseArch}.AppImage`);
  execFileSync(appimagetoolBin, [appDir, artifactPath], {
    env: { ...process.env, ARCH: process.arch === "x64" ? "x86_64" : process.arch },
  });
  format = "appimage";
} else {
  artifactPath = path.join(outDir, `yoao-desktop-${appVersion}-linux-${releaseArch}.AppDir.tar.gz`);
  execFileSync("tar", ["-czf", artifactPath, "-C", outDir, "YOAO-Personal.AppDir"]);
  format = "appdir_tar_gz";
}

const stat = fs.statSync(artifactPath);
const digest = sha256File(artifactPath);
const sha256Path = writeSha256Sidecar(artifactPath, digest);

let signaturePath = null;
let publicKeyPath = null;
if (gpgKeyId) {
  signaturePath = `${artifactPath}.asc`;
  const gpgArgs = ["--batch", "--yes", "--armor", "--detach-sign", "--local-user", gpgKeyId];
  const gpgExecOpts = {};
  if (gpgPassphraseFile) {
    gpgArgs.push("--pinentry-mode", "loopback", "--passphrase-file", gpgPassphraseFile);
  } else if (gpgPassphrase) {
    gpgArgs.push("--pinentry-mode", "loopback", "--passphrase-fd", "0");
    gpgExecOpts.input = `${gpgPassphrase}\n`;
  }
  gpgArgs.push("--output", signaturePath, artifactPath);
  execFileSync("gpg", gpgArgs, gpgExecOpts);
  execFileSync("gpg", ["--batch", "--verify", signaturePath, artifactPath], { stdio: "ignore" });
  publicKeyPath = path.join(outDir, "YOAO-RELEASE-KEY.asc");
  execFileSync("gpg", [
    "--batch",
    "--yes",
    "--armor",
    "--export",
    "--output",
    publicKeyPath,
    gpgKeyId,
  ]);
}

process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      format,
      appDir,
      artifactPath,
      sha256Path,
      signaturePath,
      publicKeyPath,
      sizeBytes: stat.size,
      sha256: digest,
      appVersion,
      arch: releaseArch,
      signing,
      notarization: "not_applicable",
      runtimeIncluded: runtimeIntegration.runtimeIncluded,
      complianceBlockers,
      releaseEligible,
    },
    null,
    2,
  ) + "\n",
);

if (strictRelease && !releaseEligible) {
  console.error(
    `Strict release gate failed for Linux package: blockers=${complianceBlockers.join(", ")}`,
  );
  process.exit(1);
}
