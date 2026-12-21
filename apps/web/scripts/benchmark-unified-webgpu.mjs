import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import typegpu from "unplugin-typegpu/vite";
import { build } from "vite";
import { buildEdgeTiff, createOctreeFixture } from "./benchmark-unified-webgpu-fixtures.mjs";
import {
  launchBenchmarkBrowser,
  readBrowserGpuEvidence,
  runWorkbenchBenchmark,
} from "./benchmark-unified-webgpu-workbench.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoWebDir = resolve(here, "..");

const { chromium } = await import(join(repoWebDir, "node_modules/@playwright/test/index.mjs"));
const { browserEnvironment } = await import(
  join(repoWebDir, "e2e/helpers/browser-environment.mjs")
);

const smoke = process.argv.includes("--smoke");
const workbench = process.argv.includes("--workbench");
if (process.argv.includes("--playback") && !workbench)
  throw new Error("--playback requires --workbench");
const buildOnly = process.argv.includes("--build-only");
if (buildOnly && (!smoke || workbench)) throw new Error("--build-only requires --smoke");
const rounds = Number(process.env.UNIFIED_GPU_BENCH_ROUNDS ?? (smoke ? 1 : 5));
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) {
  throw new Error("UNIFIED_GPU_BENCH_ROUNDS must be an integer from 1 to 10");
}
const expectDefaultEnabled =
  process.argv.includes("--expect-default-enabled") ||
  process.env.UNIFIED_GPU_EXPECT_DEFAULT === "1";
const outIdx = process.argv.indexOf("--output");
const outputPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;
if (outIdx >= 0 && (!outputPath || outputPath.startsWith("--"))) {
  throw new Error("--output requires a path");
}

async function writeReport(report) {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeFile(outputPath, json, "utf8");
  process.stdout.write(json);
}

if (workbench && smoke)
  throw new Error("--smoke applies only to the synthetic component benchmark");

