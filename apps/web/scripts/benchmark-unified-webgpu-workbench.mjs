const VIEWPORT = { width: 1280, height: 800 };
const SOFTWARE_GPU = /swiftshader|llvmpipe|lavapipe|software|microsoft basic render/i;

export function launchBenchmarkBrowser({ chromium, browserEnvironment, browserDefaults = false }) {
  const isMac = process.platform === "darwin";
  return chromium.launch({
    headless: process.env.UNIFIED_GPU_BENCH_HEADED !== "1",
    env: browserEnvironment({ dropForwardedDisplay: true }),
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || (isMac ? "chromium" : undefined),
    args: browserDefaults
      ? []
      : [
          "--enable-unsafe-webgpu",
          ...(isMac
            ? []
            : [
                "--enable-features=Vulkan",
                "--use-angle=vulkan",
                "--disable-vulkan-surface",
                "--ignore-gpu-blocklist",
              ]),
        ],
  });
}

export async function readBrowserGpuEvidence(browser) {
  const session = await browser.newBrowserCDPSession();
  try {
    const { gpu } = await session.send("SystemInfo.getInfo");
    const activeDevice = gpu.devices?.[0] ?? null;
    const renderer = gpu.auxAttributes?.glRenderer ?? null;
    const webGpuStatus = gpu.featureStatus?.webgpu ?? null;
    const softwareRenderer = SOFTWARE_GPU.test([renderer, JSON.stringify(activeDevice)].join(" "));
    return {
      activeDevice,
      renderer,
      webGpuStatus,
      hardwareWebGpu: Boolean(
        renderer && activeDevice && /^enabled(?:_|$)/.test(webGpuStatus) && !softwareRenderer,
      ),
      hardwareVideoDecodeAdvertised:
        gpu.featureStatus?.video_decode === "enabled" && (gpu.videoDecoding?.length ?? 0) > 0,
    };
  } finally {
    await session.detach();
  }
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => (sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null);
  return {
    samples: sorted.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    maxMs: percentile(1),
  };
}

async function measureZoom(page, stage, kind) {
  const viewportEvidence =
    kind === "image" ? "data-media-width" : "data-pointcloud-main-pass-count";
  const box = await stage.boundingBox();
  if (!box) throw new Error("Workbench viewport is not visible");
  const before = await stage.getAttribute(viewportEvidence);
  if (before === null || !Number.isFinite(Number(before)) || Number(before) <= 0) {
    throw new Error(
      `Missing ${viewportEvidence} on loaded workbench (3D needs a dev or e2e build)`,
    );
  }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  if (kind === "image") await page.keyboard.down("Control");
  const intervals = await page
    .evaluate(() => {
      const intervals = [];
      let last;
      let request;
      const tick = (at) => {
        if (last !== undefined) intervals.push(at - last);
        last = at;
        request = requestAnimationFrame(tick);
      };
      request = requestAnimationFrame(tick);
      window.__benchStopRaf = () => {
        cancelAnimationFrame(request);
        delete window.__benchStopRaf;
        return intervals;
      };
    })
    .then(async () => {
      for (let step = 0; step < 24; step += 1) {
        await page.mouse.wheel(0, step % 8 < 5 ? -65 : 65);
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
      }
      return page.evaluate(() => window.__benchStopRaf());
    });
  if (kind === "image") await page.keyboard.up("Control");
  const after = await stage.getAttribute(viewportEvidence);
  if (intervals.length < 24 || after === null || Number(after) === Number(before)) {
    throw new Error(`Wheel input did not change the ${kind} viewport`);
  }
  return { rafIntervals: summarize(intervals), viewportEvidence, before, after, wheelInputs: 24 };
}

