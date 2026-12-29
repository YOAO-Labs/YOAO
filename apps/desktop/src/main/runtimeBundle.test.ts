import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_SUPPORTED_MAX_SCHEMA,
  assertPersistedSchemaCompatible,
  discoverBundledRuntime,
  ensureBundledRuntimeConfig,
  readBundledReleaseMetadata,
  resolveBundledHostBinary,
  resolveDefaultDesktopUserDataDir,
  resolveDesktopResourcesDir,
  writePersistedDataSchemaVersion,
} from "./runtimeBundle.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function touch(filePath: string, content = "stub"): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("D4c bundled runtime discovery and startup bootstrap", () => {
  it("resolves packaged resourcesDir even when Electron executable keeps default name (isPackaged=false)", () => {
    const resourcesDir = makeTempDir("yoao-mac-res-");
    expect(
      resolveDesktopResourcesDir({
        processResourcesPath: resourcesDir,
        isPackaged: false,
        platform: "darwin",
      }),
    ).toBeUndefined();

    touch(path.join(resourcesDir, "bin", "yoao-host"));
    expect(
      resolveDesktopResourcesDir({
        processResourcesPath: resourcesDir,
        isPackaged: false,
        platform: "darwin",
      }),
    ).toBe(resourcesDir);

    const winRes = makeTempDir("yoao-win-res-");
    touch(path.join(winRes, "release-metadata.json"), "{}");
    expect(
      resolveDesktopResourcesDir({
        processResourcesPath: winRes,
        isPackaged: false,
        platform: "win32",
      }),
    ).toBe(winRes);

    expect(
      resolveDesktopResourcesDir({
        explicitArg: "/explicit/res",
        envValue: "/env/res",
        processResourcesPath: resourcesDir,
        isPackaged: true,
      }),
    ).toBe("/explicit/res");
  });

  it("resolves bundled yoao-host binary by platform while honoring explicit overrides", () => {
    const resourcesDir = makeTempDir("yoao-res-");
    touch(path.join(resourcesDir, "bin", "yoao-host"));
    touch(path.join(resourcesDir, "bin", "yoao-host.exe"));

    expect(
      resolveBundledHostBinary({
        explicitArg: "/custom/yoao-host",
        envValue: "/env/yoao-host",
        resourcesDir,
        platform: "linux",
      }),
    ).toBe("/custom/yoao-host");

    expect(
      resolveBundledHostBinary({
        envValue: "/env/yoao-host",
        resourcesDir,
        platform: "linux",
      }),
    ).toBe("/env/yoao-host");

    expect(
      resolveBundledHostBinary({
        resourcesDir,
        platform: "linux",
      }),
    ).toBe(path.join(resourcesDir, "bin", "yoao-host"));

    expect(
      resolveBundledHostBinary({
        resourcesDir,
        platform: "win32",
      }),
    ).toBe(path.join(resourcesDir, "bin", "yoao-host.exe"));

    expect(
      resolveBundledHostBinary({
        resourcesDir: null,
        platform: "win32",
      }),
    ).toBe("yoao-host.exe");
  });

  it("discovers complete Linux/macOS runtime payload and bootstraps non-nested runtime-config.json", () => {
    const root = makeTempDir("yoao-bundle-");
    const appDir = path.join(root, "app");
    const resourcesDir = path.join(appDir, "resources");
    const userDataDir = path.join(root, "user-data");

    touch(path.join(resourcesDir, "bin", "yoao-host"));
    touch(path.join(resourcesDir, "web-dist", "index.html"), "<html></html>");
    touch(path.join(resourcesDir, "assets", "icc", "sRGB-CC0.icc"), "icc");
    touch(path.join(resourcesDir, "runtime", "python", "bin", "python"));
    touch(path.join(resourcesDir, "runtime", "bin", "uv"));
    touch(path.join(resourcesDir, "runtime", "media", "bin", "ffmpeg"));
    touch(path.join(resourcesDir, "runtime", "media", "bin", "ffprobe"));
    touch(path.join(resourcesDir, "runtime", "infra", "postgres", "bin", "postgres"));
    const installed = path.join(userDataDir, "runtime", "rustfs", "rustfs");
    touch(installed);
    touch(path.join(resourcesDir, "runtime", "infra", "queue", "valkey-server"));
    touch(path.join(resourcesDir, "runtime", "ops", "yoao-host.py"));

    const discovered = discoverBundledRuntime(resourcesDir, "linux");
    expect(discovered).not.toBeNull();
    expect(discovered!.hasManagedRuntime).toBe(true);
    expect(discovered!.iccProfilePath).toBe(
      path.join(resourcesDir, "assets", "icc", "sRGB-CC0.icc"),
    );

    expect(discovered!.rustfsBinary).toBeNull();
    expect(() => ensureBundledRuntimeConfig({ runtime: discovered!, appDir, userDataDir })).toThrow(
      "RustFS",
    );
    const bootstrapped = ensureBundledRuntimeConfig({
      runtime: { ...discovered!, rustfsBinary: installed },
      appDir,
      userDataDir,
    });
    expect(fs.existsSync(bootstrapped.configPath)).toBe(true);
    expect(fs.existsSync(bootstrapped.envFilePath)).toBe(true);

    const cfg = JSON.parse(fs.readFileSync(bootstrapped.configPath, "utf8")) as {
      schema_version: number;
      program_dir: string;
      data_dir: string;
      cache_dir: string;
      tmp_dir: string;
      managed_infra: {
        enabled: boolean;
        edition: string;
        runtime_mode: string;
        spa_dist_dir: string;
        queue_bin: string;
        s3_bin: string;
      };
    };
    expect(cfg.schema_version).toBe(1);
    expect(cfg.program_dir).toBe(path.join(resourcesDir, "runtime"));
    expect(cfg.data_dir).toBe(path.join(userDataDir, "data"));
    expect(cfg.cache_dir).toBe(path.join(userDataDir, "cache"));
    expect(cfg.tmp_dir).toBe(path.join(userDataDir, "tmp"));
    expect(cfg.managed_infra.s3_bin).toBe(installed);
    expect(cfg.managed_infra.enabled).toBe(true);
    expect(cfg.managed_infra.edition).toBe("personal");
    expect(cfg.managed_infra.runtime_mode).toBe("desktop");
    expect(cfg.managed_infra.spa_dist_dir).toBe(path.join(resourcesDir, "web-dist"));
    expect(cfg.managed_infra.queue_bin).toBe(
      path.join(resourcesDir, "runtime", "infra", "queue", "valkey-server"),
    );

    const envText = fs.readFileSync(bootstrapped.envFilePath, "utf8");
    expect(envText).toContain("YOAO_EDITION=personal");
    expect(envText).toContain("YOAO_RUNTIME=desktop");
    const workerRoles = {
      ASSETS_CELERY_VIDEO_DATABASE_URL: "yoao_asset_media_worker_client",
      ASSETS_CELERY_IMAGE_DATABASE_URL: "yoao_asset_image_worker_client",
      JOBS_DISPATCH_DATABASE_URL: "yoao_jobs_dispatch_relay_client",
      JOBS_PUBLICATION_DATABASE_URL: "yoao_jobs_publication_client",
      EXPORT_EXECUTION_DATABASE_URL: "yoao_export_execution_client",
    };
    const workerUrls = Object.entries(workerRoles).map(([key, role]) => {
      const line = envText.split("\n").find((entry) => entry.startsWith(`${key}=`))!;
      const url = new URL(line.slice(key.length + 1));
      expect(url.username).toBe(role);
      expect(url.host).toBe("127.0.0.1:15432");
      expect(url.pathname).toBe("/yoao");
      expect(url.password).toMatch(/^[a-f0-9]{48}$/);
      return url;
    });
    const passwords = new Set(workerUrls.map((url) => url.password));
    expect(passwords.size).toBe(workerUrls.length);
    expect(passwords.has(bootstrapped.postgresPassword)).toBe(false);
    expect(envText).toContain(`IMAGE_PYRAMID_SRGB_PROFILE=${discovered!.iccProfilePath}`);

    fs.appendFileSync(
      bootstrapped.envFilePath,
      "NOTIFICATION_PUBLICATION_TOKEN_FILE=/tmp/notify.tok\nPLUGIN_DEPLOYER_ALLOW_NO_DOCKER=true\n",
    );
    ensureBundledRuntimeConfig({
      runtime: { ...discovered!, rustfsBinary: installed },
      appDir,
      userDataDir,
    });
    const envAfterRestart = fs.readFileSync(bootstrapped.envFilePath, "utf8");
    expect(envAfterRestart).toContain("NOTIFICATION_PUBLICATION_TOKEN_FILE=/tmp/notify.tok");
    expect(envAfterRestart).toContain("PLUGIN_DEPLOYER_ALLOW_NO_DOCKER=true");
    expect(envAfterRestart).toContain("YOAO_EDITION=personal");
    for (const url of workerUrls) expect(envAfterRestart).toContain(url.href);
  });

  it("requires dotnet runtime alongside Garnet on Windows and discovers net10.0 or manifest queue path", () => {
    const resourcesDir = makeTempDir("yoao-win-res-");
    touch(path.join(resourcesDir, "bin", "yoao-host.exe"));
    touch(path.join(resourcesDir, "web-dist", "index.html"));
    touch(path.join(resourcesDir, "runtime", "python", "python.exe"));
    touch(path.join(resourcesDir, "runtime", "infra", "postgres", "bin", "postgres.exe"));
    touch(path.join(resourcesDir, "runtime", "infra", "rustfs", "rustfs.exe"));
    touch(path.join(resourcesDir, "runtime", "infra", "queue", "net10.0", "GarnetServer.exe"));

    const withoutDotnet = discoverBundledRuntime(resourcesDir, "win32");
    expect(withoutDotnet!.queueBinary).toBe(
      path.join(resourcesDir, "runtime", "infra", "queue", "net10.0", "GarnetServer.exe"),
    );
    expect(withoutDotnet!.hasManagedRuntime).toBe(false);

    fs.mkdirSync(path.join(resourcesDir, "runtime", "infra", "dotnet"), { recursive: true });
    const withDotnet = discoverBundledRuntime(resourcesDir, "win32");
    expect(withDotnet!.hasManagedRuntime).toBe(true);

    const customQueue = path.join(
      resourcesDir,
      "runtime",
      "infra",
      "queue",
      "net11.0",
      "GarnetServer.exe",
    );
    touch(customQueue);
    fs.writeFileSync(
      path.join(resourcesDir, "runtime", "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        platform: "win32",
        arch: "x64",
        generatedAt: "2026-12-28T00:00:00Z",
        components: {
          queue: {
            name: "garnet",
            relativePath: "infra\\queue\\net11.0\\GarnetServer.exe",
            license: "MIT",
            relocatable: true,
          },
        },
        compliance: { ok: true, blockers: [] },
      }),
    );
    const fromManifest = discoverBundledRuntime(resourcesDir, "win32");
    expect(fromManifest!.queueBinary).toBe(customQueue);

    fs.writeFileSync(
      path.join(resourcesDir, "runtime", "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        platform: "win32",
        arch: "x64",
        generatedAt: "2026-12-28T00:00:00Z",
        components: {
          queue: {
            name: "garnet",
            relativePath: "..\\..\\bin\\yoao-host.exe",
            license: "MIT",
            relocatable: true,
          },
        },
        compliance: { ok: true, blockers: [] },
      }),
    );
    const traversalBlocked = discoverBundledRuntime(resourcesDir, "win32");
    expect(traversalBlocked!.queueBinary).toBe(
      path.join(resourcesDir, "runtime", "infra", "queue", "net10.0", "GarnetServer.exe"),
    );
  });

  it("aligns default Windows userData directory with NSIS LOCALAPPDATA\\YOAO Personal unless overridden", () => {
    expect(
      resolveDefaultDesktopUserDataDir({
        platform: "win32",
        localAppData: "C:\\Users\\alice\\AppData\\Local",
        appData: "C:\\Users\\alice\\AppData\\Roaming",
      }),
    ).toBe(path.join("C:\\Users\\alice\\AppData\\Local", "YOAO Personal"));

    expect(
      resolveDefaultDesktopUserDataDir({
        platform: "win32",
        explicitUserDataArg: "C:\\Temp\\custom-ud",
        localAppData: "C:\\Users\\alice\\AppData\\Local",
      }),
    ).toBeUndefined();

    expect(
      resolveDefaultDesktopUserDataDir({
        platform: "darwin",
        localAppData: "/tmp/ignored",
      }),
    ).toBeUndefined();
  });

  it("enforces data schema compatibility guard and reads release metadata safely", () => {
    const dir = makeTempDir("yoao-schema-");
    assertPersistedSchemaCompatible(dir, APP_SUPPORTED_MAX_SCHEMA);

    writePersistedDataSchemaVersion(dir, APP_SUPPORTED_MAX_SCHEMA, "0.1.0");
    assertPersistedSchemaCompatible(dir, APP_SUPPORTED_MAX_SCHEMA);

    writePersistedDataSchemaVersion(dir, APP_SUPPORTED_MAX_SCHEMA + 1, "0.2.0");
    expect(() => assertPersistedSchemaCompatible(dir, APP_SUPPORTED_MAX_SCHEMA)).toThrow(
      /Incompatible data schema/,
    );

    const fallback = readBundledReleaseMetadata(null, "0.1.0");
    expect(fallback.releaseEligible).toBe(false);
    expect(fallback.signing).toBe("unsigned_local_dev");

    const resDir = makeTempDir("yoao-meta-");
    fs.writeFileSync(
      path.join(resDir, "release-metadata.json"),
      JSON.stringify({
        name: "YOAO Personal",
        version: "0.2.0",
        platform: "linux",
        arch: "x64",
        signing: "verified_gpg",
        notarization: "not_applicable",
        releaseEligible: true,
        bundledComponents: ["electron-35", "apps/desktop", "apps/web", "yoao-host", "runtime"],
        runtimeIncluded: true,
        complianceBlockers: [],
        licenses: { yoao: "Repository LICENSE" },
      }),
    );
    const meta = readBundledReleaseMetadata(resDir);
    expect(meta.version).toBe("0.2.0");
    expect(meta.releaseEligible).toBe(true);
    expect(meta.runtimeIncluded).toBe(true);
  });
});
