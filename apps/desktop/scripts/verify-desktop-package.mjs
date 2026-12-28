import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hasFlag, parseArg, scanTreeForCredentialLeaks, sha256File } from "./package-common.mjs";

const resourcesDir = parseArg("--resources-dir");
const artifactPath = parseArg("--artifact");
const signaturePath = parseArg("--signature");
const requireReleaseEligible = hasFlag("--require-release-eligible");

const failures = [];
const checks = {};

if (resourcesDir) {
  const resolved = path.resolve(resourcesDir);
  const metaPath = path.join(resolved, "release-metadata.json");
  if (!fs.existsSync(metaPath)) {
    failures.push("missing_release_metadata");
  } else {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    checks.releaseMetadata = meta;
    const isWin = meta.platform === "win32";
    const hostBin = path.join(resolved, "bin", isWin ? "yoao-host.exe" : "yoao-host");
    const webIndex = path.join(resolved, "web-dist", "index.html");
    const iccProfile = path.join(resolved, "assets", "icc", "sRGB-CC0.icc");
    const notices = path.join(resolved, "THIRD-PARTY-NOTICES.txt");
    const appEntry = path.join(resolved, "app", "dist", "main", "index.cjs");

    for (const [label, target] of [
      ["host_binary", hostBin],
      ["web_dist_index", webIndex],
      ["cc0_icc_profile", iccProfile],
      ["third_party_notices", notices],
      ["desktop_main_entry", appEntry],
    ]) {
      const ok = fs.existsSync(target);
      checks[label] = ok;
      if (!ok) failures.push(`missing_${label}`);
    }

    const leaks = scanTreeForCredentialLeaks(resolved);
    checks.credentialLeaks = leaks;
    if (leaks.length > 0) {
      failures.push(...leaks.map((f) => `credential_leak:${f}`));
    }

    if (requireReleaseEligible) {
      if (!meta.releaseEligible) {
        failures.push("not_release_eligible");
      }
      if (!meta.runtimeIncluded) {
        failures.push("runtime_not_included");
      }
      if (Array.isArray(meta.complianceBlockers) && meta.complianceBlockers.length > 0) {
        failures.push(...meta.complianceBlockers.map((b) => `compliance_blocker:${b}`));
      }
    }
  }
}

if (artifactPath) {
  const resolvedArt = path.resolve(artifactPath);
  if (!fs.existsSync(resolvedArt)) {
    failures.push("artifact_missing");
  } else {
    const actualDigest = sha256File(resolvedArt);
    checks.artifactSha256 = actualDigest;
    const sidecar = `${resolvedArt}.sha256`;
    if (fs.existsSync(sidecar)) {
      const expected = fs.readFileSync(sidecar, "utf8").trim().split(/\s+/)[0].toLowerCase();
      checks.sidecarMatches = expected === actualDigest;
      if (!checks.sidecarMatches) {
        failures.push("sha256_sidecar_mismatch");
      }
    } else {
      failures.push("sha256_sidecar_missing");
    }

    if (signaturePath) {
      const resolvedSig = path.resolve(signaturePath);
      if (!fs.existsSync(resolvedSig)) {
        failures.push("signature_file_missing");
      } else {
        try {
          execFileSync("gpg", ["--batch", "--verify", resolvedSig, resolvedArt], {
            stdio: "ignore",
          });
          checks.gpgSignatureVerified = true;
        } catch {
          checks.gpgSignatureVerified = false;
          failures.push("gpg_signature_invalid");
        }
      }
    }
  }
}

const ok = failures.length === 0;
process.stdout.write(JSON.stringify({ ok, failures, checks }, null, 2) + "\n");
if (!ok) {
  process.exit(1);
}
