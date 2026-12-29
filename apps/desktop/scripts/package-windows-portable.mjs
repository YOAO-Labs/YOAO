import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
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

if (process.platform !== "win32") {
  console.error("package-windows-portable.mjs requires Windows (win32)");
  process.exit(1);
}

const outDir = path.resolve(parseArg("--out-dir", path.join(desktopDir, "release-win")));
const appVersion = parseArg(
  "--version",
  JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version,
);
const runtimeDirArg = parseArg("--runtime-dir", process.env.YOAO_DESKTOP_RUNTIME_DIR);
const certSha1 = parseArg("--cert-sha1", process.env.WIN_SIGN_CERT_SHA1 || "");
const timestampUrl = parseArg(
  "--timestamp-url",
  process.env.WIN_SIGN_TIMESTAMP_URL || "http://timestamp.digicert.com",
);
const makensisBin = parseArg("--makensis", process.env.MAKENSIS_BIN || "makensis");
const strictRelease = hasFlag("--strict-release");

const electronDistSrc = path.join(desktopDir, "node_modules/electron/dist");
const desktopDistSrc = path.join(desktopDir, "dist");
const webDistSrc = path.join(repoRoot, "apps/web/dist");
const webIndexSrc = path.join(webDistSrc, "index.html");
const yoaoHostSrc = path.join(repoRoot, "native/target/release/yoao-host.exe");
const nsisScript = path.join(desktopDir, "packaging/yoao-personal.nsi");

for (const required of [electronDistSrc, desktopDistSrc, webIndexSrc, yoaoHostSrc]) {
  if (!fs.existsSync(required)) {
    console.error(`Missing required build artifact: ${required}`);
    process.exit(1);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
const releaseArch = normalizeReleaseArch(process.arch);
const stageName = `yoao-desktop-${appVersion}-windows-${releaseArch}`;
const stageDir = path.join(outDir, stageName);
fs.mkdirSync(stageDir, { recursive: true });
copyTree(electronDistSrc, stageDir);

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
copyTree(desktopDistSrc, path.join(bundledAppDir, "dist"));
copyTree(webDistSrc, path.join(resourcesDir, "web-dist"));

fs.mkdirSync(path.join(resourcesDir, "bin"), { recursive: true });
const bundledHostPath = path.join(resourcesDir, "bin/yoao-host.exe");
fs.copyFileSync(yoaoHostSrc, bundledHostPath);

const sharedAssets = bundleSharedAssets(resourcesDir);
const runtimeIntegration = integrateRuntimeIntoResources(resourcesDir, runtimeDirArg, "win32");

const complianceBlockers = [...runtimeIntegration.complianceBlockers];

if (runtimeIntegration.runtimeIncluded) {
  const runtimeDir = path.join(resourcesDir, "runtime");
  const hasVcRuntime =
    fs.existsSync(path.join(stageDir, "vcruntime140.dll")) ||
    fs.existsSync(path.join(runtimeDir, "infra", "postgres", "bin", "vcruntime140.dll")) ||
    fs.existsSync(path.join(runtimeDir, "infra", "dotnet", "vcruntime140.dll"));
  if (!hasVcRuntime) {
    complianceBlockers.push("windows_vcredist_dll_closure_unverified");
  }
}

const hasMakensis =
  (path.isAbsolute(makensisBin) && fs.existsSync(makensisBin)) || hasCommand(makensisBin);
if (!hasMakensis) {
  complianceBlockers.push("missing_makensis_windows_installer");
}
if (!certSha1) {
  complianceBlockers.push("unsigned_authenticode_certificate_missing");
}

const credentialLeaks = scanTreeForCredentialLeaks(resourcesDir);
if (credentialLeaks.length > 0) {
  complianceBlockers.push(...credentialLeaks.map((f) => `credential_leak:${f}`));
}

function signAuthenticode(targetFile) {
  execFileSync("signtool.exe", [
    "sign",
    "/sha1",
    certSha1,
    "/fd",
    "SHA256",
    "/tr",
    timestampUrl,
    "/td",
    "SHA256",
    targetFile,
  ]);
  execFileSync("signtool.exe", ["verify", "/pa", "/v", targetFile], { stdio: "ignore" });
}

let signing = "unsigned_local_dev";
if (certSha1) {
  signAuthenticode(path.join(stageDir, "electron.exe"));
  signAuthenticode(bundledHostPath);
  signing = "verified_authenticode";
}

const releaseEligible =
  signing === "verified_authenticode" && hasMakensis && complianceBlockers.length === 0;

fs.writeFileSync(
  path.join(resourcesDir, "release-metadata.json"),
  JSON.stringify(
    {
      name: "YOAO Personal",
      version: appVersion,
      platform: "win32",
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
        "yoao-host.exe",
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
        garnet: "MIT + Microsoft .NET Runtime",
      },
    },
    null,
    2,
  ) + "\n",
);

const zipPath = path.join(outDir, `${stageName}-portable.zip`);
const winTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
execFileSync(winTar, ["-a", "-cf", zipPath, "-C", outDir, stageName]);
const zipDigest = sha256File(zipPath);
const zipSha256Path = writeSha256Sidecar(zipPath, zipDigest);

let installerPath = null;
let installerDigest = null;
let installerSha256Path = null;
if (hasMakensis && fs.existsSync(nsisScript)) {
  installerPath = path.join(outDir, `${stageName}-setup.exe`);
  execFileSync(makensisBin, [
    `/DAPP_VERSION=${appVersion}`,
    `/DSTAGE_DIR=${stageDir}`,
    `/DOUT_FILE=${installerPath}`,
    nsisScript,
  ]);
  if (certSha1) {
    signAuthenticode(installerPath);
  }
  installerDigest = sha256File(installerPath);
  installerSha256Path = writeSha256Sidecar(installerPath, installerDigest);
}

const stat = fs.statSync(zipPath);
process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      format: installerPath ? "nsis_installer_and_portable_zip" : "portable_zip",
      stageDir,
      artifactPath: zipPath,
      sha256Path: zipSha256Path,
      sizeBytes: stat.size,
      sha256: zipDigest,
      installerPath,
      installerSha256: installerDigest,
      installerSha256Path,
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
    `Strict release gate failed for Windows package: blockers=${complianceBlockers.join(", ")}`,
  );
  process.exit(1);
}