async function measureVideoSeeks(page) {
  const slider = page.getByRole("slider", { name: /^播放位置$/ });
  const painted = [];
  const previous = await page
    .getByTestId("video-konva-stage")
    .getAttribute("data-video-painted-frame-index");
  const order = Number(previous) === 0 ? ["End", "Home"] : ["Home", "End"];
  for (const key of [...order, ...order, ...order]) {
    await page.evaluate(() => {
      const stage = document.querySelector('[data-testid="video-konva-stage"]');
      const previousIndex = stage.dataset.videoPaintedFrameIndex;
      const sample = { startedAt: null, result: null };
      window.__benchSeek = sample;
      window.addEventListener(
        "keydown",
        (event) => {
          if (event.isTrusted) sample.startedAt = performance.now();
        },
        { capture: true, once: true },
      );
      const observer = new MutationObserver(() => {
        const { videoPaintedFrameIndex, videoFrameIndex, videoFrameSource } = stage.dataset;
        if (
          sample.startedAt === null ||
          videoFrameSource !== "webcodecs" ||
          videoPaintedFrameIndex === previousIndex ||
          Number(videoPaintedFrameIndex) < 0 ||
          videoPaintedFrameIndex !== videoFrameIndex
        )
          return;
        sample.result = {
          frameIndex: Number(videoPaintedFrameIndex),
          inputToPaintedMs: performance.now() - sample.startedAt,
        };
        observer.disconnect();
      });
      observer.observe(stage, {
        attributes: true,
        attributeFilter: [
          "data-video-painted-frame-index",
          "data-video-frame-index",
          "data-video-frame-source",
        ],
      });
    });
    await slider.press(key);
    const sample = await page.waitForFunction(() => window.__benchSeek?.result, null, {
      timeout: 15_000,
    });
    const result = await sample.jsonValue();
    if ((key === "Home" && result.frameIndex !== 0) || (key === "End" && result.frameIndex <= 0)) {
      throw new Error(`Seek ${key} painted an unexpected index ${result.frameIndex}`);
    }
    painted.push({ key, ...result });
  }
  return {
    inputToReportedPaintedFrame: summarize(painted.map((sample) => sample.inputToPaintedMs)),
    painted,
  };
}

