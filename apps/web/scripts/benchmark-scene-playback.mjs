import { chromium } from "@playwright/test";

function percentile(values, quantile) {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1)].toFixed(1);
}

function summarize(values) {
  const finite = values.filter(Number.isFinite);
  if (finite.length === 0) {
    return { samples: 0, median: null, p95: null, min: null, max: null };
  }
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    samples: sorted.length,
    median: +median.toFixed(1),
    p95: percentile(sorted, 0.95),
    min: +sorted[0].toFixed(1),
    max: +sorted[sorted.length - 1].toFixed(1),
  };
}

function normalizeRoute(urlString) {
  try {
    const parsed = new URL(urlString);
    if (!parsed.pathname.startsWith("/api/")) return null;
    return parsed.pathname
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
      .replace(/\/\d+(?=\/|$)/g, "/:n");
  } catch {
    return null;
  }
}

function isOriginalRoute(urlString) {
  try {
    const { pathname } = new URL(urlString);
    return pathname.endsWith("/original") || pathname.includes("/originals/");
  } catch {
    return false;
  }
}

function extractContentIdFromUrl(urlString) {
  if (!urlString) return null;
  try {
    const parsed = new URL(urlString, "https://original.invalid");
    return parsed.searchParams.get("content_id") || null;
  } catch {
    return null;
  }
}

