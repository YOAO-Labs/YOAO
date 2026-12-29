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

if (process.platform !== "darwin") {
  console.error("package-macos-dmg.mjs requires macOS (darwin)");
  process.exit(1);
}

const outDir = path.resolve(parseArg("--out-dir", path.join(desktopDir, "release-macos")));
const appVersion = parseArg(
  "--version",
  JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version,
);
const releaseArch = normalizeReleaseArch(process.arch);
const shortBundleVersion = appVersion.split("-")[0];
const runtimeDirArg = parseArg("--runtime-dir", process.env.YOAO_DESKTOP_RUNTIME_DIR);
const strictRelease = hasFlag("--strict-release");
const signingIdentity = parseArg("--sign-identity", process.env.APPLE_SIGNING_IDENTITY) || "";
const notaryProfile = parseArg("--notary-profile", process.env.APPLE_NOTARY_PROFILE) || "";

const electronAppSrc = path.join(desktopDir, "node_modules/electron/dist/Electron.app");
const desktopDistSrc = path.join(desktopDir, "dist");
const webDistSrc = path.join(repoRoot, "apps/web/dist");
const webIndexSrc = path.join(webDistSrc, "index.html");
const yoaoHostSrc = path.join(repoRoot, "native/target/release/yoao-host");
const entitlementsPath = path.join(desktopDir, "packaging/entitlements.mac.plist");