async function measureVideoPlayback(page, durationMs) {
  const stage = page.getByTestId("video-konva-stage");
  const controls = page.getByRole("region", { name: "播放控制" });
  const playStart = performance.now();
  await controls.getByRole("button", { name: "播放", exact: true }).click();
  await page.waitForFunction(
    () => {
      const video = document.querySelector('[data-testid="video-konva-source"]');
      return (
        video &&
        !video.paused &&
        video.readyState >= 2 &&
        document.querySelector('[data-testid="video-konva-stage"]')?.dataset.videoPlaybackBackend
      );
    },
    null,
    { timeout: 10_000 },
  );
  const playResponseMs = performance.now() - playStart;
  const sample = await stage.evaluate(async (root, durationMs) => {
    const video = root.querySelector("video");
    const start = video.getVideoPlaybackQuality();
    const before = video.currentTime;
    const initial = window.__workbenchGpuDiagnostics?.getStatus();
    const started = performance.now();
    const buffered = () => {
      for (let i = 0; i < video.buffered.length; i++) {
        if (
          video.buffered.start(i) <= video.currentTime &&
          video.currentTime <= video.buffered.end(i)
        ) {
          return video.buffered.end(i) - video.currentTime;
        }
      }
      return 0;
    };
    const bufferStartSeconds = buffered();
    const events = [];
    const mark = (type) => {
      events.push({
        type,
        atMs: performance.now() - started,
        mediaTime: video.currentTime,
        backend: root.dataset.videoPlaybackBackend ?? null,
        overlay: root.dataset.videoOverlayBackend ?? null,
      });
    };
    const longTasks = [];
    const observer = PerformanceObserver.supportedEntryTypes.includes("longtask")
      ? new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            longTasks.push({ atMs: entry.startTime - started, durationMs: entry.duration });
          }
        })
      : null;
    observer?.observe({ type: "longtask" });
    let last = started;
    let hidden = document.hidden;
    let waits = 0;
    let stalls = 0;
    const intervals = [];
    const backends = new Set([root.dataset.videoPlaybackBackend]);
    const overlays = new Set([root.dataset.videoOverlayBackend]);
    const onVisibility = () => {
      hidden ||= document.hidden;
      mark(document.hidden ? "hidden" : "visible");
    };
    document.addEventListener("visibilitychange", onVisibility);
    const wait = () => {
      waits++;
      mark("waiting");
    };
    const stall = () => {
      stalls++;
      mark("stalled");
    };
    video.addEventListener("waiting", wait);
    video.addEventListener("stalled", stall);
    let raf;
    const tick = () => {
      const now = performance.now();
      intervals.push(now - last);
      last = now;
      hidden ||= document.hidden;
      const backend = root.dataset.videoPlaybackBackend ?? null;
      const overlay = root.dataset.videoOverlayBackend ?? null;
      if (backend !== lastBackend || overlay !== lastOverlay) {
        lastBackend = backend;
        lastOverlay = overlay;
        mark("presentation-change");
      }
      backends.add(backend);
      overlays.add(overlay);
      raf = requestAnimationFrame(tick);
    };
    let lastBackend = root.dataset.videoPlaybackBackend ?? null;
    let lastOverlay = root.dataset.videoOverlayBackend ?? null;
    raf = requestAnimationFrame(tick);
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    cancelAnimationFrame(raf);
    observer?.disconnect();
    document.removeEventListener("visibilitychange", onVisibility);
    video.removeEventListener("waiting", wait);
    video.removeEventListener("stalled", stall);
    const quality = video.getVideoPlaybackQuality();
    const status = window.__workbenchGpuDiagnostics?.getStatus();
    return {
      events,
      longTasks: observer ? longTasks : null,
      bufferStartSeconds,
      bufferEndSeconds: buffered(),
      interrupted: !root.isConnected || video.paused || video.ended,
      intervals,
      hidden: hidden || document.hidden,
      wallTimeMs: performance.now() - started,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      playbackRate: video.playbackRate,
      backends: [...backends],
      overlays: [...overlays],
      unifiedGpu: root.dataset.videoUnifiedGpu === "true",
      pixelEnhancement: root.dataset.videoPixelEnhancement === "true",
      fallbackReason: status?.fallbackReason ?? null,
      runtimeSubmittedFrames:
        initial && status ? status.renderedFrames - initial.renderedFrames : null,
      importedVideoFrames:
        initial && status && status.ingestedVideoFrames >= initial.ingestedVideoFrames
          ? status.ingestedVideoFrames - initial.ingestedVideoFrames
          : null,
      externalImportFailures:
        initial && status && status.externalImportFailures >= initial.externalImportFailures
          ? status.externalImportFailures - initial.externalImportFailures
          : null,
      adapter: status
        ? {
            vendor: status.adapterVendor,
            architecture: status.adapterArchitecture,
            isFallbackAdapter: status.isFallbackAdapter,
          }
        : null,
      mediaStart: before,
      mediaSeconds: video.currentTime - before,
      totalFrames: quality.totalVideoFrames - start.totalVideoFrames,
      droppedFrames: quality.droppedVideoFrames - start.droppedVideoFrames,
      waits,
      stalls,
      secureContext: window.isSecureContext,
      webGpuAvailable: Boolean(navigator.gpu),
      webCodecsAvailable: typeof VideoDecoder === "function",
      devicePixelRatio: window.devicePixelRatio,
    };
  }, durationMs);
  const pauseStart = performance.now();
  await controls.getByRole("button", { name: "暂停", exact: true }).click({ timeout: 5000 });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="video-konva-source"]')?.paused &&
      document.querySelector(
        '[data-testid="video-konva-stage"]:not([data-video-playback-backend])',
      ),
    null,
    { timeout: 5000 },
  );
  const pauseResponseMs = performance.now() - pauseStart;
  await page.waitForFunction(
    () => {
      const video = document.querySelector('[data-testid="video-konva-source"]');
      const stage = document.querySelector('[data-testid="video-konva-stage"]');
      return (
        video?.paused &&
        !video.seeking &&
        video.readyState >= 2 &&
        stage &&
        (stage.dataset.videoFrameSource !== "webcodecs" ||
          stage.dataset.videoPaintedFrameIndex === stage.dataset.videoFrameIndex)
      );
    },
    null,
    { timeout: 5000 },
  );
  const pauseReadyMs = performance.now() - pauseStart;
  const { intervals, ...metrics } = sample;
  return {
    ...metrics,
    playResponseMs,
    pauseResponseMs,
    pauseReadyMs,
    rafIntervals: summarize(intervals),
  };
}