async function apiJson(baseUrl, path, init = {}) {
  const response = await fetch(new URL(`/api/v1${path}`, baseUrl), {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${response.status}`);
  if (response.status === 204) return null;
  return response.json();
}

async function resolveFixture(baseUrl, headers, explicitProjectId, explicitTaskId, frameCount) {
  let projectId = explicitProjectId;
  if (!projectId) {
    const projects = await apiJson(baseUrl, "/projects?data_type=lidar", { headers });
    const preferred =
      projects.find((item) => item.display_id === "P-PC-DEV") ?? projects[0] ?? null;
    if (!preferred) throw new Error("No lidar project found for scene playback benchmark");
    projectId = preferred.id;
  }
  const tasksResp = await apiJson(baseUrl, `/tasks?project_id=${projectId}&limit=100`, { headers });
  const items = tasksResp.items ?? [];
  if (items.length < 2) throw new Error(`Project ${projectId} has fewer than 2 tasks`);
  const seedTaskId = explicitTaskId || items[0].id;
  const meta = await apiJson(
    baseUrl,
    `/tasks/${seedTaskId}/scene-timeline?start_frame=0&end_frame=100`,
    { headers },
  );
  const available = (meta.frames ?? []).filter((frame) => frame.state === "available");
  if (available.length < 3) {
    throw new Error(`Scene ${meta.scene_name ?? "unknown"} has fewer than 3 available frames`);
  }
  const playSliceLen = Math.min(available.length, Math.max(3, frameCount + 1));
  const playFrames = available.slice(-playSliceLen);
  const jumpOffsets = (process.env.POINTCLOUD_BENCH_JUMP_OFFSETS ?? "4,16,27,8,21")
    .split(",")
    .map(Number)
    .filter((offset) => Number.isInteger(offset) && offset >= 0 && offset < available.length);
  const jumpFrames = jumpOffsets.map((offset) => available[offset]);
  const allNeededTasks = new Map();
  for (const frame of [...playFrames, ...jumpFrames]) {
    allNeededTasks.set(frame.task_id, frame);
  }
  const manifestsByTaskId = new Map();
  const contentIdToFrameIndex = new Map();
  for (const [taskId, frame] of allNeededTasks) {
    const manifest = await apiJson(baseUrl, `/tasks/${taskId}/point-cloud/manifest`, { headers });
    const pcContentId =
      manifest.original_identity?.content_id ?? extractContentIdFromUrl(manifest.point_cloud_url);
    const cameras = {};
    for (const camera of manifest.cameras ?? []) {
      const cid = camera.original_identity?.content_id ?? extractContentIdFromUrl(camera.image_url);
      cameras[camera.role] = cid;
      if (cid) contentIdToFrameIndex.set(cid, frame.frame_index);
    }
    if (pcContentId) contentIdToFrameIndex.set(pcContentId, frame.frame_index);
    manifestsByTaskId.set(taskId, {
      taskId,
      frameIndex: frame.frame_index,
      pointCloudContentId: pcContentId,
      cameras,
    });
  }
  return {
    projectId,
    sceneName: meta.scene_name ?? null,
    sceneStart: meta.scene_start_frame,
    totalFrames: available.length,
    available,
    playFrames,
    jumpFrames,
    manifestsByTaskId,
    contentIdToFrameIndex,
  };
}

function createNetworkTracker(page) {
  let capturing = false;
  let activeRequests = new Map();
  let completed = [];

  const onRequest = (req) => {
    const route = normalizeRoute(req.url());
    if (!route) return;
    if (!capturing) return;
    activeRequests.set(req, {
      url: req.url(),
      route,
      method: req.method(),
      isOriginal: isOriginalRoute(req.url()),
      contentId: extractContentIdFromUrl(req.url()),
      startedAt: performance.now(),
    });
  };
  const onFinished = async (req) => {
    const record = activeRequests.get(req);
    if (!record) return;
    activeRequests.delete(req);
    const endedAt = performance.now();
    let status = null;
    try {
      const response = await req.response();
      status = response?.status() ?? null;
    } catch {}
    completed.push({
      ...record,
      endedAt,
      durationMs: +(endedAt - record.startedAt).toFixed(1),
      status,
      aborted: false,
      failure: null,
    });
  };
  const onFailed = (req) => {
    const record = activeRequests.get(req);
    if (!record) return;
    activeRequests.delete(req);
    const endedAt = performance.now();
    const failure = req.failure()?.errorText ?? "failed";
    completed.push({
      ...record,
      endedAt,
      durationMs: +(endedAt - record.startedAt).toFixed(1),
      status: null,
      aborted: failure.includes("ERR_ABORTED"),
      failure,
    });
  };

  page.on("request", onRequest);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);

  return {
    start() {
      activeRequests = new Map();
      completed = [];
      capturing = true;
    },
    stop() {
      capturing = false;
      return [...completed];
    },
    dispose() {
      page.off("request", onRequest);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
    },
  };
}

function analyzePlaybackCapture(label, capture, expectedFrames, fixture, rate, expectedCameras) {
  const periodMs = 1000 / rate;
  const stallThresholdMs = Math.max(periodMs * 1.25, periodMs + 40);
  const geomEvents = capture.displayed.filter((event) => event.reason === "geometry");
  const allDisplayed = capture.displayed;

  const matchedFrames = [];
  for (const frame of expectedFrames) {
    const expectedManifest = fixture.manifestsByTaskId.get(frame.task_id);
    const event = geomEvents.find(
      (candidate) =>
        (expectedManifest?.pointCloudContentId &&
          candidate.pointCloudContentId === expectedManifest.pointCloudContentId) ||
        candidate.frameIndex === frame.frame_index ||
        candidate.taskId === frame.task_id,
    );
    if (event) matchedFrames.push({ frame, expectedManifest, event });
  }

  const intervals = [];
  const stalls = [];
  for (let i = 1; i < matchedFrames.length; i++) {
    const delta = matchedFrames[i].event.at - matchedFrames[i - 1].event.at;
    intervals.push(delta);
    if (delta > stallThresholdMs) {
      stalls.push({
        fromFrame: matchedFrames[i - 1].frame.frame_index,
        toFrame: matchedFrames[i].frame.frame_index,
        intervalMs: +delta.toFixed(1),
        excessMs: +(delta - periodMs).toFixed(1),
      });
    }
  }

  const lagFramesByRole = {};
  const lagMsByRole = {};
  let framesAdvancedBeforeAllCameras = 0;
  let lastFrameAlignMs = null;

  if (expectedCameras > 0) {
    for (let i = 0; i < matchedFrames.length; i++) {
      const { frame, expectedManifest, event } = matchedFrames[i];
      const nextGeomAt = matchedFrames[i + 1]?.event.at ?? capture.endedAt;
      let allAlignedAtGeom = true;
      let allAlignedBeforeNext = true;
      let maxAlignMsForFrame = 0;

      for (const [role, expectedCid] of Object.entries(expectedManifest?.cameras ?? {})) {
        if (!lagFramesByRole[role]) lagFramesByRole[role] = [];
        if (!lagMsByRole[role]) lagMsByRole[role] = [];

        const panelAtGeom = event.cameras.find((cam) => cam.role === role);
        const displayedFrameIdx =
          panelAtGeom?.contentId && fixture.contentIdToFrameIndex.has(panelAtGeom.contentId)
            ? fixture.contentIdToFrameIndex.get(panelAtGeom.contentId)
            : (panelAtGeom?.frameIndex ?? null);

        const alignedAtGeom =
          panelAtGeom?.ready && expectedCid && panelAtGeom.contentId === expectedCid;
        if (alignedAtGeom) {
          lagFramesByRole[role].push(0);
          lagMsByRole[role].push(0);
        } else {
          allAlignedAtGeom = false;
          const lagFrames =
            displayedFrameIdx != null ? Math.max(0, frame.frame_index - displayedFrameIdx) : null;
          if (lagFrames != null) lagFramesByRole[role].push(lagFrames);
          const alignedEvent = allDisplayed.find(
            (candidate) =>
              candidate.at >= event.at &&
              candidate.cameras.some(
                (cam) => cam.role === role && cam.ready && cam.contentId === expectedCid,
              ),
          );
          if (alignedEvent) {
            const ms = alignedEvent.at - event.at;
            lagMsByRole[role].push(ms);
            if (ms > maxAlignMsForFrame) maxAlignMsForFrame = ms;
            if (alignedEvent.at > nextGeomAt) allAlignedBeforeNext = false;
          } else {
            allAlignedBeforeNext = false;
          }
        }
      }
      if (!allAlignedBeforeNext && i < matchedFrames.length - 1) {
        framesAdvancedBeforeAllCameras += 1;
      }
      if (i === matchedFrames.length - 1 && allAlignedAtGeom) {
        lastFrameAlignMs = 0;
      } else if (i === matchedFrames.length - 1 && maxAlignMsForFrame > 0) {
        lastFrameAlignMs = +maxAlignMsForFrame.toFixed(1);
      }
    }
  }

  const cameraLagByPanel = Object.fromEntries(
    Object.keys(lagFramesByRole).map((role) => [
      role,
      {
        frames: summarize(lagFramesByRole[role]),
        ms: summarize(lagMsByRole[role]),
      },
    ]),
  );

  const requestsByRoute = {};
  const abortedOriginals = [];
  let originalRequestsTotal = 0;
  for (const req of capture.network) {
    const routeKey = `${req.method} ${req.route}`;
    requestsByRoute[routeKey] = (requestsByRoute[routeKey] ?? 0) + 1;
    if (req.isOriginal) {
      originalRequestsTotal += 1;
      if (req.aborted) {
        abortedOriginals.push({
          route: req.route,
          contentId: req.contentId,
          wastedMs: req.durationMs,
        });
      }
    }
  }
  const displayedCount = Math.max(1, matchedFrames.length);
  const requestsPerDisplayedFrameByRoute = Object.fromEntries(
    Object.entries(requestsByRoute).map(([route, count]) => [
      route,
      +(count / displayedCount).toFixed(2),
    ]),
  );

  const rafGaps = capture.rafTimes.slice(1).map((t, idx) => t - capture.rafTimes[idx]);
  const longTaskDurations = capture.longTasks.map((entry) => entry.duration);
  const firstGeometryMs =
    matchedFrames.length > 0 ? +(matchedFrames[0].event.at - capture.startedAt).toFixed(1) : null;

  const lastGeometryAt = matchedFrames.at(-1)?.event.at ?? capture.endedAt;
  const historyUpdatesDuringPlayback = capture.history.filter(
    (entry) => entry.at < lastGeometryAt,
  ).length;

  return {
    label,
    expectedTransitions: expectedFrames.length,
    matchedTransitions: matchedFrames.length,
    historyUpdates: capture.history.length,
    historyUpdatesDuringPlayback,
    firstGeometryMs,
    displayedFrameIntervalMs: summarize(intervals),
    stalls: {
      count: stalls.length,
      thresholdMs: +stallThresholdMs.toFixed(1),
      events: stalls,
    },
    cameraLag: {
      visibleCameraCount: expectedCameras,
      framesAdvancedBeforeAllCameras,
      alignAfterStopOrSeekMs: capture.alignAfterStopMs ?? lastFrameAlignMs,
      byPanel: cameraLagByPanel,
    },
    network: {
      totalRequests: capture.network.length,
      requestsPerDisplayedFrame: +(capture.network.length / displayedCount).toFixed(2),
      requestsByRoute,
      requestsPerDisplayedFrameByRoute,
      originalRequestsTotal,
      abortedOriginals: {
        count: abortedOriginals.length,
        wastedServerTimeMs: summarize(abortedOriginals.map((item) => item.wastedMs)),
        totalWastedMs: +abortedOriginals.reduce((sum, item) => sum + item.wastedMs, 0).toFixed(1),
      },
    },
    longTasks: {
      ...summarize(longTaskDurations),
      totalMs: +longTaskDurations.reduce((sum, d) => sum + d, 0).toFixed(1),
    },
    framePacingRafMs: summarize(rafGaps),
    errors: capture.errors,
  };
}

async function runProfile(browser, baseUrl, token, user, fixture, profile, rate, colorize) {
  const isSixCameras = profile === "six-cameras";
  const viewport = isSixCameras ? { width: 2800, height: 1200 } : { width: 1920, height: 1080 };
  const context = await browser.newContext({ baseURL: baseUrl, viewport, deviceScaleFactor: 1 });

  const serverPrefs = await apiJson(baseUrl, "/auth/me/preferences", {
    headers: { Authorization: `Bearer ${token}` },
  });
  let mockedPrefs = structuredClone(serverPrefs ?? {});
  mockedPrefs.workbench = mockedPrefs.workbench ?? {};
  mockedPrefs.workbench.pointcloud = {
    ...(mockedPrefs.workbench.pointcloud ?? {}),
    colorizeWithCamera: colorize,
  };

  await context.route("**/api/v1/auth/me/preferences", async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return route.fulfill({ json: mockedPrefs });
    }
    if (req.method() === "PATCH") {
      try {
        const patch = req.postDataJSON();
        mockedPrefs = {
          ...mockedPrefs,
          ...patch,
          workbench: {
            ...(mockedPrefs.workbench ?? {}),
            ...(patch?.workbench ?? {}),
          },
        };
      } catch {}
      return route.fulfill({ json: mockedPrefs });
    }
    return route.continue();
  });

  await context.addInitScript(
    ({ accessToken, currentUser }) => {
      localStorage.setItem("token", accessToken);
      localStorage.setItem(
        "auth-storage",
        JSON.stringify({ state: { token: accessToken, user: currentUser }, version: 0 }),
      );
      localStorage.setItem("aap.experiment.unifiedWebGpuEngine", "0");

      const displayed = [];
      const timings = [];
      const historyEvents = [];
      const longTasks = [];
      const errors = [];
      let rafTimes = [];
      let sampling = false;
      let captureId = 0;
      let startedAt = 0;

      for (const method of ["pushState", "replaceState"]) {
        const orig = history[method];
        history[method] = function (...args) {
          const before = new URLSearchParams(location.search).get("task");
          const result = orig.apply(this, args);
          const after = new URLSearchParams(location.search).get("task");
          if (before !== after) {
            historyEvents.push({ at: performance.now(), method, before, task: after });
          }
          return result;
        };
      }

      if (PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            longTasks.push({ at: entry.startTime, duration: entry.duration });
          }
        }).observe({ type: "longtask", buffered: true });
      }

      window.addEventListener("pointcloud:render-timing", (event) => {
        timings.push(event.detail);
      });
      window.addEventListener("pointcloud:frame-displayed", (event) => {
        displayed.push(event.detail);
      });
      window.addEventListener(
        "error",
        (event) => {
          if (event instanceof ErrorEvent) {
            errors.push({ at: performance.now(), message: event.message });
          }
        },
        true,
      );

      window.__yoaoScenePlaybackHarness = {
        start() {
          const id = ++captureId;
          startedAt = performance.now();
          rafTimes = [];
          sampling = true;
          const step = (now) => {
            if (!sampling || captureId !== id) return;
            rafTimes.push(now);
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
          return startedAt;
        },
        read() {
          sampling = false;
          const endedAt = performance.now();
          const inRange = (item) => item.at >= startedAt;
          return {
            startedAt,
            endedAt,
            displayed: displayed.filter(inRange),
            timings: timings.filter(inRange),
            history: historyEvents.filter(inRange),
            longTasks: longTasks.filter(inRange),
            rafTimes,
            errors: errors.filter(inRange),
          };
        },
        state() {
          const node = document.querySelector("[data-scene-playback]");
          const panels = [...document.querySelectorAll("[data-camera-panel-role]")].filter(
            (el) => el.dataset.cameraVisible === "true" && el.getClientRects().length > 0,
          );
          return {
            task: new URLSearchParams(location.search).get("task"),
            playback: node?.dataset.scenePlayback ?? null,
            ready: node?.dataset.sceneFrameState ?? null,
            canPlay: Boolean(
              document.querySelector(
                '[data-testid="playback-dock-play"]:enabled:not([aria-disabled="true"])',
              ),
            ),
            visibleCameras: panels.map((el) => ({
              role: el.dataset.cameraPanelRole,
              contentId: el.dataset.cameraContentId || null,
              frameIndex: el.dataset.cameraFrameIndex ? Number(el.dataset.cameraFrameIndex) : null,
              ready: el.dataset.cameraReady === "true",
            })),
          };
        },
        hasGeometryDisplayed(contentId, frameIndex, after) {
          return displayed.some(
            (event) =>
              event.reason === "geometry" &&
              event.at >= after &&
              ((contentId && event.pointCloudContentId === contentId) ||
                event.frameIndex === frameIndex),
          );
        },
      };
    },
    { accessToken: token, currentUser: user },
  );

  const page = await context.newPage();
  const networkTracker = createNetworkTracker(page);
  const firstFrame = fixture.playFrames[0];
  const lastFrame = fixture.playFrames.at(-1);

  async function waitFrameReady(frame, after = 0) {
    const manifest = fixture.manifestsByTaskId.get(frame.task_id);
    await page.waitForFunction(
      ({ taskId, contentId, frameIndex, since }) => {
        const h = window.__yoaoScenePlaybackHarness;
        const s = h?.state();
        return (
          s?.task === taskId &&
          s.ready === "ready" &&
          s.playback === "paused" &&
          s.canPlay &&
          h.hasGeometryDisplayed(contentId, frameIndex, since)
        );
      },
      {
        taskId: frame.task_id,
        contentId: manifest?.pointCloudContentId ?? null,
        frameIndex: frame.frame_index,
        since: after,
      },
      { timeout: 30_000 },
    );
  }

  async function waitCamerasAligned(frame, timeout = 10_000) {
    if (!isSixCameras) return 0;
    const manifest = fixture.manifestsByTaskId.get(frame.task_id);
    const started = await page.evaluate(() => performance.now());
    await page.waitForFunction(
      ({ expectedCameras }) => {
        const s = window.__yoaoScenePlaybackHarness?.state();
        if (!s || s.visibleCameras.length === 0) return false;
        return Object.entries(expectedCameras).every(([role, cid]) =>
          s.visibleCameras.some(
            (cam) => cam.role === role && cam.ready && (!cid || cam.contentId === cid),
          ),
        );
      },
      { expectedCameras: manifest?.cameras ?? {} },
      { timeout },
    );
    const finished = await page.evaluate(() => performance.now());
    return +(finished - started).toFixed(1);
  }

  async function jumpToFrame(frameIndex) {
    const input = page.getByTestId("playback-dock-frame-input");
    await input.fill(String(frameIndex - fixture.sceneStart));
    await input.press("Enter");
  }

  async function runStep(label, action, targetFrame, expectedFrames) {
    networkTracker.start();
    const startedAt = await page.evaluate(() => window.__yoaoScenePlaybackHarness.start());
    await action();
    await waitFrameReady(targetFrame, startedAt);
    const alignAfterStopMs = await waitCamerasAligned(targetFrame);
    const capture = await page.evaluate(() => window.__yoaoScenePlaybackHarness.read());
    const network = networkTracker.stop();
    const visibleCameraCount = isSixCameras
      ? Object.keys(fixture.manifestsByTaskId.get(targetFrame.task_id)?.cameras ?? {}).length
      : 0;
    return analyzePlaybackCapture(
      label,
      { ...capture, network, alignAfterStopMs },
      expectedFrames,
      fixture,
      rate,
      visibleCameraCount,
    );
  }

  try {
    process.stderr.write(
      `[scene-playback] profile=${profile} opening initial frame ${firstFrame.frame_index}\n`,
    );
    await page.goto(`/projects/${fixture.projectId}/review?task=${firstFrame.task_id}`);
    await waitFrameReady(firstFrame, 0);
    process.stderr.write(`[scene-playback] profile=${profile} initial frame ready\n`);

    if (isSixCameras) {
      await waitCamerasAligned(firstFrame);
      process.stderr.write(`[scene-playback] profile=${profile} initial cameras aligned\n`);
    }

    const rateSelect = page.getByRole("combobox", { name: "播放速率", exact: true });
    const rates = await rateSelect.evaluate((select) => Array.from(select.options, (o) => o.value));
    if (!rates.includes(String(rate))) {
      throw new Error(`POINTCLOUD_BENCH_PLAYBACK_RATE must be one of ${rates.join(", ")}`);
    }
    await rateSelect.selectOption(String(rate));
    const playBtn = page.getByTestId("playback-dock-play");

    const backend = await page
      .getByTestId("pointcloud-renderer-backend")
      .getAttribute("data-backend");
    const visibleCamerasInitial = await page.evaluate(
      () => window.__yoaoScenePlaybackHarness.state().visibleCameras.length,
    );

    process.stderr.write(`[scene-playback] profile=${profile} starting cold-first-play\n`);
    const coldFirstPlay = await runStep(
      "cold-first-play",
      () => playBtn.click(),
      lastFrame,
      fixture.playFrames.slice(1),
    );
    process.stderr.write(`[scene-playback] profile=${profile} cold-first-play done\n`);

    if (isSixCameras) {
      for (const frame of fixture.playFrames.slice(1, -1)) {
        const beforeWarm = await page.evaluate(() => performance.now());
        await jumpToFrame(frame.frame_index);
        await waitFrameReady(frame, beforeWarm);
        await waitCamerasAligned(frame);
      }
    }

    const beforeReturn = await page.evaluate(() => performance.now());
    await jumpToFrame(firstFrame.frame_index);
    await waitFrameReady(firstFrame, beforeReturn);
    await waitCamerasAligned(firstFrame);

    process.stderr.write(`[scene-playback] profile=${profile} starting warm-replay\n`);
    const warmReplay = await runStep(
      "warm-replay",
      () => playBtn.click(),
      lastFrame,
      fixture.playFrames.slice(1),
    );
    process.stderr.write(`[scene-playback] profile=${profile} warm-replay done\n`);

    const coldJumps = [];
    for (const target of fixture.jumpFrames) {
      coldJumps.push(
        await runStep(
          `cold-jump-${target.frame_index}`,
          () => jumpToFrame(target.frame_index),
          target,
          [target],
        ),
      );
    }

    const repeatJumps = [];
    for (const target of fixture.jumpFrames) {
      repeatJumps.push(
        await runStep(
          `repeat-jump-${target.frame_index}`,
          () => jumpToFrame(target.frame_index),
          target,
          [target],
        ),
      );
    }

    return {
      profile,
      viewport,
      backend,
      visibleCamerasInitial,
      coldFirstPlay,
      warmReplay,
      coldJumps: {
        samples: coldJumps.length,
        jumpToGeometryMs: summarize(coldJumps.map((j) => j.firstGeometryMs)),
        alignAfterSeekMs: summarize(coldJumps.map((j) => j.cameraLag.alignAfterStopOrSeekMs)),
        totalRequests: coldJumps.reduce((s, j) => s + j.network.totalRequests, 0),
        abortedOriginals: coldJumps.reduce((s, j) => s + j.network.abortedOriginals.count, 0),
        details: coldJumps,
      },
      repeatJumps: {
        samples: repeatJumps.length,
        jumpToGeometryMs: summarize(repeatJumps.map((j) => j.firstGeometryMs)),
        alignAfterSeekMs: summarize(repeatJumps.map((j) => j.cameraLag.alignAfterStopOrSeekMs)),
        totalRequests: repeatJumps.reduce((s, j) => s + j.network.totalRequests, 0),
        abortedOriginals: repeatJumps.reduce((s, j) => s + j.network.abortedOriginals.count, 0),
        details: repeatJumps,
      },
    };
  } finally {
    networkTracker.dispose();
    await context.close();
  }
}

export async function runScenePlaybackBenchmark(options) {
  const {
    baseUrl,
    email,
    password,
    projectId: explicitProjectId,
    taskId: explicitTaskId,
    rounds = 1,
  } = options;
  const rate = Number(process.env.POINTCLOUD_BENCH_PLAYBACK_RATE ?? "6");
  const frameCount = Number(process.env.POINTCLOUD_BENCH_PLAYBACK_FRAMES ?? "6");
  const colorize = process.env.POINTCLOUD_BENCH_COLORIZE === "1";
  const profiles = (process.env.POINTCLOUD_BENCH_CAMERA_PROFILES ?? "collapsed,six-cameras")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  const login = await apiJson(baseUrl, "/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  const headers = { Authorization: `Bearer ${login.access_token}` };
  const user = await apiJson(baseUrl, "/auth/me", { headers });
  const fixture = await resolveFixture(
    baseUrl,
    headers,
    explicitProjectId,
    explicitTaskId,
    frameCount,
  );

  const browser = await chromium.launch(
    process.platform === "darwin"
      ? { channel: "chrome", headless: false }
      : {
          headless: true,
          args: [
            "--enable-unsafe-webgpu",
            "--enable-features=Vulkan",
            "--use-angle=vulkan",
            "--disable-vulkan-surface",
            "--ignore-gpu-blocklist",
          ],
        },
  );

  try {
    const roundResults = [];
    for (let round = 1; round <= rounds; round++) {
      const profileResults = {};
      for (const profile of profiles) {
        profileResults[profile] = await runProfile(
          browser,
          baseUrl,
          login.access_token,
          user,
          fixture,
          profile,
          rate,
          colorize,
        );
      }
      roundResults.push({ round, profiles: profileResults });
    }
    return {
      scenario: "scene-playback",
      generatedAt: new Date().toISOString(),
      baseUrl,
      projectId: fixture.projectId,
      sceneName: fixture.sceneName,
      totalFrames: fixture.totalFrames,
      rate,
      colorize,
      playRange: [fixture.playFrames[0].frame_index, fixture.playFrames.at(-1).frame_index],
      jumpFrames: fixture.jumpFrames.map((f) => f.frame_index),
      rounds: roundResults,
    };
  } finally {
    await browser.close();
  }
}