const hostUptime = (() => {
  try {
    return execFileSync("uptime", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})();
const hostCores = os.cpus().length;

const zstd64RgbFixtureB64 =
  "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";

function buildBinaryPcd(numPoints, seedOffset) {
  const header =
    [
      "# .PCD v0.7",
      "VERSION 0.7",
      "FIELDS x y z",
      "SIZE 4 4 4",
      "TYPE F F F",
      "COUNT 1 1 1",
      `WIDTH ${numPoints}`,
      "HEIGHT 1",
      "VIEWPOINT 0 0 0 1 0 0 0",
      `POINTS ${numPoints}`,
      "DATA binary",
    ].join("\n") + "\n";
  const headerBytes = Buffer.from(header, "utf8");
  const body = Buffer.allocUnsafe(numPoints * 12);
  let s = (0x9e3779b9 ^ seedOffset) >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
  for (let i = 0; i < numPoints; i += 1) {
    const off = i * 12;
    body.writeFloatLE((rnd() - 0.5) * 80, off);
    body.writeFloatLE((rnd() - 0.5) * 80, off + 4);
    body.writeFloatLE(-1.6 + rnd() * 6, off + 8);
  }
  return Buffer.concat([headerBytes, body]);
}

const BENCH_ENTRY = `
import React from "react";
import { createRoot } from "react-dom/client";
import Konva from "konva";
import { clearOpfsBinaryCache } from "@/utils/opfsBinaryCache";
import { readUnifiedWebGpuExperiment, writeUnifiedWebGpuExperiment } from "@/pages/Workbench/engine-gpu/unifiedGpuExperiment";
import { getWorkbenchGpuRuntime } from "@/pages/Workbench/engine-gpu/runtime";
import { WebGpuClaheSurfaceRenderer } from "@/pages/Workbench/engine-gpu/clahePipeline";
import { MediaGpuUnderlay } from "@/pages/Workbench/engine-gpu/MediaGpuUnderlay";
import { IncrementalVectorScenePacker } from "@/pages/Workbench/engine-gpu/vectorPacker";
import { IncrementalBitMaskPacker } from "@/pages/Workbench/engine-gpu/maskBitTileShader";
import { VectorMaskGpuPass } from "@/pages/Workbench/engine-gpu/VectorMaskGpuPass";
import { GpuR32UintPicker } from "@/pages/Workbench/engine-gpu/gpuPicker";
import { GpuCuboidFitCompute } from "@/pages/Workbench/engine-gpu/cuboidFitCompute";
import { DEFAULT_ANNOTATION_VISUAL } from "@/pages/Workbench/stage/annotationVisual";
import { applyToneAndClaheToRgba } from "@/pages/Workbench/stage/shared/mediaImageEnhancer";
import {
  applyTiffPredictorDecode,
  compressTiffLzw,
  decompressTiffLeafTileBytes,
  TIFF_COMPRESSION_LZW,
  TIFF_COMPRESSION_ZSTD,
} from "@/pages/Workbench/stage/tiffLeafCodecs";
import { fitSizeAndBottom } from "@/pages/Workbench/stages/three-d/geometry/autofit";
import { compressPcdLzf, parsePcdPositionsFast } from "@/pages/Workbench/stages/three-d/geometry/pcdParser";
import { pointCloudRendererModeFromExperiment } from "@/pages/Workbench/stages/three-d/pointCloudExperiment";
import { PointCloudScene } from "@/pages/Workbench/stages/three-d/PointCloudScene";
import { decodeClientTiffTile, probeClientTiffManifest } from "@/pages/Workbench/stage/clientTileFallback";
import { imageTileGeometry } from "@/pages/Workbench/stage/imagePyramid";

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function renderOrThrow(renderer, request) {
  if (!renderer.renderFrame(request)) {
    throw new Error("WebGPU render returned false: " + request.sourceIdentity);
  }
}

function measureFrameIntervals(count, draw) {
  return new Promise((resolve, reject) => {
    const intervals = [];
    let lastAt;
    const tick = (at) => {
      if (lastAt !== undefined) intervals.push(at - lastAt);
      if (intervals.length === count) {
        resolve(intervals);
        return;
      }
      try {
        draw(intervals.length);
      } catch (error) {
        reject(error);
        return;
      }
      lastAt = at;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function percentile(sorted, p) {
  if (sorted.length === 0) throw new Error("No timing samples collected");
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Number(sorted[idx].toFixed(3));
}

function summarize(samples) {
  const s = [...samples].sort((a, b) => a - b);
  return {
    count: s.length,
    p50Ms: percentile(s, 0.5),
    p95Ms: percentile(s, 0.95),
    minMs: Number(s[0].toFixed(3)),
    maxMs: Number(s[s.length - 1].toFixed(3)),
  };
}

const medianOf = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return Number(s[Math.floor(s.length / 2)].toFixed(3));
};

function waitForNextMainRenderSubmit(host, getPointCount, expectedPoints, queue) {
  const previousPassCount = Number(host.dataset.pointcloudMainPassCount);
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!(Number(host.dataset.pointcloudMainPassCount) > previousPassCount)) return;
      if (getPointCount() !== expectedPoints) return;
      const submittedAt = Number(host.dataset.pointcloudLastSubmitAt);
      observer.disconnect();
      // Fence the device owned by Three.js, not the Workbench compute device.
      queue.onSubmittedWorkDone().then(() => {
        clearTimeout(timeout);
        resolve({ submittedAt, completedAt: performance.now() });
      }, (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error("Octree root main-viewport render did not complete"));
    }, 10_000);
    observer.observe(host, {
      attributes: true,
      attributeFilter: ["data-pointcloud-main-pass-count"],
    });
  });
}

window.__runUnifiedGpuBench = async ({
  rounds, smoke, zstd64RgbFixtureB64, manifestUrl, octreeManifest, pointBudget, focus, pcdPoints,
}) => {
  window.localStorage.clear();
  const defaultFlagOnFreshProfile = readUnifiedWebGpuExperiment();
  writeUnifiedWebGpuExperiment(true);
  await clearOpfsBinaryCache("pcd-decoded-v1");

  const runtime = getWorkbenchGpuRuntime();
  const session = await runtime.acquireSession();
  if (!session) throw new Error("WebGPU session unavailable on qualification origin");

  const adapterProbe = {
    origin: window.location.origin,
    isSecureContext: window.isSecureContext,
    ...session.adapterInfo,
    hasTimestampQuery: session.hasTimestampQuery,
    preferredFormat: session.preferredFormat,
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    defaultFlagOnFreshProfile,
  };

  const enhanceParams = {
    brightness: 1.06,
    contrast: 1.14,
    gamma: 1.32,
    invert: false,
    clahe: { enabled: true, clipLimit: 2.5, tilesX: 8, tilesY: 8 },
    rawCssFilter: "",
  };

  const w4k = smoke ? 480 : 3840;
  const h4k = smoke ? 264 : 2160;
  // Exercise a second draw batch, including the bottom-right tile, even in smoke mode.
  const cols = 10;
  const rows = 6;
  const tw = w4k / cols;
  const th = h4k / rows;
  const tileCanvases = [];
  const fullSrcCanvas = document.createElement("canvas");
  fullSrcCanvas.width = w4k;
  fullSrcCanvas.height = h4k;
  const fullCtx = fullSrcCanvas.getContext("2d", { willReadFrequently: true });

  for (let ry = 0; ry < rows; ry += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      const tc = document.createElement("canvas");
      tc.width = tw;
      tc.height = th;
      const tctx = tc.getContext("2d");
      const img = tctx.createImageData(tw, th);
      for (let y = 0; y < th; y += 1) {
        const gy = ry * th + y;
        for (let x = 0; x < tw; x += 1) {
          const gx = cx * tw + x;
          const idx = (y * tw + x) * 4;
          img.data[idx] = (gx * 3 + gy * 2) & 0xff;
          img.data[idx + 1] = ((gx ^ gy) * 5) & 0xff;
          img.data[idx + 2] = (128 + ((gx + gy) & 0x7f)) & 0xff;
          img.data[idx + 3] = 255;
        }
      }
      tctx.putImageData(img, 0, 0);
      fullCtx.drawImage(tc, cx * tw, ry * th);
      tileCanvases.push({
        key: "t-" + cx + "-" + ry,
        image: tc,
        decodedWidth: tw,
        decodedHeight: th,
        crop: { x: 0, y: 0, width: tw, height: th },
        world: { x: cx * tw, y: ry * th, width: tw, height: th },
      });
    }
  }

  const stageHost = document.getElementById("stage-host");

  const gpuCanvas4k = document.createElement("canvas");
  gpuCanvas4k.style.cssText = "position:absolute;inset:0;width:1280px;height:720px;";
  gpuCanvas4k.width = w4k;
  gpuCanvas4k.height = h4k;
  stageHost.appendChild(gpuCanvas4k);
  const claheRenderer = new WebGpuClaheSurfaceRenderer(runtime, session, gpuCanvas4k);

  const gpuRgba4k = await claheRenderer.renderAndReadbackRgba({
    sourceIdentity: "bench-4k-pyramid",
    viewport: { canvasWidth: w4k, canvasHeight: h4k, dpr: 1, panX: 0, panY: 0, scale: 1 },
    baseImage: null,
    imageWidth: w4k,
    imageHeight: h4k,
    tiles: tileCanvases,
    smoothing: true,
    enhanceParams,
  });
  if (!gpuRgba4k) throw new Error("4K CLAHE GPU readback returned null");

  const cpuOracleImg = fullCtx.getImageData(0, 0, w4k, h4k);
  applyToneAndClaheToRgba(cpuOracleImg.data, w4k, h4k, enhanceParams);
  let diffSum4k = 0;
  const totalPixels4k = w4k * h4k;
  for (let i = 0; i < totalPixels4k * 4; i += 4) {
    diffSum4k +=
      (Math.abs(gpuRgba4k[i] - cpuOracleImg.data[i]) +
        Math.abs(gpuRgba4k[i + 1] - cpuOracleImg.data[i + 1]) +
        Math.abs(gpuRgba4k[i + 2] - cpuOracleImg.data[i + 2])) /
      3;
  }
  const clahe4kMae = Number((diffSum4k / totalPixels4k).toFixed(6));

  const cpuClaheSamples = [];
  const gpuClaheSubmitP50s = [];
  const gpuClaheFenceP50s = [];
  const cpuScratchCanvas = document.createElement("canvas");
  cpuScratchCanvas.width = w4k;
  cpuScratchCanvas.height = h4k;
  const cpuScratchCtx = cpuScratchCanvas.getContext("2d", { willReadFrequently: true });

  for (let r = 0; r < rounds; r += 1) {
    const runCpu = () => {
      cpuScratchCtx.drawImage(fullSrcCanvas, 0, 0);
      const t0 = performance.now();
      const d = cpuScratchCtx.getImageData(0, 0, w4k, h4k);
      applyToneAndClaheToRgba(d.data, w4k, h4k, enhanceParams);
      cpuScratchCtx.putImageData(d, 0, 0);
      cpuClaheSamples.push(performance.now() - t0);
    };
    const runGpu = async () => {
      const sub = [];
      const fen = [];
      for (let k = 0; k < (smoke ? 2 : 5); k += 1) {
        await frame();
        const t0 = performance.now();
        renderOrThrow(claheRenderer, {
          sourceIdentity: "bench-4k-pyramid",
          viewport: {
            canvasWidth: w4k,
            canvasHeight: h4k,
            dpr: 1,
            panX: -k * 6,
            panY: -k * 4,
            scale: 1 + k * 0.01,
          },
          baseImage: null,
          imageWidth: w4k,
          imageHeight: h4k,
          tiles: tileCanvases,
          smoothing: true,
          enhanceParams,
        });
        sub.push(performance.now() - t0);
        await session.device.queue.onSubmittedWorkDone();
        fen.push(performance.now() - t0);
      }
      gpuClaheSubmitP50s.push(summarize(sub).p50Ms);
      gpuClaheFenceP50s.push(summarize(fen).p50Ms);
    };
    if (r % 2 === 0) {
      runCpu();
      await runGpu();
    } else {
      await runGpu();
      runCpu();
    }
  }
  claheRenderer.dispose();
  gpuCanvas4k.remove();

  async function measureDecodedVideo(width, height) {
    const videoChunks = [];
    let videoDecoderConfig = null;
    let videoEncoderError = null;
    const gopFrames = smoke ? 6 : 5;
    const encSrcCanvas = new OffscreenCanvas(width, height);
    const encSrcCtx = encSrcCanvas.getContext("2d");
    const vEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        videoChunks.push(chunk);
        if (meta?.decoderConfig) videoDecoderConfig = meta.decoderConfig;
      },
      error: (error) => { videoEncoderError = error; },
    });
    try {
      vEncoder.configure({
        codec: "vp8",
        width,
        height,
        bitrate: smoke ? 500_000 : 18_000_000,
        framerate: 30,
      });
      for (let i = 0; i < gopFrames; i += 1) {
        encSrcCtx.drawImage(fullSrcCanvas, 0, 0, width, height);
        encSrcCtx.fillStyle = "#dce7f7";
        encSrcCtx.fillRect((0.04 + i * 0.013) * width, 0.083 * height, 0.12 * width, 0.14 * height);
        const encVf = new VideoFrame(encSrcCanvas, { timestamp: i * 33333 });
        try {
          vEncoder.encode(encVf, { keyFrame: i === 0 });
        } finally {
          encVf.close();
        }
      }
      await vEncoder.flush();
      if (videoEncoderError) throw videoEncoderError;
    } finally {
      if (vEncoder.state !== "closed") vEncoder.close();
  }
    if (videoChunks.length !== gopFrames || !videoDecoderConfig || videoChunks[0].type !== "key") {
      throw new Error("VideoEncoder did not produce the full VP8 GOP");
  }

    const videoCanvas = document.createElement("canvas");
    videoCanvas.style.cssText = "position:absolute;inset:0;width:1280px;height:720px;";
    videoCanvas.width = width;
    videoCanvas.height = height;
    stageHost.appendChild(videoCanvas);
    const videoRenderer = new WebGpuClaheSurfaceRenderer(runtime, session, videoCanvas);

    let videoFrameToken = 0;
    let decodedVideoFrames = 0;
    const videoGpuSamples = [];
    const videoCpuSamples = [];
    const videoTelemetryBefore = runtime.getStatus(true);
    const videoFrameViewport = {
      canvasWidth: width, canvasHeight: height, dpr: 1, panX: 0, panY: 0, scale: 1,
    };

    async function withDecodedGop(useFrame) {
      const decoded = [];
      let codecError = null;
      const decoder = new VideoDecoder({
        output: (videoFrame) => decoded.push(videoFrame),
        error: (error) => { codecError = error; },
      });
      try {
        decoder.configure(videoDecoderConfig);
        for (const chunk of videoChunks) decoder.decode(chunk);
        await decoder.flush();
        if (codecError) throw codecError;
        if (decoded.length !== gopFrames) throw new Error("VideoDecoder dropped a GOP frame");
        for (let i = 0; i < decoded.length; i += 1) {
          const videoFrame = decoded[i];
          if (videoFrame.timestamp !== i * 33333 ||
              videoFrame.displayWidth !== width || videoFrame.displayHeight !== height) {
            throw new Error("VideoDecoder returned an unexpected frame");
          }
          await useFrame(videoFrame);
        }
      } finally {
        for (const videoFrame of decoded) {
          if (videoFrame.codedWidth !== 0) videoFrame.close();
        }
        if (decoder.state !== "closed") decoder.close();
      }
  }

    async function renderGpuVideoFrame(source, samples) {
      // Let each decoded frame get its own animation tick and queue fence.
      await frame();
      const before = runtime.getStatus(true);
      const request = {
        sourceIdentity: "decoded-vp8",
        viewport: videoFrameViewport,
        baseImage: null,
        externalVideo: {
          source,
          frameToken: ++videoFrameToken,
          width: source.displayWidth,
          height: source.displayHeight,
          closeSourceAfterSubmit: true,
        },
        imageWidth: width,
        imageHeight: height,
        tiles: [],
        smoothing: true,
        enhanceParams,
      };
      const t0 = performance.now();
      renderOrThrow(videoRenderer, request);
      await session.device.queue.onSubmittedWorkDone();
      const elapsed = performance.now() - t0;
      const after = runtime.getStatus(true);
      if (source.codedWidth !== 0 ||
          after.ingestedVideoFrames !== before.ingestedVideoFrames + 1 ||
          after.closedVideoFrames !== before.closedVideoFrames + 1 ||
          after.externalImportFailures !== before.externalImportFailures) {
        throw new Error("VP8 frame was not imported via external texture and closed");
      }
      if (samples) {
        samples.push(elapsed);
        decodedVideoFrames += 1;
      }
  }

    async function renderCpuVideoFrame(source) {
      await frame();
      const t0 = performance.now();
      cpuScratchCtx.drawImage(source, 0, 0);
      const d = cpuScratchCtx.getImageData(0, 0, width, height);
      applyToneAndClaheToRgba(d.data, width, height, enhanceParams);
      cpuScratchCtx.putImageData(d, 0, 0);
      videoCpuSamples.push(performance.now() - t0);
      source.close();
  }

    await withDecodedGop((source) => renderGpuVideoFrame(source));
    for (let r = 0; r < rounds; r += 1) {
      const runVideoGpu = async () => {
        for (let b = 0; b < (smoke ? 1 : 10); b += 1) {
          await withDecodedGop((source) => renderGpuVideoFrame(source, videoGpuSamples));
        }
      };
      if (r % 2 === 0) {
        await withDecodedGop(renderCpuVideoFrame);
        await runVideoGpu();
      } else {
        await runVideoGpu();
        await withDecodedGop(renderCpuVideoFrame);
      }
  }
    const videoTelemetryAfter = runtime.getStatus(true);
    const videoFramesImported = videoTelemetryAfter.ingestedVideoFrames - videoTelemetryBefore.ingestedVideoFrames;
    const videoFramesClosed = videoTelemetryAfter.closedVideoFrames - videoTelemetryBefore.closedVideoFrames;
    videoRenderer.dispose();
    videoCanvas.remove();
    return {
      width, height, codec: "vp8",
      cpuDecodedFrameDrawAndEnhance: summarize(videoCpuSamples),
      webgpuDecodedFrameRenderCallToFence: summarize(videoGpuSamples),
      timedDecodedVideoFrames: decodedVideoFrames,
      totalFramesImportedIncludingWarmup: videoFramesImported,
      totalFramesClosedIncludingWarmup: videoFramesClosed,
      note: "Decode is untimed. Every measured decoded frame gets a separate animation tick and GPU fence.",
    };
  }

  const videoExternalTextureClahe = await measureDecodedVideo(w4k, h4k);
  const videoExternalTextureClahe1080 = await measureDecodedVideo(w4k / 2, h4k / 2);

  const gridCols = smoke ? 40 : 200;
  const gridRows = smoke ? 25 : 125;
  const shapeCount2d = gridCols * gridRows;
  const shapes2d = [];
  for (let i = 0; i < shapeCount2d - 2; i += 1) {
    const col = i % gridCols;
    const row = Math.floor(i / gridCols);
    const bx = (col + 0.15) / gridCols;
    const by = (row + 0.15) / gridRows;
    const bw = 0.7 / gridCols;
    const bh = 0.7 / gridRows;
    if (i % 3 === 0) {
      shapes2d.push({
        id: "s-" + i,
        cls: "car",
        x: bx,
        y: by,
        w: bw,
        h: bh,
        zOrder: i,
      });
    } else {
      shapes2d.push({
        id: "s-" + i,
        cls: "lane",
        x: bx,
        y: by,
        w: bw,
        h: bh,
        zOrder: i,
        polygon: [
          [bx, by],
          [bx + bw, by],
          [bx + bw * 0.85, by + bh],
          [bx + bw * 0.1, by + bh * 0.9],
        ],
      });
    }
  }
  shapes2d.push({
    id: "hole-underlay",
    cls: "car",
    x: 0.49,
    y: 0.49,
    w: 0.02,
    h: 0.02,
    zOrder: shapeCount2d + 9,
  }, {
    id: "hero-holed",
    cls: "building",
    x: 0.4,
    y: 0.4,
    w: 0.2,
    h: 0.2,
    zOrder: shapeCount2d + 10,
    polygon: [
      [0.4, 0.4],
      [0.6, 0.4],
      [0.6, 0.6],
      [0.4, 0.6],
    ],
    holes: [
      [
        [0.46, 0.46],
        [0.54, 0.46],
        [0.54, 0.54],
        [0.46, 0.54],
      ],
    ],
  });

  const tiledEditorTiles = [];
  const maskSize = smoke ? 32 : 256;
  for (let t = 0; t < 10; t += 1) {
    const alpha = new Uint8Array(maskSize * maskSize);
    const packedBits = new Uint8Array(alpha.length / 8);
    for (let y = 0; y < maskSize; y += 1) {
      for (let x = 0; x < maskSize; x += 1) {
        const dx = x - maskSize / 2;
        const dy = y - maskSize / 2;
        if (dx * dx + dy * dy <= (maskSize * 0.375) ** 2) {
          const idx = y * maskSize + x;
          alpha[idx] = 255;
          packedBits[idx >> 3] |= 1 << (idx & 7);
        }
      }
    }
    tiledEditorTiles.push({
      key: "mask-tile-" + t,
      x: Math.round((120 + t * 340) * w4k / 3840),
      y: Math.round((220 + (t % 3) * 420) * h4k / 2160),
      width: maskSize,
      height: maskSize,
      revision: 1,
      alpha,
      packedBits,
    });
  }

  const vpW = 1280;
  const vpH = 800;
  const vecCanvas = document.createElement("canvas");
  vecCanvas.style.cssText = "position:absolute;inset:0;width:1280px;height:800px;";
  vecCanvas.width = vpW;
  vecCanvas.height = vpH;
  stageHost.appendChild(vecCanvas);
  const vecClahe = new WebGpuClaheSurfaceRenderer(runtime, session, vecCanvas);
  const vecPacker = new IncrementalVectorScenePacker();
  const maskPacker = new IncrementalBitMaskPacker();
  const vecPass = new VectorMaskGpuPass(runtime, session);
  const picker = new GpuR32UintPicker(runtime, session);

  const emptySet = new Set();
  const objectColorState = { mode: "class", seed: 0 };
  const packedMasks = maskPacker.packMaskScene({
    imgW: w4k,
    imgH: h4k,
    visual: DEFAULT_ANNOTATION_VISUAL,
    fadedOpacity: 0.25,
    objectColorState,
    tiledEditorTiles,
    excludedIds: emptySet,
    startingDrawRank: 0,
    startingPickId: 1,
  });
  const packedVectors = vecPacker.packImageScene({
    imgW: w4k,
    imgH: h4k,
    visual: DEFAULT_ANNOTATION_VISUAL,
    fadedOpacity: 0.25,
    objectColorState,
    aiBoxes: [],
    visibleSortedUserBoxes: shapes2d,
    excludedIds: emptySet,
    startingDrawRank: packedMasks.nextDrawRank,
    startingPickId: packedMasks.nextPickId,
  });
  vecPass.syncScene({
    masks: packedMasks,
    vectors: packedVectors,
    imageWidth: w4k,
    imageHeight: h4k,
  });
  if (packedVectors.shapeCount !== shapeCount2d || packedMasks.tileCount !== tiledEditorTiles.length) {
    throw new Error("Vector/mask scene did not pack every fixture primitive");
  }

  const baselineScale = 0.32 * 3840 / w4k;
  const trajectory = (i) => {
    const angle = i * 2 * Math.PI / 60;
    return {
      canvasWidth: vpW, canvasHeight: vpH, dpr: 1,
      panX: -95 + Math.cos(angle) * 95,
      panY: -45 + Math.sin(angle) * 45,
      scale: baselineScale * (1 + 0.16 * (1 - Math.cos(angle))),
    };
  };
  const renderVectorFrame = (i) => renderOrThrow(vecClahe, {
    sourceIdentity: "tiled-image-with-vector-and-mask",
    viewport: trajectory(i),
    baseImage: null,
    imageWidth: w4k,
    imageHeight: h4k,
    tiles: tileCanvases,
    smoothing: true,
    enhanceParams,
    vectorMaskOverlay: vecPass,
  });
  renderVectorFrame(0);
  await session.device.queue.onSubmittedWorkDone();

  const previousKonvaAutoDraw = Konva.autoDrawEnabled;
  Konva.autoDrawEnabled = false;
  const konvaDiv = document.createElement("div");
  konvaDiv.style.cssText = "position:absolute;inset:0;width:1280px;height:800px;display:none;";
  document.body.appendChild(konvaDiv);
  const konvaStage = new Konva.Stage({ container: konvaDiv, width: vpW, height: vpH });
  const konvaLayer = new Konva.Layer({ listening: false });
  konvaStage.add(konvaLayer);
  konvaLayer.add(new Konva.Image({ image: fullSrcCanvas, listening: false }));
  for (const tile of tiledEditorTiles) {
    konvaLayer.add(new Konva.Circle({
      x: tile.x + maskSize / 2, y: tile.y + maskSize / 2, radius: maskSize * 0.375,
      fill: "rgba(56,189,248,0.25)", listening: false,
    }));
  }
  for (let i = 0; i < shapes2d.length; i += 1) {
    const sh = shapes2d[i];
    if (!sh.polygon) {
      konvaLayer.add(
        new Konva.Rect({
          x: sh.x * w4k,
          y: sh.y * h4k,
          width: sh.w * w4k,
          height: sh.h * h4k,
          fill: "rgba(56,189,248,0.25)",
          stroke: "#38bdf8",
          strokeWidth: 1.5,
          listening: false,
        }),
      );
    } else if (sh.holes) {
      const ring = (vertices) => vertices.map(([x, y]) => x * w4k + " " + y * h4k).join(" L ");
      konvaLayer.add(new Konva.Path({
        data: "M " + ring(sh.polygon) + " Z M " + ring([...sh.holes[0]].reverse()) + " Z",
        fill: "rgba(34,197,94,0.25)", stroke: "#22c55e", strokeWidth: 1.5, listening: false,
      }));
    } else {
      const pts = [];
      for (const [px, py] of sh.polygon) {
        pts.push(px * w4k, py * h4k);
      }
      konvaLayer.add(
        new Konva.Line({
          points: pts,
          closed: true,
          fill: "rgba(34,197,94,0.25)",
          stroke: "#22c55e",
          strokeWidth: 1.5,
          listening: false,
        }),
      );
    }
  }

  const konvaRaf = [];
  const webgpuRaf = [];
  const webgpuFence = [];
  const vectorFrames = smoke ? 6 : 120;
  const drawKonva = (i) => {
    const { panX, panY, scale } = trajectory(i);
    konvaStage.position({ x: panX, y: panY });
    konvaStage.scale({ x: scale, y: scale });
    konvaLayer.draw();
  };
  for (let r = 0; r < rounds; r += 1) {
    const runKonva = async () => {
      vecCanvas.style.display = "none";
      konvaDiv.style.display = "";
      drawKonva(0);
      await frame();
      konvaRaf.push(...await measureFrameIntervals(vectorFrames, drawKonva));
      konvaDiv.style.display = "none";
      vecCanvas.style.display = "";
    };
    const runWebGpuVec = async () => {
      renderVectorFrame(0);
      await session.device.queue.onSubmittedWorkDone();
      webgpuRaf.push(...await measureFrameIntervals(vectorFrames, renderVectorFrame));
      await session.device.queue.onSubmittedWorkDone();
      for (let k = 0; k < (smoke ? 3 : 30); k += 1) {
        await frame();
        const t0 = performance.now();
        renderVectorFrame(k * 4);
        await session.device.queue.onSubmittedWorkDone();
        webgpuFence.push(performance.now() - t0);
      }
    };
    if (r % 2 === 0) {
      await runKonva();
      await runWebGpuVec();
    } else {
      await runWebGpuVec();
      await runKonva();
    }
  }
  Konva.autoDrawEnabled = previousKonvaAutoDraw;
  konvaStage.destroy();
  konvaDiv.remove();

  // Targets include far-apart cells, a miss, and an actual object beneath a polygon hole.
  const cellProbes = [
    shapes2d[0], shapes2d[gridCols - 2], shapes2d[gridCols * 7],
    shapes2d[gridCols * (gridRows - 4) + gridCols - 4],
    shapes2d[gridCols * (gridRows - 2) + 2],
  ].map((s) => [s.x + s.w * 0.45, s.y + s.h * 0.45, s.id]);
  const pickProbes = [
    [0.42, 0.42, "hero-holed"],
    [0.5, 0.5, "hole-underlay"],
    [1 - 1 / gridCols, 1 - 0.5 / gridRows, null],
    ...cellProbes,
  ];
  const coldPickSamples = [];
  const warmPickSamples = [];
  for (let i = 0; i < (smoke ? 2 : 7); i += 1) {
    const pickVp = {
      canvasWidth: vpW, canvasHeight: vpH, dpr: 1,
      panX: 15 + i * 3, panY: 11 + i * 7, scale: baselineScale * 0.98 - i * 0.001,
    };
    const pick = async ([x, y, expected]) => {
      const at = performance.now();
      const result = await picker.pickAtScreenPoint(
        vecPass, pickVp, pickVp.panX + x * w4k * pickVp.scale,
        pickVp.panY + y * h4k * pickVp.scale,
      );
      if (result.source !== "r32uint-gpu" || result.annotationId !== expected ||
          (expected === null ? result.rawPickId !== 0 : result.rawPickId === 0)) {
        throw new Error("Incorrect uint pick: expected " + expected + ", got " + result.annotationId);
      }
      return performance.now() - at;
    };
    for (const probe of pickProbes) {
      picker.invalidateHoverCache();
      coldPickSamples.push(await pick(probe));
    }
    for (const probe of pickProbes) warmPickSamples.push(await pick(probe));
  }

  picker.dispose();
  vecPass.dispose();
  vecClahe.dispose();
  vecCanvas.remove();

  const pcRendererMode = pointCloudRendererModeFromExperiment(true);
  const octScene = await PointCloudScene.create(stageHost, { rendererMode: pcRendererMode });
  const threeBackend = octScene.getRendererStatus().actualBackend;
  const threeDevice = octScene.renderer.backend.device;
  if (threeBackend !== "webgpu" || !threeDevice) throw new Error("Three.js WebGPU device not active");
  octScene.setPointBudgetConfig({ mode: "manual", manualBudget: pointBudget });
  const root = octreeManifest.nodes[0];
  const chunkUrl = new URL(octreeManifest.chunk_file.url, manifestUrl).href;
  const byRange = new Map(octreeManifest.nodes.map((node) => [
    "bytes=" + node.byte_offset + "-" + (node.byte_offset + node.byte_length - 1),
    node,
  ]));
  const octreeRanges = [];
  const octreeFetch = async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(url, manifestUrl).href !== chunkUrl) return response;
    const range = new Headers(init?.headers).get("Range");
    const node = byRange.get(range);
    const expectedContentRange = "bytes " + range?.slice(6) + "/" + octreeManifest.chunk_file.size_bytes;
    if (!node || response.status !== 206 ||
        response.headers.get("Content-Range") !== expectedContentRange ||
        Number(response.headers.get("Content-Length")) !== node.byte_length) {
      throw new Error("Octree node was not served by an exact HTTP 206 range: " + range);
    }
    octreeRanges.push({ nodeId: node.id, status: response.status, range, bytes: node.byte_length });
    return response;
  };
  const octreeLoadStartedAt = performance.now();
  const [rootFrame, { octCold, rootReadyAt }] = await Promise.all([
    waitForNextMainRenderSubmit(
      stageHost, () => (octScene.getPointPositions()?.length ?? 0) / 3,
      root.point_count, threeDevice.queue,
    ),
    octScene.loadOctreeLodManifest(manifestUrl, {
      awaitInitialRefinement: false,
      fetchImpl: octreeFetch,
    }).then((octCold) => ({ octCold, rootReadyAt: performance.now() })),
  ]);
  if (octCold.renderedPoints !== root.point_count || octCold.activeNodeCount !== 1 ||
      octCold.totalPoints !== octreeManifest.total_points || octreeRanges[0]?.nodeId !== root.id) {
    throw new Error("Octree root preview did not commit the streamed root points");
  }
  if (!(octreeLoadStartedAt + octCold.rootFirstFrameMs <= rootReadyAt &&
        rootReadyAt <= rootFrame.submittedAt && rootFrame.submittedAt <= rootFrame.completedAt)) {
    throw new Error("Octree main viewport root submission or completion was not observed");
  }
  octScene.setTriViewBox({ center: focus.center, size: focus.size, rotation: focus.rotation });
  const octRefined = await octScene.refineOctreeLodForCurrentView();
  if (!octRefined || octRefined.activeNodeCount <= 1 || octRefined.triViewLeafCount === 0 ||
      octRefined.culledNodeCount === 0 || octRefined.renderedPoints <= root.point_count ||
      octRefined.renderedPoints > pointBudget || !octreeRanges.some((r) => r.nodeId === focus.nodeId)) {
    throw new Error("Octree TriView refinement did not load its focus leaf within the point budget");
  }
  const octreeReadbackCounters = octScene.getReadbackCounters();

  const pcdUrls = [0, 1, 2, 3].map((i) => window.location.origin + "/__pcd/frame-" + i + ".pcd");
  const pcdHost = document.createElement("div");
  pcdHost.style.cssText = "position:fixed;left:0;top:0;width:960px;height:600px;";
  document.body.appendChild(pcdHost);
  const pcdScene = await PointCloudScene.create(pcdHost, { rendererMode: pcRendererMode });
  async function loadPcdSequence() {
    const samples = [];
    for (const url of pcdUrls) {
      const t0 = performance.now();
      const loaded = await pcdScene.loadPcd(url, "iso_8855");
      samples.push(performance.now() - t0);
      if (loaded.totalPoints !== pcdPoints || loaded.renderedPoints !== pcdPoints) {
        throw new Error("PCD load did not yield all expected points");
      }
      await frame();
    }
    return samples;
  }
  const pcdCold = await loadPcdSequence();
  const pcdWarm = await loadPcdSequence();

  const numPts5M = smoke ? 10_000 : 5_000_000;
  const positions5M = new Float32Array(numPts5M * 3);
  let fitSeed = 0x13579bdf;
  const fitRand = () => {
    fitSeed = (Math.imul(fitSeed, 1664525) + 1013904223) >>> 0;
    return fitSeed / 0xffffffff;
  };
  const yaw = 0.37;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  for (let i = 0; i < numPts5M; i += 1) {
    const i3 = i * 3;
    if (i >= numPts5M * 0.16 && i < numPts5M * 0.2) {
      const lx = -2.15 + fitRand() * 4.1;
      const ly = -0.88 + fitRand() * 1.82;
      const lz = -0.72 + fitRand() * 1.48;
      positions5M[i3] = 14.5 + cosY * lx - sinY * ly;
      positions5M[i3 + 1] = -6.2 + sinY * lx + cosY * ly;
      positions5M[i3 + 2] = 0.65 + lz;
    } else {
      const a = (i / numPts5M) * Math.PI * 2;
      const r = 6 + fitRand() * 95;
      positions5M[i3] = Math.cos(a) * r;
      positions5M[i3 + 1] = Math.sin(a) * r;
      positions5M[i3 + 2] = -2.2 + fitRand() * 14;
    }
  }
  const loosePsr = { center: [14.2, -6.0, 0.85], size: [6.8, 3.6, 3.2], rotation: [0.02, -0.015, yaw] };
  const fitSession = (await runtime.acquireSession({ domain: "3d-multimodal" })) ?? session;
  const gpuFit = new GpuCuboidFitCompute(runtime, fitSession);
  gpuFit.syncPointPositions("unified-5m", positions5M);
  await fitSession.device.queue.onSubmittedWorkDone();

  const cpuFitRef = fitSizeAndBottom(positions5M, loosePsr, 0.05);
  const gpuFitRef = await gpuFit.fitCuboidLimits(positions5M, loosePsr, "size_and_bottom", { padding: 0.05 }, "unified-5m");
  const fitParityMaxDiffM = Math.max(
    Math.abs(cpuFitRef.center[0] - gpuFitRef.psr.center[0]),
    Math.abs(cpuFitRef.center[1] - gpuFitRef.psr.center[1]),
    Math.abs(cpuFitRef.center[2] - gpuFitRef.psr.center[2]),
    Math.abs(cpuFitRef.size[0] - gpuFitRef.psr.size[0]),
    Math.abs(cpuFitRef.size[1] - gpuFitRef.psr.size[1]),
    Math.abs(cpuFitRef.size[2] - gpuFitRef.psr.size[2]),
  );

  for (let w = 0; w < 6; w += 1) {
    await gpuFit.fitCuboidLimits(positions5M, loosePsr, "size_and_bottom", { padding: 0.05 }, "unified-5m");
  }

  const cpuFitP95s = [];
  const gpuFitWallP95s = [];
  const gpuFitKernelP95s = [];
  for (let r = 0; r < rounds; r += 1) {
    const runCpuFit = () => {
      const s = [];
      for (let k = 0; k < 4; k += 1) {
        const p = { center: [loosePsr.center[0] + k * 0.01, loosePsr.center[1], loosePsr.center[2]], size: loosePsr.size, rotation: loosePsr.rotation };
        const t0 = performance.now();
        fitSizeAndBottom(positions5M, p, 0.05);
        s.push(performance.now() - t0);
      }
      cpuFitP95s.push(summarize(s).p95Ms);
    };
    const runGpuFit = async () => {
      await gpuFit.fitCuboidLimits(positions5M, loosePsr, "size_and_bottom", { padding: 0.05 }, "unified-5m");
      const ws = [];
      const ks = [];
      for (let k = 0; k < 5; k += 1) {
        const p = { center: [loosePsr.center[0] + k * 0.01, loosePsr.center[1], loosePsr.center[2]], size: loosePsr.size, rotation: loosePsr.rotation };
        const res = await gpuFit.fitCuboidLimits(positions5M, p, "size_and_bottom", { padding: 0.05 }, "unified-5m");
        ws.push(res.latencyMs);
        if (res.gpuComputeMs != null) ks.push(res.gpuComputeMs);
      }
      gpuFitWallP95s.push(summarize(ws).p95Ms);
      if (ks.length > 0) gpuFitKernelP95s.push(summarize(ks).p95Ms);
    };
    if (r % 2 === 0) {
      runCpuFit();
      await runGpuFit();
    } else {
      await runGpuFit();
      runCpuFit();
    }
  }
  gpuFit.dispose();
  octScene.dispose();
  pcdScene.dispose();
  pcdHost.remove();

  const numPts2M = smoke ? 2_000 : 2_000_000;
  const pcdHeader2M = [
    "VERSION 0.7",
    "FIELDS x y z",
    "SIZE 4 4 4",
    "TYPE F F F",
    "COUNT 1 1 1",
    "WIDTH " + numPts2M,
    "HEIGHT 1",
    "POINTS " + numPts2M,
    "DATA binary_compressed",
    "",
  ].join("\\n");
  const pcdHeaderBytes = new TextEncoder().encode(pcdHeader2M);
  const raw2M = new Uint8Array(numPts2M * 12);
  const raw2MView = new DataView(raw2M.buffer);
  for (let i = 0; i < numPts2M; i += 1) {
    raw2MView.setFloat32(i * 4, (i % 2000) * 0.05, true);
    raw2MView.setFloat32(numPts2M * 4 + i * 4, Math.floor(i / 2000) * 0.05, true);
    raw2MView.setFloat32(numPts2M * 8 + i * 4, (i % 32) * 0.1, true);
  }
  const lzfCompressed2M = compressPcdLzf(raw2M);
  const lzfPcdBuf = new ArrayBuffer(pcdHeaderBytes.byteLength + 8 + lzfCompressed2M.byteLength);
  const lzfPcdBytes = new Uint8Array(lzfPcdBuf);
  lzfPcdBytes.set(pcdHeaderBytes, 0);
  const lzfSizeView = new DataView(lzfPcdBuf, pcdHeaderBytes.byteLength, 8);
  lzfSizeView.setUint32(0, lzfCompressed2M.byteLength, true);
  lzfSizeView.setUint32(4, raw2M.byteLength, true);
  lzfPcdBytes.set(lzfCompressed2M, pcdHeaderBytes.byteLength + 8);

  const lzfSamples = [];
  let lzfParsedCount = 0;
  for (let r = 0; r < rounds; r += 1) {
    const t0 = performance.now();
    const parsed = parsePcdPositionsFast(lzfPcdBuf, 5_000_000);
    lzfSamples.push(performance.now() - t0);
    lzfParsedCount = parsed?.renderedPoints ?? 0;
    for (const i of [0, Math.floor(numPts2M / 2), numPts2M - 1]) {
      const expected = [(i % 2000) * 0.05, Math.floor(i / 2000) * 0.05, (i % 32) * 0.1];
      if (!parsed || expected.some((value, axis) => parsed.positions[i * 3 + axis] !== Math.fround(value))) {
        throw new Error("LZF PCD decoded incorrect coordinates for point " + i);
      }
    }
  }

  const zstdBin = Uint8Array.from(atob(zstd64RgbFixtureB64), (c) => c.charCodeAt(0));
  const expected64Rgb = new Uint8Array(64 * 64 * 3);
  for (let i = 0; i < expected64Rgb.length; i += 1) {
    expected64Rgb[i] = ((i * 17) ^ ((i >>> 5) * 13)) & 0xff;
  }
  const zstdSamples = [];
  let zstdExact = true;
  for (let r = 0; r < rounds; r += 1) {
    const t0 = performance.now();
    const dec = decompressTiffLeafTileBytes(zstdBin, TIFF_COMPRESSION_ZSTD, expected64Rgb.length);
    zstdSamples.push(performance.now() - t0);
    zstdExact &&= dec.length === expected64Rgb.length && dec.every((value, i) => value === expected64Rgb[i]);
  }

  const lzwPredicted = expected64Rgb.map((value, i) =>
    i % (64 * 3) < 3 ? value : (value - expected64Rgb[i - 3]) & 255,
  );
  const lzwEncoded = compressTiffLzw(lzwPredicted);
  const lzwDecoded = applyTiffPredictorDecode(
    decompressTiffLeafTileBytes(lzwEncoded, TIFF_COMPRESSION_LZW, expected64Rgb.length),
    64,
    64,
    3,
    8,
    2,
    true,
  );
  let lzwExact = lzwDecoded.length === expected64Rgb.length;
  for (let i = 0; lzwExact && i < lzwDecoded.length; i += 1) {
    if (lzwDecoded[i] !== expected64Rgb[i]) lzwExact = false;
  }

  const tiffUrl = new URL("/__edge.tiff", manifestUrl).href;
  const tiffSignal = AbortSignal.timeout(10_000);
  const tiffProbe = await probeClientTiffManifest(tiffUrl, "bench-tiff-edge-v1", tiffSignal);
  const tiffManifest = tiffProbe?.manifest;
  const edgeCoordinate = { level: 0, x: 1, y: 1 };
  if (!tiffManifest || tiffManifest.width !== 71 || tiffManifest.height !== 69) {
    throw new Error("Client TIFF worker did not recognize the edge fixture");
  }
  const edge = imageTileGeometry("bench-tiff-edge", tiffManifest, edgeCoordinate);
  const tiffTile = await decodeClientTiffTile({
    url: tiffUrl, sourceFingerprint: tiffManifest.sourceFingerprint,
    width: edge.decodedWidth, height: edge.decodedHeight,
    ...edgeCoordinate, signal: tiffSignal,
  });
  if (!tiffTile || tiffTile.width !== 7 || tiffTile.height !== 5 ||
      edge.decodedWidth !== tiffTile.width || edge.decodedHeight !== tiffTile.height) {
    throw new Error("Client TIFF worker returned an incorrectly sized bottom-right tile");
  }
  let tiffEdgeExact = true;
  try {
    const edgeCanvas = new OffscreenCanvas(7, 5);
    const edgeCtx = edgeCanvas.getContext("2d", { willReadFrequently: true });
    edgeCtx.drawImage(tiffTile.image, 0, 0);
    const pixels = edgeCtx.getImageData(0, 0, 7, 5).data;
    for (let y = 0; y < 5; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const src = (y * 64 + x) * 3;
        const dst = (y * 7 + x) * 4;
        tiffEdgeExact &&= pixels[dst] === expected64Rgb[src] &&
          pixels[dst + 1] === expected64Rgb[src + 1] &&
          pixels[dst + 2] === expected64Rgb[src + 2] && pixels[dst + 3] === 255;
      }
    }
  } finally {
    tiffTile.release();
  }

  const underlayHost = document.createElement("div");
  underlayHost.style.cssText = "position:fixed;left:0;top:0;width:320px;height:200px;";
  document.body.appendChild(underlayHost);
  const underlayRoot = createRoot(underlayHost);
  underlayRoot.render(
    React.createElement(MediaGpuUnderlay, {
      sourceIdentity: "loss-recovery-check",
      canvasWidth: 320,
      canvasHeight: 200,
      panX: 0,
      panY: 0,
      scale: 1,
      baseImage: tileCanvases[0].image,
      imageWidth: tw,
      imageHeight: th,
      imageSmoothingEnabled: true,
      mediaEnhance: enhanceParams,
    }),
  );
  const waitForUnderlayBackend = async (expected, timeoutMs = 1500) => {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      await new Promise((res) => requestAnimationFrame(res));
      const actual = underlayHost.querySelector("canvas")?.dataset.gpuBackend ?? null;
      if (actual === expected) return actual;
      await new Promise((res) => setTimeout(res, 16));
    }
    return underlayHost.querySelector("canvas")?.dataset.gpuBackend ?? null;
  };
  const backendBeforeLoss = await waitForUnderlayBackend("webgpu");
  runtime.simulateDeviceLossForTesting("unified-bench-fault-injection");
  const visibleBackendAfterLoss = await waitForUnderlayBackend("webgl2-media-fallback");
  const statusAfterLoss = runtime.getStatus(true);
  underlayRoot.unmount();
  underlayHost.remove();
  runtime.dispose();
  const statusAfterDispose = runtime.getStatus(false);

  return {
    adapterProbe,
    fixture: {
      mediaWidth: w4k, mediaHeight: h4k, vectorShapes: shapeCount2d,
      maskTiles: tiledEditorTiles.length, pcdPointsPerFrame: pcdPoints, cuboidFitPoints: numPts5M,
      compressedPcdPoints: numPts2M, octreePoints: octreeManifest.total_points,
      octreeNodes: octreeManifest.nodes.length, octreeBytes: octreeManifest.chunk_file.size_bytes,
      octreePointBudget: pointBudget,
    },
    claheTiles: {
      cpuBaselineP50Ms: summarize(cpuClaheSamples).p50Ms,
      webgpuSubmitMedianP50Ms: medianOf(gpuClaheSubmitP50s),
      webgpuFenceMedianP50Ms: medianOf(gpuClaheFenceP50s),
      maeVsCpuOracle: clahe4kMae,
    },
    videoExternalTextureClahe,
    videoExternalTextureClahe1080,
    vectorMaskPanZoom: {
      konvaRafIntervals: summarize(konvaRaf),
      webgpuRafIntervals: summarize(webgpuRaf),
      webgpuRenderCallToFence: summarize(webgpuFence),
      coldPick: summarize(coldPickSamples),
      warmPick: summarize(warmPickSamples),
      expectedPickTargets: pickProbes.map(([, , id]) => id),
      noteOnPicking: "Cold samples clear the picker cache; warm samples retain it and vary query coordinates.",
      note: "Konva draws base image, shape and mask approximations without CLAHE; WebGPU draws tiled image, CLAHE and vector/mask overlay.",
    },
    pointCloud3d: {
      threeActualBackend: threeBackend,
      octreeRootDataReadyMs: octCold.rootFirstFrameMs,
      octreeRootCommittedMs: rootReadyAt - octreeLoadStartedAt,
      octreeRootFirstRenderSubmitMs: rootFrame.submittedAt - octreeLoadStartedAt,
      octreeRootFirstRenderGpuCompletedMs: rootFrame.completedAt - octreeLoadStartedAt,
      octreeRanges,
      octreeRootPoints: octCold.renderedPoints,
      octreeRefinedPoints: octRefined.renderedPoints,
      octreeActiveNodes: octRefined.activeNodeCount,
      octreeCulledNodes: octRefined.culledNodeCount,
      octreeTriViewLeaves: octRefined.triViewLeafCount,
      octreeRootUnpackBackend: octCold.unpackBackend,
      octreeRefinedUnpackBackend: octRefined.unpackBackend,
      normalRefinementReadbackCount: octreeReadbackCounters.normalRefinementReadbackCount,
      octreeDirectGpuUnpackCount: octreeReadbackCounters.directGpuUnpackCount,
      singleFilePcdColdLoad: summarize(pcdCold),
      singleFilePcdWarmLoad: summarize(pcdWarm),
      cuboidFitCpuMedianP95Ms: medianOf(cpuFitP95s),
      cuboidFitGpuKernelMedianP95Ms: gpuFitKernelP95s.length ? medianOf(gpuFitKernelP95s) : null,
      cuboidFitGpuWallMedianP95Ms: medianOf(gpuFitWallP95s),
      cuboidFitMaxAbsDiffM: Number(fitParityMaxDiffM.toFixed(7)),
    },
    leafCodecs: {
      lzfPointsDecoded: lzfParsedCount,
      lzfDecodeP50Ms: summarize(lzfSamples).p50Ms,
      zstdTileDecodeP50Ms: summarize(zstdSamples).p50Ms,
      zstdExactParity: zstdExact,
      lzwExactParity: lzwExact,
      tiffEdgeExactParity: tiffEdgeExact,
      tiffEdgeDimensions: [tiffTile.width, tiffTile.height],
    },
    lifecycleAndFallback: {
      backendBeforeLoss,
      visibleBackendAfterLoss,
      backendAfterSimulatedLoss: statusAfterLoss.backend,
      vramAfterLossBytes: statusAfterLoss.allocatedVramBytes,
      vramAfterDisposeBytes: statusAfterDispose.allocatedVramBytes,
    },
  };
};
`;

async function runComponentBenchmark() {
  const {
    manifest: octreeManifest,
    bytes: fullOctreeChunk,
    pointBudget,
    focus,
  } = createOctreeFixture(smoke);
  const pcdPoints = smoke ? 3_000 : 300_000;
  const pcdFramesBinary = [0, 1, 2, 3].map((idx) => buildBinaryPcd(pcdPoints, idx * 997));
  const tiff = buildEdgeTiff(Buffer.from(zstd64RgbFixtureB64, "base64"));
  const benchEntry = join(repoWebDir, "src/__unified_gpu_bench.ts");
  const { output } = await build({
    root: repoWebDir,
    configFile: false,
    envFile: false,
    envPrefix: [],
    publicDir: false,
    mode: "e2e",
    logLevel: "warn",
    resolve: { alias: { "@": join(repoWebDir, "src") } },
    worker: { format: "es" },
    plugins: [
      {
        name: "unified-gpu-bench-entry",
        resolveId: (id) => (id === benchEntry ? id : null),
        load: (id) => (id === benchEntry ? BENCH_ENTRY : null),
      },
      typegpu({ include: [/src\/pages\/Workbench\/engine-gpu\//] }),
      react(),
    ],
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: benchEntry },
    },
  });
  const entry = output.find((file) => file.type === "chunk" && file.isEntry);
  if (!entry) throw new Error("Benchmark build did not emit an entry");
  if (buildOnly) {
    const workerAssets = output
      .map((file) => file.fileName)
      .filter((name) => name.includes(".worker-"));
    if (!workerAssets.some((name) => name.includes("clientTileFallback.worker-"))) {
      throw new Error("Benchmark bundle missing the real client TIFF worker");
    }
    await writeReport({
      mode: "synthetic-bundle-smoke",
      entry: entry.fileName,
      workerAssets,
      passed: null,
    });
    return;
  }
  const styles = output
    .filter((file) => file.fileName.endsWith(".css"))
    .map((file) => `<link rel="stylesheet" href="/${file.fileName}">`)
    .join("");
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Unified WebGPU Cross-Modal Qualification</title>
  <link rel="icon" href="data:,">
  ${styles}
</head>
<body style="margin:0;background:#0b0d12;color:#e2e8f0;">
  <div id="stage-host" style="position:fixed;inset:0;width:1280px;height:800px;"></div>
  <script type="module" src="/${entry.fileName}"></script>
</body>
</html>`;

  const mimeTypes = new Map([
    [".js", "text/javascript; charset=utf-8"],
    [".css", "text/css; charset=utf-8"],
  ]);
  const files = new Map(
    output.map((file) => [
      `/${file.fileName}`,
      {
        bytes: file.type === "chunk" ? file.code : file.source,
        type: mimeTypes.get(extname(file.fileName)) ?? "application/octet-stream",
      },
    ]),
  );
  files.set("/__unified_gpu_bench", { bytes: html, type: "text/html; charset=utf-8" });
  files.set("/__octree_manifest.json", {
    bytes: JSON.stringify(octreeManifest),
    type: "application/json",
  });
  pcdFramesBinary.forEach((bytes, i) => {
    files.set(`/__pcd/frame-${i}.pcd`, { bytes, type: "application/octet-stream" });
  });

  const pcdHttpRequests = [];
  const server = createServer((req, res) => {
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    const path = req.url?.split("?", 1)[0];
    if (path === "/__octree_chunk.bin" || path === "/__edge.tiff") {
      const binary = path === "/__edge.tiff" ? tiff : fullOctreeChunk;
      const size = binary.byteLength;
      const headers = {
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      };
      if (req.headers.range !== undefined) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
        const start = Number(match?.[1]);
        const end = Math.min(Number(match?.[2]), size - 1);
        if (!match || !Number.isSafeInteger(start) || end < start) {
          res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
          return;
        }
        const bytes = binary.subarray(start, end + 1);
        res
          .writeHead(206, {
            ...headers,
            "Content-Length": bytes.byteLength,
            "Content-Range": `bytes ${start}-${end}/${size}`,
          })
          .end(bytes);
        return;
      }
      res.writeHead(200, { ...headers, "Content-Length": size }).end(binary);
      return;
    }
    const file = files.get(path);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    if (path.startsWith("/__pcd/")) pcdHttpRequests.push(path);
    res.writeHead(200, { "Content-Type": file.type, "Cache-Control": "no-store" }).end(file.bytes);
  });

  let browser = null;
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const unlisted = await fetch(`${origin}/src/__unified_gpu_bench.ts`);
    if (unlisted.status !== 404) throw new Error("Benchmark HTTP server served an unlisted route");
    browser = await launchBenchmarkBrowser({ chromium, browserEnvironment });
    const browserGpu = await readBrowserGpuEvidence(browser);
    const consoleErrors = [];
    const pageErrors = [];
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${origin}/__unified_gpu_bench`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => typeof window.__runUnifiedGpuBench === "function");

    const result = await page.evaluate((payload) => window.__runUnifiedGpuBench(payload), {
      rounds,
      smoke,
      zstd64RgbFixtureB64,
      octreeManifest,
      pointBudget,
      focus,
      pcdPoints,
      manifestUrl: `${origin}/__octree_manifest.json`,
    });

    const correctnessGates = {
      webGpuActive:
        result.adapterProbe.isSecureContext && result.pointCloud3d.threeActualBackend === "webgpu",
      defaultFlagMatchesExpectation:
        !expectDefaultEnabled || result.adapterProbe.defaultFlagOnFreshProfile,
      claheExactEnough: result.claheTiles.maeVsCpuOracle <= 1.0,
      videoExternalTexture: [
        result.videoExternalTextureClahe,
        result.videoExternalTextureClahe1080,
      ].every(
        (probe) =>
          probe.timedDecodedVideoFrames === rounds * (smoke ? 6 : 50) &&
          probe.totalFramesImportedIncludingWarmup === probe.totalFramesClosedIncludingWarmup,
      ),
      octreeRangeAndGpuUnpack:
        result.pointCloud3d.octreeRootUnpackBackend === "webgpu" &&
        result.pointCloud3d.octreeRefinedUnpackBackend === "webgpu",
      pcdColdWarmHttp: pcdHttpRequests.length === 4 && new Set(pcdHttpRequests).size === 4,
      cuboidFitExactEnough: result.pointCloud3d.cuboidFitMaxAbsDiffM < 1e-4,
      leafCodecs:
        result.leafCodecs.lzfPointsDecoded === (smoke ? 2_000 : 2_000_000) &&
        result.leafCodecs.zstdExactParity &&
        result.leafCodecs.lzwExactParity &&
        result.leafCodecs.tiffEdgeExactParity,
      deviceLossAndVramCleanup:
        result.lifecycleAndFallback.backendBeforeLoss === "webgpu" &&
        result.lifecycleAndFallback.visibleBackendAfterLoss === "webgl2-media-fallback" &&
        result.lifecycleAndFallback.backendAfterSimulatedLoss === "webgl2-media-fallback" &&
        result.lifecycleAndFallback.vramAfterLossBytes === 0 &&
        result.lifecycleAndFallback.vramAfterDisposeBytes === 0,
      zeroRuntimeErrors: consoleErrors.length === 0 && pageErrors.length === 0,
    };
    const qualificationGates = smoke
      ? null
      : {
          enoughQualificationRounds: rounds >= 5,
          hardwareWebGpuActive:
            result.adapterProbe.isSecureContext &&
            result.adapterProbe.isFallbackAdapter !== true &&
            Boolean(result.adapterProbe.vendor) &&
            browserGpu.hardwareWebGpu,
          fullFixtureSizes:
            result.fixture.octreePoints === 20_000_000 &&
            result.fixture.octreeBytes === 120_000_000 &&
            result.fixture.vectorShapes === 25_000 &&
            result.fixture.maskTiles === 10 &&
            result.fixture.mediaWidth === 3840 &&
            result.fixture.mediaHeight === 2160 &&
            result.fixture.cuboidFitPoints === 5_000_000 &&
            result.fixture.pcdPointsPerFrame === 300_000,
          clahe4kFrameBudget:
            result.claheTiles.webgpuSubmitMedianP50Ms <= 1.0 &&
            result.claheTiles.webgpuFenceMedianP50Ms <= 10.0,
          video1080pFrameBudget:
            result.videoExternalTextureClahe1080.webgpuDecodedFrameRenderCallToFence.p95Ms <= 8.0,
          video4kFrameBudget:
            result.videoExternalTextureClahe.webgpuDecodedFrameRenderCallToFence.p95Ms <= 16.0,
          vectorMask25kFrameBudget:
            result.vectorMaskPanZoom.webgpuRafIntervals.p95Ms <= 16.7 &&
            result.vectorMaskPanZoom.webgpuRenderCallToFence.p95Ms <= 16.7,
          gpuPickBudget:
            result.vectorMaskPanZoom.coldPick.p95Ms <= 2.0 &&
            result.vectorMaskPanZoom.warmPick.p95Ms <= 2.0,
          pointCloud3dBudget:
            result.pointCloud3d.octreeRootDataReadyMs <= 500 &&
            result.pointCloud3d.singleFilePcdWarmLoad.p50Ms <
              result.pointCloud3d.singleFilePcdColdLoad.p50Ms &&
            result.pointCloud3d.cuboidFitGpuWallMedianP95Ms <= 3.0,
        };
    const gates = { ...correctnessGates, ...qualificationGates };
    const report = {
      timestamp: new Date().toISOString(),
      mode: smoke ? "synthetic-component-smoke" : "synthetic-component-qualification",
      host: {
        uptime: hostUptime,
        cores: hostCores,
        platform: process.platform,
        arch: process.arch,
      },
      browserVersion: browser.version(),
      browserGpu,
      rounds,
      ...result,
      pcdHttpRequests,
      consoleErrors,
      pageErrors,
      correctnessGates,
      qualificationGates,
      passed: smoke ? null : Object.values(gates).every(Boolean),
    };

    await writeReport(report);
    if (!Object.values(gates).every(Boolean)) {
      const failed = Object.entries(gates)
        .filter(([, ok]) => !ok)
        .map(([k]) => k)
        .join(", ");
      throw new Error(`Unified WebGPU qualification gates failed: ${failed}`);
    }
  } finally {
    await browser?.close().catch(() => {});
    if (server.listening) {
      await new Promise((done, reject) =>
        server.close((error) => (error ? reject(error) : done())),
      );
    }
  }
}

if (workbench) {
  const report = await runWorkbenchBenchmark({ chromium, browserEnvironment, rounds });
  await writeReport(report);
  if (!report.measurementValid) process.exitCode = 1;
} else {
  await runComponentBenchmark();
}