export async function runVideoPlaybackBenchmark(page, rounds, durationMs = 1000) {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 2_147_483_647) {
    throw new Error(
      "Playback duration must be a positive integer in milliseconds within the timer range",
    );
  }
  const samples = [];
  for (let i = 0; i < rounds; i++) {
    if (i > 0) await page.reload();
    await page.getByTestId("video-konva-stage").waitFor({ state: "visible" });
    await page
      .getByRole("region", { name: "播放控制" })
      .getByRole("button", { name: "第一帧", exact: true })
      .click();
    const play = await measureVideoPlayback(page, durationMs);
    const resume = await measureVideoPlayback(page, durationMs);
    samples.push({ play, resume });
  }
  const windows = samples.flatMap(({ play, resume }) => [play, resume]);
  const backend = windows[0].backends[0];
  const measurementValid =
    Boolean(backend) &&
    windows.every(
      (s) =>
        !s.hidden &&
        !s.interrupted &&
        s.rafIntervals.samples > 0 &&
        s.mediaSeconds > 0 &&
        s.totalFrames > s.droppedFrames &&
        s.unifiedGpu === windows[0].unifiedGpu &&
        s.pixelEnhancement === windows[0].pixelEnhancement &&
        s.backends.length === 1 &&
        s.backends[0] === backend &&
        s.overlays.length === 1 &&
        s.overlays[0] === windows[0].overlays[0],
    );
  return { samples, measurementValid };
}