for (const required of [electronAppSrc, desktopDistSrc, webIndexSrc, yoaoHostSrc]) {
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
const bundledHostPath = path.join(resourcesDir, "bin/yoao-host");
fs.copyFileSync(yoaoHostSrc, bundledHostPath);
fs.chmodSync(bundledHostPath, 0o755);

const sharedAssets = bundleSharedAssets(resourcesDir);
const runtimeIntegration = integrateRuntimeIntoResources(resourcesDir, runtimeDirArg, "darwin");

let hasIcns = false;
const pngIconPath = path.join(resourcesDir, "icons", "yoao-personal.png");
if (fs.existsSync(pngIconPath) && hasCommand("sips") && hasCommand("iconutil")) {
  const iconsetDir = path.join(outDir, "YOAO.iconset");
  fs.mkdirSync(iconsetDir, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    execFileSync("sips", [
      "-z",
      String(size),
      String(size),
      pngIconPath,
      "--out",
      path.join(iconsetDir, `icon_${size}x${size}.png`),
    ]);
    if (size <= 256) {
      const doubled = size * 2;
      execFileSync("sips", [
        "-z",
        String(doubled),
        String(doubled),
        pngIconPath,
        "--out",
        path.join(iconsetDir, `icon_${size}x${size}@2x.png`),
      ]);
    }
  }
  const icnsTarget = path.join(resourcesDir, "yoao-personal.icns");
  execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", icnsTarget]);
  fs.rmSync(iconsetDir, { recursive: true, force: true });
  hasIcns = true;
}

const complianceBlockers = [...runtimeIntegration.complianceBlockers];
const sourceDigest = runtimeIntegration.runtimeManifest?.components?.ffmpeg?.sourceSha256;
if (sourceDigest) {
  const source = path.join(resourcesDir, "runtime", "ffmpeg-source.zip");
  if (sha256File(source) !== sourceDigest) throw new Error("FFmpeg source archive digest mismatch");
  const archive = path.join(
    outDir,
    `yoao-desktop-${appVersion}-macos-${releaseArch}-ffmpeg-source.zip`,
  );
  fs.renameSync(source, archive);
  writeSha256Sidecar(archive, sourceDigest);
}

const hostReloc = auditBinaryRelocatability(bundledHostPath, "darwin");
if (!hostReloc.relocatable) {
  complianceBlockers.push(...hostReloc.issues.map((i) => `yoao-host:${i}`));
}

const credentialLeaks = scanTreeForCredentialLeaks(resourcesDir);
if (credentialLeaks.length > 0) {
  complianceBlockers.push(...credentialLeaks.map((f) => `credential_leak:${f}`));
}

let signing = "unsigned_local_dev";
let notarization = "unnotarized_local_dev";

if (!signingIdentity) {
  complianceBlockers.push("unsigned_developer_id_certificate_missing");
}
if (!notaryProfile) {
  complianceBlockers.push("unnotarized_apple_notary_profile_missing");
}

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
  `Set :CFBundleShortVersionString ${shortBundleVersion}`,
  plistPath,
]);
execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleVersion ${appVersion}`, plistPath]);
if (hasIcns) {
  execFileSync("/usr/libexec/PlistBuddy", [
    "-c",
    "Set :CFBundleIconFile yoao-personal.icns",
    plistPath,
  ]);
}

function writeReleaseMetadata() {
  const releaseEligible =
    signing === "verified_developer_id" &&
    notarization === "notarized" &&
    complianceBlockers.length === 0;
  const meta = {
    name: "YOAO Personal",
    version: appVersion,
    platform: "darwin",
    arch: releaseArch,
    signing,
    notarization,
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
  };
  fs.writeFileSync(
    path.join(resourcesDir, "release-metadata.json"),
    JSON.stringify(meta, null, 2) + "\n",
  );
  return meta;
}

writeReleaseMetadata();

if (signingIdentity) {
  const signArgs = (target) => [
    "--force",
    "--options",
    "runtime",
    "--timestamp",
    "--entitlements",
    entitlementsPath,
    "--sign",
    signingIdentity,
    target,
  ];
  execFileSync("codesign", signArgs(bundledHostPath));
  execFileSync("codesign", ["--deep", ...signArgs(appBundleDir)]);
  execFileSync("codesign", ["--verify", "--deep", "--strict", appBundleDir]);
  signing = "verified_developer_id";
}

const finalMeta = writeReleaseMetadata();
if (signing === "verified_developer_id") {
  execFileSync("codesign", [
    "--force",
    "--deep",
    "--options",
    "runtime",
    "--timestamp",
    "--entitlements",
    entitlementsPath,
    "--sign",
    signingIdentity,
    appBundleDir,
  ]);
  execFileSync("codesign", ["--verify", "--deep", "--strict", appBundleDir]);
}

fs.symlinkSync("/Applications", path.join(stagingDir, "Applications"));

const dmgPath = path.join(outDir, `yoao-desktop-${appVersion}-macos-${releaseArch}.dmg`);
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

if (signingIdentity) {
  execFileSync("codesign", ["--force", "--timestamp", "--sign", signingIdentity, dmgPath]);
  execFileSync("codesign", ["--verify", "--strict", dmgPath]);
  if (notaryProfile) {
    execFileSync("xcrun", [
      "notarytool",
      "submit",
      dmgPath,
      "--keychain-profile",
      notaryProfile,
      "--wait",
    ]);
    execFileSync("xcrun", ["stapler", "staple", dmgPath]);
    execFileSync("xcrun", ["stapler", "validate", dmgPath]);
    notarization = "notarized";
  }
}

const stat = fs.statSync(dmgPath);
const digest = sha256File(dmgPath);
const sha256Path = writeSha256Sidecar(dmgPath, digest);
const releaseEligible =
  signing === "verified_developer_id" &&
  notarization === "notarized" &&
  complianceBlockers.length === 0;

const result = {
  ok: true,
  dmgPath,
  sha256Path,
  sizeBytes: stat.size,
  sha256: digest,
  appVersion,
  arch: releaseArch,
  signing,
  notarization,
  runtimeIncluded: finalMeta.runtimeIncluded,
  complianceBlockers,
  releaseEligible,
};
process.stdout.write(JSON.stringify(result, null, 2) + "\n");

if (strictRelease && !releaseEligible) {
  console.error(
    `Strict release gate failed for macOS DMG: blockers=${complianceBlockers.join(", ")}`,
  );
  process.exit(1);
}
