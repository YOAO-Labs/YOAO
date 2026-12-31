import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLocalWindowSecurityHeaders,
  buildPluginSandboxCsp,
  getVerifiedChromiumSwitches,
  GpuProfileStore,
  isPluginSandboxUrl,
  PLUGIN_SANDBOX_SCRIPT_HASH,
  PLUGIN_SANDBOX_STYLE_HASH,
} from "./graphicsPolicy.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("D4a-3 local window COOP/COEP & CSP headers", () => {
  const origin = "http://127.0.0.1:18080";

  it("injects COOP, COEP, CORP, readable CORS headers, and yoao-asset CSP only for local origin", () => {
    const updated = buildLocalWindowSecurityHeaders(
      { "content-type": ["text/html"], "cross-origin-opener-policy": ["unsafe-none"] },
      "http://127.0.0.1:18080/projects/1",
      origin,
    );
    expect(updated).not.toBeNull();
    expect(updated!["Cross-Origin-Opener-Policy"]).toEqual(["same-origin"]);
    expect(updated!["cross-origin-opener-policy"]).toBeUndefined();
    expect(updated!["Cross-Origin-Embedder-Policy"]).toEqual(["require-corp"]);
    expect(updated!["Cross-Origin-Resource-Policy"]).toEqual(["same-origin"]);
    expect(updated!["Access-Control-Expose-Headers"][0]).toContain("X-Original-Content-Id");
    expect(updated!["Content-Security-Policy"][0]).toContain("yoao-asset:");
    expect(updated!["Content-Security-Policy"][0]).toContain("ws://127.0.0.1:18080");
  });

  it("applies default-deny CSP and preserves COEP/CORP for /plugin-sandbox.html", () => {
    expect(isPluginSandboxUrl("http://127.0.0.1:18080/plugin-sandbox.html", origin)).toBe(true);
    expect(isPluginSandboxUrl("http://127.0.0.1:18080/plugin-sandbox.html?x=1", origin)).toBe(
      false,
    );
    expect(isPluginSandboxUrl("http://127.0.0.1:18080/projects/1", origin)).toBe(false);

    const headers = buildLocalWindowSecurityHeaders(
      {},
      "http://127.0.0.1:18080/plugin-sandbox.html",
      origin,
    );
    expect(headers).not.toBeNull();
    expect(headers!["Cross-Origin-Embedder-Policy"]).toEqual(["require-corp"]);
    expect(headers!["Cross-Origin-Resource-Policy"]).toEqual(["same-origin"]);
    expect(headers!["Referrer-Policy"]).toEqual(["no-referrer"]);
    const csp = headers!["Content-Security-Policy"][0];
    expect(csp).toBe(buildPluginSandboxCsp());
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("worker-src blob:");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("yoao-asset:");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");

    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const sandboxHtml = readFileSync(
      path.join(repoRoot, "apps/web/public/plugin-sandbox.html"),
      "utf8",
    );
    const styleMatch = sandboxHtml.match(/<style>([\s\S]*?)<\/style>/);
    const scriptMatch = sandboxHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(styleMatch).not.toBeNull();
    expect(scriptMatch).not.toBeNull();
    const actualStyleHash =
      "sha256-" + createHash("sha256").update(styleMatch![1], "utf8").digest("base64");
    const actualScriptHash =
      "sha256-" + createHash("sha256").update(scriptMatch![1], "utf8").digest("base64");
    expect(PLUGIN_SANDBOX_STYLE_HASH).toBe(actualStyleHash);
    expect(PLUGIN_SANDBOX_SCRIPT_HASH).toBe(actualScriptHash);

    const nginxConf = readFileSync(path.join(repoRoot, "infra/docker/nginx.conf"), "utf8");
    expect(nginxConf).toContain(actualStyleHash);
    expect(nginxConf).toContain(actualScriptHash);
  });

  it("never alters headers for external presigned URLs, Turnstile, team Web, or other ports", () => {
    expect(
      buildLocalWindowSecurityHeaders({}, "https://challenges.cloudflare.com/turnstile", origin),
    ).toBeNull();
    expect(
      buildLocalWindowSecurityHeaders(
        {},
        "https://s3.example.com/bucket/key?X-Amz-Signature=1",
        origin,
      ),
    ).toBeNull();
    expect(
      buildLocalWindowSecurityHeaders({}, "https://team.yoao.example/overview", origin),
    ).toBeNull();
    expect(buildLocalWindowSecurityHeaders({}, "http://127.0.0.1:9999/other", origin)).toBeNull();
  });
});