export async function runWorkbenchBenchmark({ chromium, browserEnvironment, rounds }) {
  const target = process.env.UNIFIED_GPU_WORKBENCH_URL;
  const kind = process.env.UNIFIED_GPU_WORKBENCH_KIND;
  if (!target || !["image", "video", "pointcloud"].includes(kind)) {
    throw new Error(
      "--workbench requires UNIFIED_GPU_WORKBENCH_URL and UNIFIED_GPU_WORKBENCH_KIND=image|video|pointcloud",
    );
  }
  const url = new URL(target);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    !url.pathname.includes("/annotate")
  ) {
    throw new Error("UNIFIED_GPU_WORKBENCH_URL must be an authorized HTTP(S) annotation task URL");
  }
  const playback = process.argv.includes("--playback");
  if (playback && kind !== "video") throw new Error("--playback requires a video task");
  const browser = await launchBenchmarkBrowser({
    chromium,
    browserEnvironment,
    browserDefaults: playback,
  });
  try {
    const browserGpu = await readBrowserGpuEvidence(browser);
    const page = await browser.newPage({
      viewport: VIEWPORT,
      storageState: process.env.UNIFIED_GPU_WORKBENCH_STORAGE_STATE || undefined,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.goto(url.href);
    if (playback) {
      const durationMs = Number(process.env.UNIFIED_GPU_PLAYBACK_MS ?? 1000);
      const result = await runVideoPlaybackBenchmark(page, rounds, durationMs);
      const hardwareWebGpuObserved =
        errors.length === 0 &&
        result.measurementValid &&
        browserGpu.hardwareWebGpu &&
        result.samples.every(({ play, resume }) =>
          [play, resume].every(
            (s) =>
              s.backends[0] === "webgpu" &&
              s.adapter?.isFallbackAdapter === false &&
              Boolean(s.adapter.vendor) &&
              !SOFTWARE_GPU.test(s.adapter.architecture ?? ""),
          ),
        );
      return {
        mode: "workbench-video-playback",
        durationMs,
        pauseReady: summarize(
          result.samples.flatMap(({ play, resume }) => [play.pauseReadyMs, resume.pauseReadyMs]),
        ),
        kind,
        origin: url.origin,
        viewport: VIEWPORT,
        browserVersion: browser.version(),
        browserGpu,
        samples: result.samples,
        errorCount: errors.length,
        measurementValid: result.measurementValid && errors.length === 0,
        hardwareWebGpuObserved,
      };
    }
    const [stageTestId, rendererTestId, backendAttr] = {
      image: ["workbench-stage", "workbench-media-gpu-underlay", "data-gpu-backend"],
      video: ["video-konva-stage", "workbench-video-gpu-underlay", "data-gpu-backend"],
      pointcloud: ["pc-viewport", "pointcloud-renderer-backend", "data-backend"],
    }[kind];
    const stage = page.getByTestId(stageTestId);
    const renderer = page.getByTestId(rendererTestId);
    await stage.waitFor({ state: "visible", timeout: 30_000 });
    await renderer.waitFor({ state: "visible", timeout: 30_000 });
    if (kind === "image") {
      await page
        .locator(
          '[data-testid="workbench-stage"][data-image-ready="true"]:is([data-vector-backend="active"],[data-vector-backend="fallback"])',
        )
        .waitFor();
    } else if (kind === "video") {
      await page
        .locator('[data-testid="video-konva-stage"][data-video-frame-source="webcodecs"]')
        .waitFor();
      await page.waitForFunction(
        () =>
          Number(
            document.querySelector('[data-testid="video-konva-stage"]')?.dataset
              .videoPaintedFrameIndex,
          ) >= 0,
      );
    } else {
      await page
        .locator(
          '[data-testid="pointcloud-stats"][data-loaded-task-id]:not([data-loaded-task-id=""])',
        )
        .waitFor();
      await page.getByTestId("pointcloud-loading").waitFor({ state: "hidden" });
    }
    const readStage = () =>
      stage.evaluate((element) => {
        const status = window.__workbenchGpuDiagnostics?.getStatus();
        const scene = window.Konva?.stages?.find((item) => element.contains(item.container()));
        return {
          userBoxes:
            element.dataset.userBoxCount === undefined
              ? null
              : Number(element.dataset.userBoxCount),
          vectorBackend: element.dataset.vectorBackend ?? null,
          konvaNodes: scene ? scene.find(() => true).length + 1 : null,
          gpuShapes: status?.gpuVectorShapeCount ?? null,
          activeNodes: status?.octreeActiveNodeCount ?? null,
          renderedPoints: status?.octreeActivePointCount ?? null,
          videoFramesOpen: status ? status.ingestedVideoFrames - status.closedVideoFrames : null,
        };
      });
    const initialStage = await readStage();
    const beforeBackend = await renderer.getAttribute(backendAttr);
    const adapter = await page.evaluate(async () => {
      const info = (await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }))
        ?.info;
      return info
        ? {
            vendor: info.vendor,
            architecture: info.architecture,
            isFallbackAdapter: info.isFallbackAdapter ?? null,
          }
        : null;
    });
    const samples = [];
    for (let i = 0; i < rounds; i += 1) {
      samples.push(
        kind === "video" ? await measureVideoSeeks(page) : await measureZoom(page, stage, kind),
      );
    }
    const afterBackend = await renderer.getAttribute(backendAttr);
    const finalStage = await readStage();
    const dense = kind === "image" && initialStage.userBoxes >= 25_000;
    const denseGate = dense
      ? {
          gpuActive: [initialStage, finalStage].every(
            (s) => s.vectorBackend === "active" && s.gpuShapes >= 25_000,
          ),
          nodeLimit: [initialStage, finalStage].every(
            (s) => s.konvaNodes !== null && s.konvaNodes <= 200,
          ),
          frameBudget: samples.every((s) => s.rafIntervals.p95Ms <= 16.7),
        }
      : null;
    return {
      mode: "real-workbench-observation",
      kind,
      origin: url.origin,
      viewport: VIEWPORT,
      browserVersion: browser.version(),
      browserGpu,
      adapter,
      beforeBackend,
      afterBackend,
      initialStage,
      finalStage,
      denseGate,
      samples,
      errors,
      hardwareWebGpuObserved: Boolean(
        beforeBackend === "webgpu" &&
        afterBackend === "webgpu" &&
        adapter?.vendor &&
        adapter.isFallbackAdapter !== true &&
        browserGpu.hardwareWebGpu,
      ),
      measurementValid:
        errors.length === 0 && Boolean(beforeBackend) && beforeBackend === afterBackend,
    };
  } finally {
    await browser.close();
  }
}
