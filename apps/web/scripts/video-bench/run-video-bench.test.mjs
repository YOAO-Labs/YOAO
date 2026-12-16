import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../e2e/helpers/seed-owner-transport.mjs", () => ({
  closeFixtureTransport: vi.fn(),
  postFixture: vi.fn(),
  prepareFixtureSuite: vi.fn(),
  shutdownFixtureTransport: vi.fn(),
}));

import {
  formatErrorSummary,
  reportFatalError,
  runCli,
  runPreciseFrame,
} from "./run-video-bench.mjs";

const benchDir = resolve(process.cwd(), "scripts/video-bench");

const sampleConfig = {
  preciseFrame: {
    resolutions: [
      {
        id: "1080p-30",
        label: "1080p / 30 fps",
        width: 1920,
        height: 1080,
        fps: 30,
        taskUrlEnv: "VIDEO_BENCH_TASK_1080P_30_URL",
      },
    ],
    scenarios: ["cold-first-frame"],
    budgets: {},
    samples: {},
  },
};

const baseArgs = {
  dryRun: false,
  outDir: "/tmp/video-bench-test",
  baseUrl: "http://127.0.0.1:3100",
  scenario: "precise-frame",
  headed: false,
  strict: false,
  seed: true,
  storageState: null,
  playbackSeconds: 1,
  stabilityOperations: 1,
};

describe("run-video-bench error reporting and cleanup lifecycle", () => {
  it("启动失败 + 清理成功：立即向 stderr 保留带阶段与 cause 的原始错误并完成清理", async () => {
    const events = [];
    const stderrLines = [];
    const rootCause = new Error("channel binary missing at host");
    const launchError = new Error(
      'browserType.launch: Unsupported chromium channel "nonexistent-probe-channel"',
      { cause: rootCause },
    );

    await expect(
      runPreciseFrame(sampleConfig, baseArgs, "test-run-1", {
        prepareSuite: async () => {
          events.push("prepare-suite");
        },
        seedTasks: async () => {
          events.push("seed");
          return { taskUrls: { VIDEO_BENCH_TASK_1080P_30_URL: "/projects/p1/annotate?task=t1" } };
        },
        runMeasurements: async () => {
          events.push("measure");
          throw launchError;
        },
        sendSeedRequest: async (_baseUrl, path) => {
          events.push(`cleanup:${path}`);
          return { ok: true };
        },
        shutdownTransport: async () => {
          events.push("shutdown-transport");
        },
        closeTransport: async () => {
          events.push("close-transport");
        },
        stderr: (line) => {
          events.push("stderr");
          stderrLines.push(line);
        },
      }),
    ).rejects.toBe(launchError);

    expect(events.indexOf("stderr")).toBeGreaterThan(events.indexOf("measure"));
    expect(events.indexOf("stderr")).toBeLessThan(
      events.indexOf("cleanup:/api/v1/__test/seed/cleanup"),
    );
    expect(events).toContain("cleanup:/api/v1/__test/seed/cleanup");
    expect(events).toContain("shutdown-transport");
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toContain("[measure]");
    expect(stderrLines[0]).toContain("nonexistent-probe-channel");
    expect(stderrLines[0]).toContain("cause: channel binary missing at host");
  });

  it("启动失败 + 清理失败：保留双阶段即时 stderr 与完整 AggregateError.errors 及 cause", async () => {
    const stderrLines = [];
    const launchCause = new Error("ENOENT chrome");
    const launchError = new Error("browserType.launch failed", { cause: launchCause });
    const cleanupCause = new Error("HTTP 409 lock wait expired");
    const cleanupError = new Error(
      '/api/v1/__test/seed/cleanup failed: 409 {"detail":{"code":"e2e_seed_video_cleanup_busy"}}',
      { cause: cleanupCause },
    );

    let thrown;
    try {
      await runPreciseFrame(sampleConfig, baseArgs, "test-run-2", {
        prepareSuite: async () => undefined,
        seedTasks: async () => ({
          taskUrls: { VIDEO_BENCH_TASK_1080P_30_URL: "/projects/p1/annotate?task=t1" },
        }),
        runMeasurements: async () => {
          throw launchError;
        },
        sendSeedRequest: async () => {
          throw cleanupError;
        },
        shutdownTransport: async () => undefined,
        closeTransport: async () => undefined,
        stderr: (line) => stderrLines.push(line),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect(thrown.errors).toEqual([launchError, cleanupError]);
    expect(stderrLines).toHaveLength(2);
    expect(stderrLines[0]).toContain("[measure]");
    expect(stderrLines[0]).toContain("browserType.launch failed");
    expect(stderrLines[0]).toContain("cause: ENOENT chrome");
    expect(stderrLines[1]).toContain("[cleanup]");
    expect(stderrLines[1]).toContain("e2e_seed_video_cleanup_busy");
    expect(stderrLines[1]).toContain("cause: HTTP 409 lock wait expired");

    const fatalLines = [];
    reportFatalError(thrown, (line) => fatalLines.push(line));
    expect(fatalLines[0]).toContain("video-bench failed (2 errors):");
    expect(fatalLines[1]).toContain("[0] browserType.launch failed | cause: ENOENT chrome");
    expect(fatalLines[2]).toContain(
      '[1] /api/v1/__test/seed/cleanup failed: 409 {"detail":{"code":"e2e_seed_video_cleanup_busy"}} | cause: HTTP 409 lock wait expired',
    );
  });

  it("脱敏错误摘要隐藏凭据与 Bearer token，且 CLI 失败设置 process.exitCode 而非调用 process.exit(1)", async () => {
    const leaky = new Error(
      "connect postgresql+asyncpg://admin:supersecret@localhost:5432/db failed with Bearer eyJhbGciOi token=abc123",
    );
    const summary = formatErrorSummary(leaky);
    expect(summary).not.toContain("supersecret");
    expect(summary).not.toContain("eyJhbGciOi");
    expect(summary).not.toContain("abc123");
    expect(summary).toContain("postgresql+asyncpg://***@localhost:5432/db");
    expect(summary).toContain("Bearer [REDACTED]");
    expect(summary).toContain("token=[REDACTED]");

    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit must not be called");
    });
    const previousExitCode = process.exitCode;
    const fatalLines = [];
    try {
      process.exitCode = undefined;
      await runCli(["--unknown-flag"], { stderr: (line) => fatalLines.push(line) });
      expect(process.exitCode).toBe(1);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(fatalLines.join("\n")).toContain("Unknown argument: --unknown-flag");
    } finally {
      process.exitCode = previousExitCode;
      exitSpy.mockRestore();
    }

    const source = await readFile(resolve(benchDir, "run-video-bench.mjs"), "utf8");
    expect(source).not.toContain("process.exit(");
  });
});