describe("D4a-3 verified GPU switches and crash-loop conservative fallback", () => {
  it("selects platform-verified hardware switches and universal conservative fallback", () => {
    expect(getVerifiedChromiumSwitches("darwin", "hardware")).toEqual([
      { name: "use-angle", value: "metal" },
      { name: "enable-features", value: "Metal,VideoToolboxVideoDecoder" },
    ]);
    expect(getVerifiedChromiumSwitches("win32", "hardware")).toEqual([
      { name: "use-angle", value: "d3d11" },
      { name: "enable-features", value: "D3D11VideoDecoder,MediaFoundationVideoDecoder" },
    ]);
    expect(getVerifiedChromiumSwitches("linux", "hardware")).toEqual([
      { name: "use-angle", value: "gl" },
      { name: "enable-features", value: "Vulkan,VaapiVideoDecodeLinuxGL" },
      { name: "enable-unsafe-webgpu" },
    ]);
    const conservative = getVerifiedChromiumSwitches("darwin", "conservative");
    expect(conservative.map((s) => s.name)).toContain("disable-gpu-compositing");
    expect(conservative.map((s) => s.name)).toContain("disable-accelerated-video-decode");
    expect(conservative.find((s) => s.name === "use-angle")?.value).toBe("swiftshader");
  });

  it("persists conservative fallback after consecutive GPU crashes without relaunch loops", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "yoao-gpu-profile-"));
    tempDirs.push(dir);

    const store1 = new GpuProfileStore({ stateDir: dir, platform: "darwin" });
    expect(store1.getProfile().mode).toBe("hardware");

    const clean = store1.recordGpuProcessGone("clean-exit");
    expect(clean.switchedToConservative).toBe(false);
    expect(clean.profile.consecutiveCrashes).toBe(0);

    const crash1 = store1.recordGpuProcessGone("crashed");
    expect(crash1.switchedToConservative).toBe(false);
    expect(crash1.shouldRelaunchConservative).toBe(false);
    expect(crash1.profile.mode).toBe("hardware");
    expect(crash1.profile.consecutiveCrashes).toBe(1);

    const crash2 = store1.recordGpuProcessGone("crashed");
    expect(crash2.switchedToConservative).toBe(true);
    expect(crash2.shouldRelaunchConservative).toBe(true);
    expect(crash2.profile.mode).toBe("conservative");
    expect(crash2.profile.consecutiveCrashes).toBe(2);

    const store2 = new GpuProfileStore({ stateDir: dir, platform: "darwin" });
    expect(store2.getProfile().mode).toBe("conservative");
    expect(store2.getSwitches().find((s) => s.name === "use-angle")?.value).toBe("swiftshader");

    const crash3 = store2.recordGpuProcessGone("oom");
    expect(crash3.switchedToConservative).toBe(false);
    expect(crash3.shouldRelaunchConservative).toBe(false);
    expect(crash3.profile.mode).toBe("conservative");

    const healthy = store2.markHealthy();
    expect(healthy.consecutiveCrashes).toBe(0);
    expect(healthy.mode).toBe("conservative");

    const reset = store2.resetToHardware();
    expect(reset.mode).toBe("hardware");
    expect(reset.consecutiveCrashes).toBe(0);
  });
});
