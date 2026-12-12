const VIEWPORT = { width: 1280, height: 800 };
const SOFTWARE_GPU = /swiftshader|llvmpipe|lavapipe|software|microsoft basic render/i;

export function launchBenchmarkBrowser({ chromium, browserEnvironment }) {
  const isMac = process.platform === "darwin";
  return chromium.launch({
    headless: process.env.UNIFIED_GPU_BENCH_HEADED !== "1",
    env: browserEnvironment({ dropForwardedDisplay: true }),
    channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || (isMac ? "chromium" : undefined),
    args: [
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
  const browser = await launchBenchmarkBrowser({ chromium, browserEnvironment });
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
