import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import react from "@vitejs/plugin-react";
import typegpu from "unplugin-typegpu/vite";
import { build } from "vite";
import {
  launchBenchmarkBrowser,
  readBrowserGpuEvidence,
} from "./benchmark-unified-webgpu-workbench.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoWebDir = resolve(here, "..");
const goldenDir = join(here, "visual-oracle-golden");
const manifestPath = join(goldenDir, "manifest.json");
const failureOutDir = join(repoWebDir, ".visual-oracle-out");

const { chromium } = await import(join(repoWebDir, "node_modules/@playwright/test/index.mjs"));
const { browserEnvironment } = await import(
  join(repoWebDir, "e2e/helpers/browser-environment.mjs")
);

const VALID_FAULTS = new Set(["hole", "dash", "mask-bit", "clip-3d"]);
const writeGolden = process.argv.includes("--write-golden");
const faultIdx = process.argv.indexOf("--fault-inject");
const faultInject = faultIdx >= 0 ? process.argv[faultIdx + 1] : null;
if (faultIdx >= 0 && (!faultInject || !VALID_FAULTS.has(faultInject))) {
  throw new Error(`--fault-inject requires one of: ${Array.from(VALID_FAULTS).join(", ")}`);
}
if (writeGolden && faultInject) {
  throw new Error("--write-golden cannot be combined with --fault-inject");
}
const outIdx = process.argv.indexOf("--output");
const outputPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;
if (outIdx >= 0 && (!outputPath || outputPath.startsWith("--"))) {
  throw new Error("--output requires a path");
}

const TOLERANCES = {
  clahe4kVsCpu: {
    maxRgbMae255: 1.0,
    minSsim: 0.995,
  },
  clahe4kVsWebgl2Proxy: {
    maxRgbMae255: 12.0,
    minSsim: 0.92,
  },
  bitmaskVsCpu: {
    maxRgbMae255: 1.5,
    maxAlphaMae255: 1.5,
    minSsim: 0.995,
  },
  vectorVsKonva: {
    evenOdd: {
      maxRgbMae255: 4.0,
      maxAlphaMae255: 4.0,
      maxEdgeMae255: 20.0,
      minSsim: 0.98,
    },
    thinDashed: {
      maxRgbMae255: 4.0,
      maxAlphaMae255: 4.0,
      maxEdgeMae255: 36.0,
      minSsim: 0.95,
    },
    bitmask: {
      maxRgbMae255: 2.0,
      maxAlphaMae255: 2.0,
      minSsim: 0.995,
    },
    clahe4kMix: {
      maxRgbMae255: 2.0,
      minSsim: 0.995,
    },
  },
  multicam3dVsCpu: {
    maxCoordErrorPx: 0.5,
    maxRgbMae255: 6.0,
    minSsim: 0.92,
  },
  goldenMatch: {
    maxRgbMae255: 0,
    maxAlphaMae255: 0,
    minSsim: 1,
    requireExactSha256: true,
  },
  warmRunBudgetMs: 15_000,
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function encodeRgbaPng(rgba, width, height) {
  const rowBytes = width * 4;
  const filtered = Buffer.allocUnsafe((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const srcOff = y * rowBytes;
    const dstOff = y * (rowBytes + 1);
    filtered[dstOff] = 1;
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= 4 ? rgba[srcOff + x - 4] : 0;
      filtered[dstOff + 1 + x] = (rgba[srcOff + x] - left) & 0xff;
    }
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = deflateSync(filtered, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPng(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatParts = [];
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error("Truncated PNG chunk");
    const data = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6) {
        throw new Error(`Unsupported PNG format: depth=${data[8]} colorType=${data[9]}`);
      }
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (width <= 0 || height <= 0 || idatParts.length === 0) {
    throw new Error("Incomplete PNG image");
  }
  const raw = inflateSync(Buffer.concat(idatParts));
  const rowBytes = width * 4;
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (rowBytes + 1)];
    const srcOff = y * (rowBytes + 1) + 1;
    const dstOff = y * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const val = raw[srcOff + x];
      const a = x >= 4 ? out[dstOff + x - 4] : 0;
      const b = y > 0 ? out[dstOff - rowBytes + x] : 0;
      const c = x >= 4 && y > 0 ? out[dstOff - rowBytes + x - 4] : 0;
      if (filter === 0) out[dstOff + x] = val;
      else if (filter === 1) out[dstOff + x] = (val + a) & 0xff;
      else if (filter === 2) out[dstOff + x] = (val + b) & 0xff;
      else if (filter === 3) out[dstOff + x] = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out[dstOff + x] = (val + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter ${filter}`);
    }
  }
  return { width, height, data: out };
}

function downsampleRgba(rgba, width, height, factor) {
  if (factor <= 1) return { width, height, data: rgba };
  const outW = Math.max(1, Math.floor(width / factor));
  const outH = Math.max(1, Math.floor(height / factor));
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y += 1) {
    for (let x = 0; x < outW; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let dy = 0; dy < factor; dy += 1) {
        const sy = y * factor + dy;
        for (let dx = 0; dx < factor; dx += 1) {
          const idx = (sy * width + (x * factor + dx)) * 4;
          r += rgba[idx];
          g += rgba[idx + 1];
          b += rgba[idx + 2];
          a += rgba[idx + 3];
        }
      }
      const area = factor * factor;
      const dst = (y * outW + x) * 4;
      out[dst] = Math.round(r / area);
      out[dst + 1] = Math.round(g / area);
      out[dst + 2] = Math.round(b / area);
      out[dst + 3] = Math.round(a / area);
    }
  }
  return { width: outW, height: outH, data: out };
}

function buildHeatmapRgba(actual, reference, width, height) {
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    const dr = Math.abs(actual[i] - reference[i]);
    const dg = Math.abs(actual[i + 1] - reference[i + 1]);
    const db = Math.abs(actual[i + 2] - reference[i + 2]);
    const da = Math.abs(actual[i + 3] - reference[i + 3]);
    const delta = Math.max(dr, dg, db, da);
    if (delta === 0) {
      const luma = Math.round(
        (0.299 * reference[i] + 0.587 * reference[i + 1] + 0.114 * reference[i + 2]) * 0.25,
      );
      out[i] = luma;
      out[i + 1] = luma;
      out[i + 2] = luma;
      out[i + 3] = 255;
      continue;
    }
    const t = Math.min(1, delta / 32);
    out[i] = Math.round(255 * Math.min(1, t * 1.6));
    out[i + 1] = Math.round(255 * Math.max(0, 1 - Math.abs(t - 0.5) * 2));
    out[i + 2] = Math.round(255 * Math.max(0, 1 - t * 1.4));
    out[i + 3] = 255;
  }
  return out;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function computeRgbaMetrics(actual, reference, width, height) {
  if (actual.length !== reference.length || actual.length !== width * height * 4) {
    throw new Error(
      `RGBA buffer size mismatch: actual=${actual.length} ref=${reference.length} expected=${width * height * 4}`,
    );
  }
  const totalPixels = width * height;
  let rgbDiffSum = 0;
  let alphaDiffSum = 0;
  let maxChannelDelta = 0;
  let nonZeroDiffPixels = 0;
  let edgeDiffSum = 0;
  let edgePixelCount = 0;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const i = rowOff + x * 4;
      const dr = Math.abs(actual[i] - reference[i]);
      const dg = Math.abs(actual[i + 1] - reference[i + 1]);
      const db = Math.abs(actual[i + 2] - reference[i + 2]);
      const da = Math.abs(actual[i + 3] - reference[i + 3]);
      rgbDiffSum += (dr + dg + db) / 3;
      alphaDiffSum += da;
      const maxD = Math.max(dr, dg, db, da);
      if (maxD > maxChannelDelta) maxChannelDelta = maxD;
      if (maxD > 0) nonZeroDiffPixels += 1;

      if (x + 1 < width && y + 1 < height) {
        const right = i + 4;
        const down = i + width * 4;
        const refGrad =
          Math.abs(reference[i] - reference[right]) +
          Math.abs(reference[i + 3] - reference[right + 3]) +
          Math.abs(reference[i] - reference[down]) +
          Math.abs(reference[i + 3] - reference[down + 3]);
        const actGrad =
          Math.abs(actual[i] - actual[right]) +
          Math.abs(actual[i + 3] - actual[right + 3]) +
          Math.abs(actual[i] - actual[down]) +
          Math.abs(actual[i + 3] - actual[down + 3]);
        if (refGrad > 24 || actGrad > 24) {
          edgeDiffSum += (dr + dg + db + da) / 4;
          edgePixelCount += 1;
        }
      }
    }
  }

  const block = 8;
  const blocksX = Math.max(1, Math.floor(width / block));
  const blocksY = Math.max(1, Math.floor(height / block));
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  let ssimSum = 0;

  for (let by = 0; by < blocksY; by += 1) {
    const y0 = by * block;
    for (let bx = 0; bx < blocksX; bx += 1) {
      const x0 = bx * block;
      let sumA = 0;
      let sumB = 0;
      let sumA2 = 0;
      let sumB2 = 0;
      let sumAB = 0;
      for (let dy = 0; dy < block; dy += 1) {
        let idx = ((y0 + dy) * width + x0) * 4;
        for (let dx = 0; dx < block; dx += 1, idx += 4) {
          const aAlpha = actual[idx + 3] / 255;
          const bAlpha = reference[idx + 3] / 255;
          const lumA =
            (0.299 * actual[idx] + 0.587 * actual[idx + 1] + 0.114 * actual[idx + 2]) * aAlpha;
          const lumB =
            (0.299 * reference[idx] + 0.587 * reference[idx + 1] + 0.114 * reference[idx + 2]) *
            bAlpha;
          sumA += lumA;
          sumB += lumB;
          sumA2 += lumA * lumA;
          sumB2 += lumB * lumB;
          sumAB += lumA * lumB;
        }
      }
      const n = block * block;
      const muA = sumA / n;
      const muB = sumB / n;
      const varA = Math.max(0, sumA2 / n - muA * muA);
      const varB = Math.max(0, sumB2 / n - muB * muB);
      const covAB = sumAB / n - muA * muB;
      const num = (2 * muA * muB + c1) * (2 * covAB + c2);
      const den = (muA * muA + muB * muB + c1) * (varA + varB + c2);
      ssimSum += den > 0 ? num / den : 1;
    }
  }

  const rgbMae255 = rgbDiffSum / totalPixels;
  const alphaMae255 = alphaDiffSum / totalPixels;
  const edgeMae255 = edgePixelCount > 0 ? edgeDiffSum / edgePixelCount : 0;
  return {
    ssim: Number((ssimSum / (blocksX * blocksY)).toFixed(6)),
    rgbMae255: Number(rgbMae255.toFixed(6)),
    rgbMae: Number((rgbMae255 / 255).toFixed(6)),
    alphaMae255: Number(alphaMae255.toFixed(6)),
    alphaMae: Number((alphaMae255 / 255).toFixed(6)),
    edgeMae255: Number(edgeMae255.toFixed(6)),
    maxChannelDelta,
    nonZeroDiffRatio: Number((nonZeroDiffPixels / totalPixels).toFixed(6)),
  };
}

const ORACLE_ENTRY = `
import Konva from "konva";
import { getWorkbenchGpuRuntime } from "@/pages/Workbench/engine-gpu/runtime";
import { writeUnifiedWebGpuExperiment } from "@/pages/Workbench/engine-gpu/unifiedGpuExperiment";
import { WebGpuClaheSurfaceRenderer } from "@/pages/Workbench/engine-gpu/clahePipeline";
import { WebGl2ClaheFallbackRenderer } from "@/pages/Workbench/engine-gpu/webgl2ClaheFallback";
import { IncrementalVectorScenePacker } from "@/pages/Workbench/engine-gpu/vectorPacker";
import { IncrementalBitMaskPacker } from "@/pages/Workbench/engine-gpu/maskBitTileShader";
import { VectorMaskGpuPass } from "@/pages/Workbench/engine-gpu/VectorMaskGpuPass";
import {
  Camera3DProjectionGpuPass,
  CAMERA_POINT_COLOR_MODE,
  clipAndProjectWorldSegmentCpu,
  projectWorldPointCpu,
} from "@/pages/Workbench/engine-gpu/Camera3DProjectionGpuPass";
import { SharedPointPositionBuffer } from "@/pages/Workbench/engine-gpu/sharedPointPositionBuffer";
import { psrToCorners } from "@/pages/Workbench/stages/three-d/geometry/box3d";
import { BOX_EDGES } from "@/pages/Workbench/stages/three-d/geometry/projection";
import { fillAlpha, strokeWidthFor } from "@/pages/Workbench/stage/annotationVisual";
import { resolveObjectColorForCanvas } from "@/pages/Workbench/state/objectColorModeStore";
import { applyToneAndClaheToRgba } from "@/pages/Workbench/stage/shared/mediaImageEnhancer";
import { PointCloudScene } from "@/pages/Workbench/stages/three-d/PointCloudScene";
import {
  buildBitmaskOverlapStripesFixture,
  buildClahe4kVectorMixFixture,
  buildEvenOddHoleFixture,
  buildMainAndTriView3dFixture,
  buildMulticamProjection3dFixture,
  buildThinDashedRotatedFixture,
  compute3dMulticamProjectionReference,
  compute3dTriViewSliceReference,
  evaluateEvenOddHoleCpuReference,
  fillClahe4kTileRgba,
  getVisualOracleMetadata,
  renderBitmaskOverlapCpuReference,
} from "@/pages/Workbench/engine-gpu/__fixtures__/visualOracleFixtures";

function unpremultiplyStraightRgba(rgba) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 0) continue;
    if (a === 255) {
      out[i] = rgba[i];
      out[i + 1] = rgba[i + 1];
      out[i + 2] = rgba[i + 2];
      out[i + 3] = 255;
    } else {
      out[i] = Math.min(255, Math.round((rgba[i] * 255) / a));
      out[i + 1] = Math.min(255, Math.round((rgba[i + 1] * 255) / a));
      out[i + 2] = Math.min(255, Math.round((rgba[i + 2] * 255) / a));
      out[i + 3] = a;
    }
  }
  return out;
}

function hexToRgbaString(hex, alpha) {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return "rgba(" + r + "," + g + "," + b + "," + alpha + ")";
}

async function uploadFrame(name, rgba) {
  const res = await fetch("/__frame/" + encodeURIComponent(name), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: rgba,
  });
  if (!res.ok) throw new Error("Failed to upload frame " + name + ": " + res.status);
}

function addKonvaVectorPrimitives(layer, items, imgW, imgH, visual, objectColorState, isAi) {
  const strokeW = strokeWidthFor(false, visual);
  const fillA = fillAlpha(false, visual);
  for (const item of items) {
    const color = resolveObjectColorForCanvas(item.id, item.cls, objectColorState);
    const occluded = !isAi && Boolean(item.occluded);
    const opacity = occluded ? 0.5 : 1;
    const dash = isAi || occluded ? [4, 3] : undefined;
    const fill = hexToRgbaString(color, fillA);

    if (item.geometry?.type === "rotated_bbox") {
      const g = item.geometry;
      layer.add(
        new Konva.Rect({
          x: g.cx * imgW,
          y: g.cy * imgH,
          width: g.w * imgW,
          height: g.h * imgH,
          offsetX: (g.w * imgW) / 2,
          offsetY: (g.h * imgH) / 2,
          rotation: g.angle,
          fill,
          stroke: color,
          strokeWidth: strokeW,
          dash,
          opacity,
          listening: false,
        }),
      );
      continue;
    }

    if (item.polyline && item.polyline.length >= 2) {
      const pts = [];
      for (const [px, py] of item.polyline) {
        pts.push(px * imgW, py * imgH);
      }
      layer.add(
        new Konva.Line({
          points: pts,
          stroke: color,
          strokeWidth: strokeW,
          dash,
          opacity,
          lineCap: "round",
          lineJoin: "round",
          listening: false,
        }),
      );
      continue;
    }

    const ringGroups = item.multiPolygon?.length
      ? item.multiPolygon
      : item.polygon && item.polygon.length >= 3
        ? [{ points: item.polygon, holes: item.holes }]
        : null;

    if (ringGroups) {
      layer.add(
        new Konva.Shape({
          opacity,
          listening: false,
          sceneFunc: (ctx) => {
            ctx.beginPath();
            for (const group of ringGroups) {
              const allRings = [group.points, ...(group.holes ?? [])];
              for (const ring of allRings) {
                if (ring.length < 2) continue;
                ctx.moveTo(ring[0][0] * imgW, ring[0][1] * imgH);
                for (let k = 1; k < ring.length; k += 1) {
                  ctx.lineTo(ring[k][0] * imgW, ring[k][1] * imgH);
                }
                ctx.closePath();
              }
            }
            ctx.fillStyle = fill;
            ctx.fill("evenodd");
            ctx.strokeStyle = color;
            ctx.lineWidth = strokeW;
            if (dash) ctx.setLineDash(dash);
            ctx.stroke();
          },
        }),
      );
      continue;
    }

    layer.add(
      new Konva.Rect({
        x: item.x * imgW,
        y: item.y * imgH,
        width: item.w * imgW,
        height: item.h * imgH,
        fill,
        stroke: color,
        strokeWidth: strokeW,
        dash,
        opacity,
        listening: false,
      }),
    );
  }
}

function renderKonvaStageToRgba(width, height, populate) {
  const prevAutoDraw = Konva.autoDrawEnabled;
  Konva.autoDrawEnabled = false;
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:" + width + "px;height:" + height + "px;";
  document.body.appendChild(host);
  const stage = new Konva.Stage({ container: host, width, height });
  const layer = new Konva.Layer({ listening: false });
  stage.add(layer);
  try {
    populate(layer);
    layer.draw();
    const canvas = stage.toCanvas({ pixelRatio: 1, width, height });
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    return ctx.getImageData(0, 0, width, height).data;
  } finally {
    Konva.autoDrawEnabled = prevAutoDraw;
    stage.destroy();
    host.remove();
  }
}

function computeRgbaMetricsInBrowser(actual, reference, width, height) {
  const totalPixels = width * height;
  let rgbDiffSum = 0;
  let alphaDiffSum = 0;
  let maxChannelDelta = 0;
  let nonZeroDiffPixels = 0;
  let edgeDiffSum = 0;
  let edgePixelCount = 0;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const i = rowOff + x * 4;
      const dr = Math.abs(actual[i] - reference[i]);
      const dg = Math.abs(actual[i + 1] - reference[i + 1]);
      const db = Math.abs(actual[i + 2] - reference[i + 2]);
      const da = Math.abs(actual[i + 3] - reference[i + 3]);
      rgbDiffSum += (dr + dg + db) / 3;
      alphaDiffSum += da;
      const maxD = Math.max(dr, dg, db, da);
      if (maxD > maxChannelDelta) maxChannelDelta = maxD;
      if (maxD > 0) nonZeroDiffPixels += 1;
      if (x + 1 < width && y + 1 < height) {
        const right = i + 4;
        const down = i + width * 4;
        const refGrad =
          Math.abs(reference[i] - reference[right]) +
          Math.abs(reference[i + 3] - reference[right + 3]) +
          Math.abs(reference[i] - reference[down]) +
          Math.abs(reference[i + 3] - reference[down + 3]);
        const actGrad =
          Math.abs(actual[i] - actual[right]) +
          Math.abs(actual[i + 3] - actual[right + 3]) +
          Math.abs(actual[i] - actual[down]) +
          Math.abs(actual[i + 3] - actual[down + 3]);
        if (refGrad > 24 || actGrad > 24) {
          edgeDiffSum += (dr + dg + db + da) / 4;
          edgePixelCount += 1;
        }
      }
    }
  }
  const block = 8;
  const blocksX = Math.max(1, Math.floor(width / block));
  const blocksY = Math.max(1, Math.floor(height / block));
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  let ssimSum = 0;
  for (let by = 0; by < blocksY; by += 1) {
    const y0 = by * block;
    for (let bx = 0; bx < blocksX; bx += 1) {
      const x0 = bx * block;
      let sumA = 0;
      let sumB = 0;
      let sumA2 = 0;
      let sumB2 = 0;
      let sumAB = 0;
      for (let dy = 0; dy < block; dy += 1) {
        let idx = ((y0 + dy) * width + x0) * 4;
        for (let dx = 0; dx < block; dx += 1, idx += 4) {
          const aAlpha = actual[idx + 3] / 255;
          const bAlpha = reference[idx + 3] / 255;
          const lumA = (0.299 * actual[idx] + 0.587 * actual[idx + 1] + 0.114 * actual[idx + 2]) * aAlpha;
          const lumB = (0.299 * reference[idx] + 0.587 * reference[idx + 1] + 0.114 * reference[idx + 2]) * bAlpha;
          sumA += lumA;
          sumB += lumB;
          sumA2 += lumA * lumA;
          sumB2 += lumB * lumB;
          sumAB += lumA * lumB;
        }
      }
      const n = block * block;
      const muA = sumA / n;
      const muB = sumB / n;
      const varA = Math.max(0, sumA2 / n - muA * muA);
      const varB = Math.max(0, sumB2 / n - muB * muB);
      const covAB = sumAB / n - muA * muB;
      const num = (2 * muA * muB + c1) * (2 * covAB + c2);
      const den = (muA * muA + muB * muB + c1) * (varA + varB + c2);
      ssimSum += den > 0 ? num / den : 1;
    }
  }
  const rgbMae255 = rgbDiffSum / totalPixels;
  const alphaMae255 = alphaDiffSum / totalPixels;
  const edgeMae255 = edgePixelCount > 0 ? edgeDiffSum / edgePixelCount : 0;
  return {
    ssim: Number((ssimSum / (blocksX * blocksY)).toFixed(6)),
    rgbMae255: Number(rgbMae255.toFixed(6)),
    rgbMae: Number((rgbMae255 / 255).toFixed(6)),
    alphaMae255: Number(alphaMae255.toFixed(6)),
    alphaMae: Number((alphaMae255 / 255).toFixed(6)),
    edgeMae255: Number(edgeMae255.toFixed(6)),
    maxChannelDelta,
    nonZeroDiffRatio: Number((nonZeroDiffPixels / totalPixels).toFixed(6)),
  };
}

function depthBucketColorHex(depth) {
  const bucket = Math.min(15, Math.floor(Math.max(0, depth) / 2.5));
  const d = bucket * 2.5 + 1.25;
  const norm = Math.max(0, Math.min(1, (d - 1) / 35));
  const r = Math.round(255 * Math.max(0, Math.min(1, 1.5 - Math.abs(4 * norm - 3))));
  const g = Math.round(255 * Math.max(0, Math.min(1, 1.5 - Math.abs(4 * norm - 2))));
  const b = Math.round(255 * Math.max(0, Math.min(1, 1.5 - Math.abs(4 * norm - 1))));
  return (
    "#" +
    r.toString(16).padStart(2, "0") +
    g.toString(16).padStart(2, "0") +
    b.toString(16).padStart(2, "0")
  );
}

function renderMulticamCanvas2d(width, height, ref) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#0b1220";
  ctx.fillRect(0, 0, width, height);
  for (const pt of ref.visiblePoints) {
    ctx.fillStyle = depthBucketColorHex(pt.depth);
    ctx.fillRect(Math.round(pt.u) - 2, Math.round(pt.v) - 2, 4, 4);
  }
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  for (const box of ref.boxes) {
    ctx.strokeStyle = box.color;
    ctx.beginPath();
    for (const seg of box.segments) {
      ctx.moveTo(seg.u0, seg.v0);
      ctx.lineTo(seg.u1, seg.v1);
    }
    ctx.stroke();
  }
  return ctx.getImageData(0, 0, width, height).data;
}

function makeSolidUnderlayCanvas(width, height, color) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  return canvas;
}

function stackCompositeRgba(topRgba, topW, topH, bottomRgba, bottomW, bottomH) {
  const outW = Math.max(topW, bottomW);
  const outH = topH + bottomH;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 11;
    out[i + 1] = 15;
    out[i + 2] = 25;
    out[i + 3] = 255;
  }
  const topOffsetX = Math.floor((outW - topW) / 2);
  for (let y = 0; y < topH; y += 1) {
    const src = y * topW * 4;
    const dst = (y * outW + topOffsetX) * 4;
    out.set(topRgba.subarray(src, src + topW * 4), dst);
  }
  const botOffsetX = Math.floor((outW - bottomW) / 2);
  for (let y = 0; y < bottomH; y += 1) {
    const src = y * bottomW * 4;
    const dst = ((topH + y) * outW + botOffsetX) * 4;
    out.set(bottomRgba.subarray(src, src + bottomW * 4), dst);
  }
  return { width: outW, height: outH, data: out };
}

window.__runVisualOracle = async ({ faultInject }) => {
  window.localStorage.clear();
  writeUnifiedWebGpuExperiment(true);
  const runtime = getWorkbenchGpuRuntime();
  const session = await runtime.acquireSession();
  if (!session) throw new Error("WebGPU session unavailable");

  const stageHost = document.getElementById("stage-host");
  const compileStart = performance.now();

  const overlayCanvas = document.createElement("canvas");
  overlayCanvas.width = 512;
  overlayCanvas.height = 512;
  stageHost.appendChild(overlayCanvas);
  const overlayRenderer = new WebGpuClaheSurfaceRenderer(runtime, session, overlayCanvas);
  const overlayPass = new VectorMaskGpuPass(runtime, session);

  const clahe4kCanvas = document.createElement("canvas");
  clahe4kCanvas.width = 3840;
  clahe4kCanvas.height = 2160;
  stageHost.appendChild(clahe4kCanvas);
  const clahe4kRenderer = new WebGpuClaheSurfaceRenderer(runtime, session, clahe4kCanvas);
  const clahe4kPass = new VectorMaskGpuPass(runtime, session);

  const webglCanvas = document.createElement("canvas");
  webglCanvas.width = 3840;
  webglCanvas.height = 2160;
  const webglRenderer = new WebGl2ClaheFallbackRenderer(webglCanvas);

  const pcHost = document.createElement("div");
  pcHost.style.cssText = "position:fixed;left:0;top:0;width:512px;height:384px;";
  document.body.appendChild(pcHost);
  const pcScene = await PointCloudScene.create(pcHost, { rendererMode: "webgpu" });
  const threeBackend = pcScene.getRendererStatus().actualBackend;
  if (threeBackend !== "webgpu") {
    throw new Error("PointCloudScene did not initialize on WebGPU: " + threeBackend);
  }

  const warmupPacker = new IncrementalVectorScenePacker();
  const warmupVec = warmupPacker.packImageScene({
    imgW: 64,
    imgH: 64,
    visual: buildEvenOddHoleFixture().visual,
    fadedOpacity: 0.25,
    objectColorState: { mode: "class", seed: 0 },
    aiBoxes: [],
    visibleSortedUserBoxes: [],
    excludedIds: new Set(),
  });
  overlayPass.syncScene({ masks: null, vectors: warmupVec, imageWidth: 64, imageHeight: 64 });
  await overlayRenderer.renderAndReadbackRgba({
    overlayOnly: true,
    viewport: { canvasWidth: 64, canvasHeight: 64, dpr: 1, panX: 0, panY: 0, scale: 1 },
    vectorMaskOverlay: overlayPass,
  });
  await session.device.queue.onSubmittedWorkDone();

  const shaderCompileMs = Number((performance.now() - compileStart).toFixed(3));
  const warmStart = performance.now();
  const emptySet = new Set();

  const s1Clean = buildEvenOddHoleFixture();
  const s1Measured = buildEvenOddHoleFixture(faultInject ?? undefined);
  const s1Packer = new IncrementalVectorScenePacker();
  const s1Packed = s1Packer.packImageScene({
    imgW: s1Measured.imageWidth,
    imgH: s1Measured.imageHeight,
    visual: s1Measured.visual,
    fadedOpacity: 0.25,
    objectColorState: s1Measured.objectColorState,
    aiBoxes: [],
    visibleSortedUserBoxes: s1Measured.annotations,
    excludedIds: emptySet,
  });
  overlayPass.syncScene({
    masks: null,
    vectors: s1Packed,
    imageWidth: s1Measured.imageWidth,
    imageHeight: s1Measured.imageHeight,
  });
  const s1Raw = await overlayRenderer.renderAndReadbackRgba({
    overlayOnly: true,
    viewport: s1Measured.viewport,
    vectorMaskOverlay: overlayPass,
  });
  if (!s1Raw) throw new Error("Scenario 1 readback returned null");
  const s1Actual = unpremultiplyStraightRgba(s1Raw);
  const s1Konva = renderKonvaStageToRgba(s1Clean.imageWidth, s1Clean.imageHeight, (layer) => {
    addKonvaVectorPrimitives(
      layer,
      s1Clean.annotations,
      s1Clean.imageWidth,
      s1Clean.imageHeight,
      s1Clean.visual,
      s1Clean.objectColorState,
      false,
    );
  });
  const s1CpuRef = evaluateEvenOddHoleCpuReference(s1Clean);
  const s1HoleSampleAlphas = s1CpuRef.holeClearSamples.map(
    ([x, y]) => s1Actual[(y * s1Clean.imageWidth + x) * 4 + 3],
  );
  const s1RingSampleAlphas = s1CpuRef.ringFillSamples.map(
    ([x, y]) => s1Actual[(y * s1Clean.imageWidth + x) * 4 + 3],
  );
  const s1UnderlaySampleAlphas = s1CpuRef.underlaySamples.map(
    ([x, y]) => s1Actual[(y * s1Clean.imageWidth + x) * 4 + 3],
  );
  await uploadFrame("even-odd-hole-self-intersect:actual", s1Actual);
  await uploadFrame("even-odd-hole-self-intersect:konva", s1Konva);

  const s2Clean = buildThinDashedRotatedFixture();
  const s2Measured = buildThinDashedRotatedFixture(faultInject ?? undefined);
  const s2Packer = new IncrementalVectorScenePacker();
  const s2Packed = s2Packer.packImageScene({
    imgW: s2Measured.imageWidth,
    imgH: s2Measured.imageHeight,
    visual: s2Measured.visual,
    fadedOpacity: 0.25,
    objectColorState: s2Measured.objectColorState,
    aiBoxes: s2Measured.aiBoxes,
    visibleSortedUserBoxes: s2Measured.annotations,
    excludedIds: emptySet,
  });
  overlayPass.syncScene({
    masks: null,
    vectors: s2Packed,
    imageWidth: s2Measured.imageWidth,
    imageHeight: s2Measured.imageHeight,
  });
  const s2Raw = await overlayRenderer.renderAndReadbackRgba({
    overlayOnly: true,
    viewport: s2Measured.viewport,
    vectorMaskOverlay: overlayPass,
  });
  if (!s2Raw) throw new Error("Scenario 2 readback returned null");
  const s2Actual = unpremultiplyStraightRgba(s2Raw);
  const s2Konva = renderKonvaStageToRgba(s2Clean.imageWidth, s2Clean.imageHeight, (layer) => {
    addKonvaVectorPrimitives(
      layer,
      s2Clean.aiBoxes,
      s2Clean.imageWidth,
      s2Clean.imageHeight,
      s2Clean.visual,
      s2Clean.objectColorState,
      true,
    );
    addKonvaVectorPrimitives(
      layer,
      s2Clean.annotations,
      s2Clean.imageWidth,
      s2Clean.imageHeight,
      s2Clean.visual,
      s2Clean.objectColorState,
      false,
    );
  });
  const dashProbeY = Math.round(0.78 * s2Clean.imageHeight);
  let dashTransitions = 0;
  let dashGapPixels = 0;
  let prevDashOn = false;
  for (let x = 40; x < 470; x += 1) {
    const a = s2Actual[(dashProbeY * s2Clean.imageWidth + x) * 4 + 3];
    const isOn = a > 16;
    if (!isOn) dashGapPixels += 1;
    if (x > 40 && isOn !== prevDashOn) dashTransitions += 1;
    prevDashOn = isOn;
  }
  await uploadFrame("thin-dashed-rotated:actual", s2Actual);
  await uploadFrame("thin-dashed-rotated:konva", s2Konva);

  const s3Clean = buildBitmaskOverlapStripesFixture();
  const s3Measured = buildBitmaskOverlapStripesFixture(faultInject ?? undefined);
  const s3MaskPacker = new IncrementalBitMaskPacker();
  const s3PackedMasks = s3MaskPacker.packMaskScene({
    imgW: s3Measured.imageWidth,
    imgH: s3Measured.imageHeight,
    visual: s3Measured.visual,
    fadedOpacity: 0.25,
    objectColorState: s3Measured.objectColorState,
    tiledEditorTiles: s3Measured.tiledEditorTiles,
    tiledEditorColor: s3Measured.tiledEditorColor,
    tiledEditorOpacity: s3Measured.tiledEditorOpacity,
    compareTiles: s3Measured.compareTiles,
    excludedIds: emptySet,
    startingDrawRank: 0,
    startingPickId: 1,
  });
  overlayPass.syncScene({
    masks: s3PackedMasks,
    vectors: null,
    imageWidth: s3Measured.imageWidth,
    imageHeight: s3Measured.imageHeight,
  });
  const s3Raw = await overlayRenderer.renderAndReadbackRgba({
    overlayOnly: true,
    viewport: s3Measured.viewport,
    vectorMaskOverlay: overlayPass,
  });
  if (!s3Raw) throw new Error("Scenario 3 readback returned null");
  const s3Actual = unpremultiplyStraightRgba(s3Raw);
  const s3Cpu = renderBitmaskOverlapCpuReference(s3Clean);
  const s3MaskCanvas = document.createElement("canvas");
  s3MaskCanvas.width = s3Clean.imageWidth;
  s3MaskCanvas.height = s3Clean.imageHeight;
  s3MaskCanvas
    .getContext("2d")
    .putImageData(new ImageData(s3Cpu, s3Clean.imageWidth, s3Clean.imageHeight), 0, 0);
  const s3Konva = renderKonvaStageToRgba(s3Clean.imageWidth, s3Clean.imageHeight, (layer) => {
    layer.add(new Konva.Image({ image: s3MaskCanvas, listening: false }));
  });
  await uploadFrame("bitmask-overlap-stripes:actual", s3Actual);
  await uploadFrame("bitmask-overlap-stripes:cpu", s3Cpu);
  await uploadFrame("bitmask-overlap-stripes:konva", s3Konva);

  const s4Fixture = buildClahe4kVectorMixFixture();
  const tw = s4Fixture.imageWidth / s4Fixture.tileCols;
  const th = s4Fixture.imageHeight / s4Fixture.tileRows;
  const fullSrcCanvas = document.createElement("canvas");
  fullSrcCanvas.width = s4Fixture.imageWidth;
  fullSrcCanvas.height = s4Fixture.imageHeight;
  const fullSrcCtx = fullSrcCanvas.getContext("2d", { willReadFrequently: true });
  const tileEntries = [];
  for (let ry = 0; ry < s4Fixture.tileRows; ry += 1) {
    for (let cx = 0; cx < s4Fixture.tileCols; cx += 1) {
      const tc = document.createElement("canvas");
      tc.width = tw;
      tc.height = th;
      const tctx = tc.getContext("2d");
      const img = tctx.createImageData(tw, th);
      fillClahe4kTileRgba(img.data, cx * tw, ry * th, tw, th, s4Fixture.imageWidth, s4Fixture.imageHeight);
      tctx.putImageData(img, 0, 0);
      fullSrcCtx.drawImage(tc, cx * tw, ry * th);
      tileEntries.push({
        key: "oracle-4k-tile-" + cx + "-" + ry,
        image: tc,
        decodedWidth: tw,
        decodedHeight: th,
        crop: { x: 0, y: 0, width: tw, height: th },
        world: { x: cx * tw, y: ry * th, width: tw, height: th },
      });
    }
  }
  const s4MediaGpu = await clahe4kRenderer.renderAndReadbackRgba({
    sourceIdentity: "oracle-4k-media-only",
    viewport: s4Fixture.viewport,
    baseImage: null,
    imageWidth: s4Fixture.imageWidth,
    imageHeight: s4Fixture.imageHeight,
    tiles: tileEntries,
    smoothing: false,
    enhanceParams: s4Fixture.enhanceParams,
  });
  if (!s4MediaGpu) throw new Error("Scenario 4 CLAHE-only GPU readback returned null");

  const s4CpuImg = fullSrcCtx.getImageData(0, 0, s4Fixture.imageWidth, s4Fixture.imageHeight);
  applyToneAndClaheToRgba(s4CpuImg.data, s4Fixture.imageWidth, s4Fixture.imageHeight, s4Fixture.enhanceParams);
  const s4CpuClaheCanvas = document.createElement("canvas");
  s4CpuClaheCanvas.width = s4Fixture.imageWidth;
  s4CpuClaheCanvas.height = s4Fixture.imageHeight;
  s4CpuClaheCanvas.getContext("2d").putImageData(s4CpuImg, 0, 0);

  const s4Webgl2 = webglRenderer.renderAndReadbackRgba({
    viewport: s4Fixture.viewport,
    baseImage: fullSrcCanvas,
    imageWidth: s4Fixture.imageWidth,
    imageHeight: s4Fixture.imageHeight,
    tiles: [],
    smoothing: true,
    enhanceParams: s4Fixture.enhanceParams,
  });
  if (!s4Webgl2) throw new Error("Scenario 4 WebGL2 readback returned null");

  const s4Packer = new IncrementalVectorScenePacker();
  const s4Packed = s4Packer.packImageScene({
    imgW: s4Fixture.imageWidth,
    imgH: s4Fixture.imageHeight,
    visual: s4Fixture.visual,
    fadedOpacity: 0.25,
    objectColorState: s4Fixture.objectColorState,
    aiBoxes: [],
    visibleSortedUserBoxes: s4Fixture.annotations,
    excludedIds: emptySet,
  });
  clahe4kPass.syncScene({
    masks: null,
    vectors: s4Packed,
    imageWidth: s4Fixture.imageWidth,
    imageHeight: s4Fixture.imageHeight,
  });
  const s4MixGpu = await clahe4kRenderer.renderAndReadbackRgba({
    sourceIdentity: "oracle-4k-media-mix",
    viewport: s4Fixture.viewport,
    baseImage: null,
    imageWidth: s4Fixture.imageWidth,
    imageHeight: s4Fixture.imageHeight,
    tiles: tileEntries,
    smoothing: false,
    enhanceParams: s4Fixture.enhanceParams,
    vectorMaskOverlay: clahe4kPass,
  });
  if (!s4MixGpu) throw new Error("Scenario 4 CLAHE+vector GPU readback returned null");
  const s4KonvaMix = renderKonvaStageToRgba(s4Fixture.imageWidth, s4Fixture.imageHeight, (layer) => {
    layer.add(new Konva.Image({ image: s4CpuClaheCanvas, listening: false }));
    addKonvaVectorPrimitives(
      layer,
      s4Fixture.annotations,
      s4Fixture.imageWidth,
      s4Fixture.imageHeight,
      s4Fixture.visual,
      s4Fixture.objectColorState,
      false,
    );
  });
  const s4CpuMetrics = computeRgbaMetricsInBrowser(
    s4MediaGpu,
    s4CpuImg.data,
    s4Fixture.imageWidth,
    s4Fixture.imageHeight,
  );
  const s4Webgl2Metrics = computeRgbaMetricsInBrowser(
    s4MediaGpu,
    s4Webgl2,
    s4Fixture.imageWidth,
    s4Fixture.imageHeight,
  );
  const s4KonvaMixMetrics = computeRgbaMetricsInBrowser(
    s4MixGpu,
    s4KonvaMix,
    s4Fixture.imageWidth,
    s4Fixture.imageHeight,
  );
  await uploadFrame("clahe-4k-vector-mix:actual", s4MixGpu);

  const s5Clean = buildMulticamProjection3dFixture();
  const s5Measured = buildMulticamProjection3dFixture(faultInject ?? undefined);
  const s5CpuRef = compute3dMulticamProjectionReference(s5Clean);
  const s5MeasuredProj = compute3dMulticamProjectionReference(s5Measured);
  const s5Canvas2dRef = renderMulticamCanvas2d(s5Clean.width, s5Clean.height, s5CpuRef);

  const s5BaseCanvas = makeSolidUnderlayCanvas(s5Clean.width, s5Clean.height, "#0b1220");
  const s5Annotations = [];
  for (let p = 0; p < s5MeasuredProj.visiblePoints.length; p += 1) {
    const pt = s5MeasuredProj.visiblePoints[p];
    const cls = "depth-" + Math.min(15, Math.floor(Math.max(0, pt.depth) / 2.5));
    s5Annotations.push({
      id: "cam-pt-" + pt.index,
      cls,
      source: "manual",
      conf: 1,
      x: Math.max(0, (Math.round(pt.u) - 1) / s5Clean.width),
      y: Math.max(0, (Math.round(pt.v) - 1) / s5Clean.height),
      w: 2 / s5Clean.width,
      h: 2 / s5Clean.height,
      z_order: 1,
    });
  }
  for (const box of s5MeasuredProj.boxes) {
    for (let si = 0; si < box.segments.length; si += 1) {
      const seg = box.segments[si];
      s5Annotations.push({
        id: box.id + "-seg-" + si,
        cls: box.id,
        source: "manual",
        conf: 1,
        x: 0,
        y: 0,
        w: 1,
        h: 1,
        z_order: 10,
        polyline: [
          [seg.u0 / s5Clean.width, seg.v0 / s5Clean.height],
          [seg.u1 / s5Clean.width, seg.v1 / s5Clean.height],
        ],
      });
    }
  }
  const s5ColorConfig = {};
  for (let idx = 0; idx < 16; idx += 1) {
    s5ColorConfig["depth-" + idx] = { color: depthBucketColorHex(idx * 2.5 + 1.25) };
  }
  for (const box of s5Clean.boxes) {
    s5ColorConfig[box.id] = { color: box.color };
  }
  const s5Packer = new IncrementalVectorScenePacker();
  const s5Packed = s5Packer.packImageScene({
    imgW: s5Clean.width,
    imgH: s5Clean.height,
    visual: { ...s1Clean.visual, strokeWidth: 2, fillOpacity: 0.95 },
    fadedOpacity: 1,
    objectColorState: { mode: "class", seed: 0 },
    colorConfig: s5ColorConfig,
    aiBoxes: [],
    visibleSortedUserBoxes: s5Annotations,
    excludedIds: emptySet,
  });
  overlayPass.syncScene({
    masks: null,
    vectors: s5Packed,
    imageWidth: s5Clean.width,
    imageHeight: s5Clean.height,
  });
  const s5Actual = await overlayRenderer.renderAndReadbackRgba({
    sourceIdentity: "oracle-3d-multicam",
    viewport: {
      canvasWidth: s5Clean.width,
      canvasHeight: s5Clean.height,
      dpr: 1,
      panX: 0,
      panY: 0,
      scale: 1,
    },
    baseImage: s5BaseCanvas,
    imageWidth: s5Clean.width,
    imageHeight: s5Clean.height,
    tiles: [],
    smoothing: false,
    enhanceParams: {
      brightness: 1,
      contrast: 1,
      gamma: 1,
      invert: false,
      clahe: { enabled: false, clipLimit: 2, tilesX: 4, tilesY: 4 },
      rawCssFilter: "",
    },
    vectorMaskOverlay: overlayPass,
  });
  if (!s5Actual) throw new Error("Scenario 5 GPU readback returned null");

  let maxCoordErrorPx = 0;
  let segmentCountMatches = s5MeasuredProj.totalProjectedSegments === s5CpuRef.totalProjectedSegments;
  if (segmentCountMatches) {
    for (let bi = 0; bi < s5CpuRef.boxes.length; bi += 1) {
      const refSegs = s5CpuRef.boxes[bi].segments;
      const gotSegs = s5MeasuredProj.boxes[bi].segments;
      if (refSegs.length !== gotSegs.length) {
        segmentCountMatches = false;
        break;
      }
      for (let si = 0; si < refSegs.length; si += 1) {
        maxCoordErrorPx = Math.max(
          maxCoordErrorPx,
          Math.abs(refSegs[si].u0 - gotSegs[si].u0),
          Math.abs(refSegs[si].v0 - gotSegs[si].v0),
          Math.abs(refSegs[si].u1 - gotSegs[si].u1),
          Math.abs(refSegs[si].v1 - gotSegs[si].v1),
        );
      }
    }
  }
  await uploadFrame("3d-multicam-projection:actual", s5Actual);
  await uploadFrame("3d-multicam-projection:cpu-canvas2d", s5Canvas2dRef);

  const s5SharedBuf = new SharedPointPositionBuffer(runtime, session, {
    label: "oracle-3d-multicam-shared-points",
  });
  const s5SharedSnap = s5SharedBuf.uploadFromXyz(s5Measured.positions, {
    sourceKind: "raw",
    sourceKey: "oracle-3d-multicam",
    pointCount: Math.floor(s5Measured.positions.length / 3),
  });
  const s5CamPass = new Camera3DProjectionGpuPass(runtime, session, {
    label: "oracle-3d-multicam-pass",
    domain: "3d-multimodal",
  });
  s5CamPass.syncScene({
    calibration: s5Measured.calibration,
    imageWidth: s5Clean.width,
    imageHeight: s5Clean.height,
    boxes: s5Measured.boxes,
    highlightedIds: emptySet,
    showBoxes: true,
    sharedPointSnapshot: s5SharedSnap,
    pointDensity: 100,
    pointSizeCssPx: 4,
    colorMode: CAMERA_POINT_COLOR_MODE.DEPTH_JET_BUCKET,
    nearPlaneZ: s5Clean.nearPlaneZ,
    disableNearClip: s5Measured.disableNearClip,
    solidOnlyBoxes: true,
    boxLineWidthOverridePx: 2,
    boxAlphaOverride: 1,
  });
  const s5GpuPassBoundSharedBuffer =
    s5SharedSnap !== null && s5CamPass.getBoundPointBuffer() === s5SharedSnap.buffer;
  const s5GpuPassRgba = await overlayRenderer.renderAndReadbackRgba({
    sourceIdentity: "oracle-3d-multicam-gpu-pass",
    viewport: {
      canvasWidth: s5Clean.width,
      canvasHeight: s5Clean.height,
      dpr: 1,
      panX: 0,
      panY: 0,
      scale: 1,
    },
    baseImage: s5BaseCanvas,
    imageWidth: s5Clean.width,
    imageHeight: s5Clean.height,
    tiles: [],
    smoothing: false,
    enhanceParams: {
      brightness: 1,
      contrast: 1,
      gamma: 1,
      invert: false,
      clahe: { enabled: false, clipLimit: 2, tilesX: 4, tilesY: 4 },
      rawCssFilter: "",
    },
    camera3dProjectionOverlay: s5CamPass,
  });
  if (!s5GpuPassRgba) throw new Error("Scenario 5 Camera3DProjectionGpuPass readback returned null");
  const s5GpuPassVsCpuCanvas = computeRgbaMetricsInBrowser(
    s5GpuPassRgba,
    s5Canvas2dRef,
    s5Clean.width,
    s5Clean.height,
  );
  let s5GpuPassCoordErrorPx = 0;
  let s5GpuPassNearClipMatch = true;
  for (let bi = 0; bi < s5Clean.boxes.length; bi += 1) {
    const box = s5Measured.boxes[bi];
    const refSegs = s5CpuRef.boxes[bi].segments;
    const corners = psrToCorners(box.center, box.size, box.rotation);
    const gotSegs = [];
    for (const [ia, ib] of BOX_EDGES) {
      const seg = clipAndProjectWorldSegmentCpu(
        [corners[ia].x, corners[ia].y, corners[ia].z],
        [corners[ib].x, corners[ib].y, corners[ib].z],
        s5Measured.calibration,
        { nearPlaneZ: s5Clean.nearPlaneZ, disableNearClip: s5Measured.disableNearClip },
      );
      if (seg) gotSegs.push(seg);
    }
    if (gotSegs.length !== refSegs.length) {
      s5GpuPassNearClipMatch = false;
    } else {
      for (let si = 0; si < refSegs.length; si += 1) {
        s5GpuPassCoordErrorPx = Math.max(
          s5GpuPassCoordErrorPx,
          Math.abs(refSegs[si].u0 - gotSegs[si].u0),
          Math.abs(refSegs[si].v0 - gotSegs[si].v0),
          Math.abs(refSegs[si].u1 - gotSegs[si].u1),
          Math.abs(refSegs[si].v1 - gotSegs[si].v1),
        );
      }
    }
  }
  for (const pt of s5CpuRef.visiblePoints) {
    const i3 = pt.index * 3;
    const projected = projectWorldPointCpu(
      s5Clean.positions[i3],
      s5Clean.positions[i3 + 1],
      s5Clean.positions[i3 + 2],
      s5Clean.calibration,
      { nearPlaneZ: s5Clean.nearPlaneZ, disableNearClip: s5Measured.disableNearClip },
    );
    if (!projected) {
      s5GpuPassNearClipMatch = false;
    } else {
      s5GpuPassCoordErrorPx = Math.max(
        s5GpuPassCoordErrorPx,
        Math.abs(projected.u - pt.u),
        Math.abs(projected.v - pt.v),
      );
    }
  }
  s5CamPass.dispose();
  const s5GpuPassDisposedBytes = s5CamPass.getAllocatedVramBytes();
  s5SharedBuf.dispose();

  const s6Clean = buildMainAndTriView3dFixture();
  const s6Measured = buildMainAndTriView3dFixture(faultInject ?? undefined);
  const s6CpuRef = compute3dTriViewSliceReference(s6Clean);
  pcScene.setPointBudgetConfig({ mode: "manual", manualBudget: 100_000 });
  pcScene.commitDecodedFrame(s6Measured.decodedFrame);
  pcScene.setBoxes([...s6Measured.boxes]);
  pcScene.applyViewState(s6Measured.viewState);
  pcScene.setTriViewBox(s6Measured.focusBox);
  pcScene.setTriViewVicinityMargin(s6Measured.vicinityMargin);
  pcScene.setTriViewLayout(s6Measured.triViewLayout);
  pcScene.setTriViewActive(true);
  const mainReadback = await pcScene.renderOffscreenReadbackRgba({
    width: s6Measured.mainWidth,
    height: s6Measured.mainHeight,
  });
  if (!mainReadback) throw new Error("Scenario 6 main offscreen readback returned null");
  const triReadback = await pcScene.renderTriViewOffscreenReadbackRgba(
    s6Measured.triViewWidth,
    s6Measured.triViewHeight,
    s6Measured.triViewLayout,
  );
  if (!triReadback) throw new Error("Scenario 6 tri-view offscreen readback returned null");

  const bgR = triReadback.data[0];
  const bgG = triReadback.data[1];
  const bgB = triReadback.data[2];
  const triViewPaneChecks = {};
  for (const view of ["top", "side", "front"]) {
    const slice = s6CpuRef.views[view];
    const rect = slice.paneRect;
    let insideNonBg = 0;
    let outsideNonBg = 0;
    const pad = 10;
    for (let y = rect.top; y < rect.top + rect.height; y += 1) {
      for (let x = rect.left; x < rect.left + rect.width; x += 1) {
        const idx = (y * triReadback.width + x) * 4;
        const isLit =
          Math.abs(triReadback.data[idx] - bgR) +
            Math.abs(triReadback.data[idx + 1] - bgG) +
            Math.abs(triReadback.data[idx + 2] - bgB) >
          24;
        if (!isLit) continue;
        const inBounds =
          x >= slice.minPxX - pad &&
          x <= slice.maxPxX + pad &&
          y >= slice.minPxY - pad &&
          y <= slice.maxPxY + pad;
        if (inBounds) insideNonBg += 1;
        else outsideNonBg += 1;
      }
    }
    triViewPaneChecks[view] = {
      expectedPointCount: slice.projectedPointCount,
      halfW: Number(slice.halfW.toFixed(4)),
      halfH: Number(slice.halfH.toFixed(4)),
      insideNonBgPixels: insideNonBg,
      outsideNonBgPixels: outsideNonBg,
      inBoundsRatio:
        insideNonBg + outsideNonBg > 0
          ? Number((insideNonBg / (insideNonBg + outsideNonBg)).toFixed(4))
          : 0,
    };
  }
  const s6Composite = stackCompositeRgba(
    mainReadback.data,
    mainReadback.width,
    mainReadback.height,
    triReadback.data,
    triReadback.width,
    triReadback.height,
  );
  await uploadFrame("3d-main-and-triview:actual", s6Composite.data);

  const warmRunMs = Number((performance.now() - warmStart).toFixed(3));

  pcScene.dispose();
  pcHost.remove();
  webglRenderer.dispose();
  clahe4kPass.dispose();
  clahe4kRenderer.dispose();
  clahe4kCanvas.remove();
  overlayPass.dispose();
  overlayRenderer.dispose();
  overlayCanvas.remove();
  runtime.dispose();

  return {
    metadata: getVisualOracleMetadata(),
    adapter: {
      ...session.adapterInfo,
      threeActualBackend: threeBackend,
      preferredFormat: session.preferredFormat,
    },
    timings: {
      shaderCompileMs,
      warmRunMs,
    },
    dimensions: {
      "even-odd-hole-self-intersect": { width: s1Clean.imageWidth, height: s1Clean.imageHeight },
      "thin-dashed-rotated": { width: s2Clean.imageWidth, height: s2Clean.imageHeight },
      "bitmask-overlap-stripes": { width: s3Clean.imageWidth, height: s3Clean.imageHeight },
      "clahe-4k-vector-mix": { width: s4Fixture.imageWidth, height: s4Fixture.imageHeight },
      "3d-multicam-projection": { width: s5Clean.width, height: s5Clean.height },
      "3d-main-and-triview": { width: s6Composite.width, height: s6Composite.height },
    },
    checks: {
      evenOddCpu: {
        holeClearAllZeroAlpha: s1HoleSampleAlphas.every((a) => a === 0),
        ringFillAllOpaque: s1RingSampleAlphas.every((a) => a > 0),
        underlayAllVisible: s1UnderlaySampleAlphas.every((a) => a > 0),
        holeSampleAlphas: s1HoleSampleAlphas,
        totalHoleOnlyPixels: s1CpuRef.totalHoleOnlyPixels,
        totalRingFillPixels: s1CpuRef.totalRingFillPixels,
      },
      thinDashedCpu: {
        dashTransitions,
        dashGapPixels,
        hasAlternatingDashes: dashTransitions >= 20 && dashGapPixels >= 60,
      },
      multicam3dCpu: {
        expectedSegments: s5CpuRef.totalProjectedSegments,
        measuredSegments: s5MeasuredProj.totalProjectedSegments,
        segmentCountMatches,
        expectedNearIntersections: s5CpuRef.nearPlaneIntersectionCount,
        measuredNearIntersections: s5MeasuredProj.nearPlaneIntersectionCount,
        nearPlaneIntersectionsMatch:
          s5MeasuredProj.nearPlaneIntersectionCount === s5CpuRef.nearPlaneIntersectionCount &&
          s5CpuRef.nearPlaneIntersectionCount > 0,
        expectedVisiblePoints: s5CpuRef.visiblePoints.length,
        measuredVisiblePoints: s5MeasuredProj.visiblePoints.length,
        allMeasuredPointsInFrontOfNearPlane: s5MeasuredProj.visiblePoints.every(
          (pt) => pt.depth >= s5Clean.nearPlaneZ,
        ),
        maxCoordErrorPx: Number(maxCoordErrorPx.toFixed(6)),
        camera3dGpuPass: {
          boundSharedBuffer: s5GpuPassBoundSharedBuffer,
          nearClipMatch: s5GpuPassNearClipMatch,
          maxCoordErrorPx: Number(s5GpuPassCoordErrorPx.toFixed(6)),
          disposedBytes: s5GpuPassDisposedBytes,
          vsCpuCanvas2d: s5GpuPassVsCpuCanvas,
        },
      },
      triView3dCpu: {
        clippedPointCount: s6CpuRef.clippedPointCount,
        excludedPointCount: s6CpuRef.excludedPointCount,
        panes: triViewPaneChecks,
      },
      clahe4kBrowserMetrics: {
        mediaVsCpuClahe: s4CpuMetrics,
        mediaVsWebgl2Proxy256: s4Webgl2Metrics,
        mixVsKonva2d: s4KonvaMixMetrics,
      },
    },
  };
};
`;

async function emitFailureArtifacts(scenarioId, actual, reference, width, height) {
  const dir = join(failureOutDir, scenarioId);
  await mkdir(dir, { recursive: true });
  const heatmap = buildHeatmapRgba(actual, reference, width, height);
  await Promise.all([
    writeFile(join(dir, "actual.png"), encodeRgbaPng(actual, width, height)),
    writeFile(join(dir, "reference.png"), encodeRgbaPng(reference, width, height)),
    writeFile(join(dir, "heatmap.png"), encodeRgbaPng(heatmap, width, height)),
  ]);
  return {
    actual: join(dir, "actual.png"),
    reference: join(dir, "reference.png"),
    heatmap: join(dir, "heatmap.png"),
  };
}

async function main() {
  const coldStartBegin = performance.now();
  const oracleEntry = join(repoWebDir, "src/__visual_oracle_entry.ts");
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
        name: "visual-oracle-entry",
        resolveId: (id) => (id === oracleEntry ? id : null),
        load: (id) => (id === oracleEntry ? ORACLE_ENTRY : null),
      },
      typegpu({ include: [/src\/pages\/Workbench\/engine-gpu\//] }),
      react(),
    ],
    build: {
      write: false,
      minify: false,
      rollupOptions: { input: oracleEntry },
    },
  });
  const entry = output.find((file) => file.type === "chunk" && file.isEntry);
  if (!entry) throw new Error("Visual oracle build did not emit an entry");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Unified WebGPU Visual Oracle</title>
  <link rel="icon" href="data:,">
</head>
<body style="margin:0;background:#0b0d12;">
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
  files.set("/__visual_oracle", { bytes: html, type: "text/html; charset=utf-8" });

  const capturedFrames = new Map();
  const server = createServer((req, res) => {
    const urlPath = req.url?.split("?", 1)[0] ?? "";
    if (req.method === "POST" && urlPath.startsWith("/__frame/")) {
      const name = decodeURIComponent(urlPath.slice("/__frame/".length));
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        capturedFrames.set(name, Buffer.concat(chunks));
        res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      });
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET, POST" }).end();
      return;
    }
    const file = files.get(urlPath);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": file.type, "Cache-Control": "no-store" }).end(file.bytes);
  });

  let browser = null;
  try {
    await once(server.listen(0, "127.0.0.1"), "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await launchBenchmarkBrowser({ chromium, browserEnvironment });
    const browserGpu = await readBrowserGpuEvidence(browser);
    const consoleErrors = [];
    const pageErrors = [];
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${origin}/__visual_oracle`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => typeof window.__runVisualOracle === "function");
    const coldStartMs = Number((performance.now() - coldStartBegin).toFixed(3));

    const runResult = await page.evaluate((payload) => window.__runVisualOracle(payload), {
      faultInject,
    });
    const evaluateStart = performance.now();

    const getFrame = (key) => {
      const buf = capturedFrames.get(key);
      if (!buf) throw new Error(`Missing uploaded frame: ${key}`);
      return buf;
    };

    const dims = runResult.dimensions;
    const scenarioActuals = {
      "even-odd-hole-self-intersect": getFrame("even-odd-hole-self-intersect:actual"),
      "thin-dashed-rotated": getFrame("thin-dashed-rotated:actual"),
      "bitmask-overlap-stripes": getFrame("bitmask-overlap-stripes:actual"),
      "clahe-4k-vector-mix": getFrame("clahe-4k-vector-mix:actual"),
      "3d-multicam-projection": getFrame("3d-multicam-projection:actual"),
      "3d-main-and-triview": getFrame("3d-main-and-triview:actual"),
    };

    const s1KonvaMetrics = computeRgbaMetrics(
      scenarioActuals["even-odd-hole-self-intersect"],
      getFrame("even-odd-hole-self-intersect:konva"),
      dims["even-odd-hole-self-intersect"].width,
      dims["even-odd-hole-self-intersect"].height,
    );
    const s2KonvaMetrics = computeRgbaMetrics(
      scenarioActuals["thin-dashed-rotated"],
      getFrame("thin-dashed-rotated:konva"),
      dims["thin-dashed-rotated"].width,
      dims["thin-dashed-rotated"].height,
    );
    const s3CpuMetrics = computeRgbaMetrics(
      scenarioActuals["bitmask-overlap-stripes"],
      getFrame("bitmask-overlap-stripes:cpu"),
      dims["bitmask-overlap-stripes"].width,
      dims["bitmask-overlap-stripes"].height,
    );
    const s3KonvaMetrics = computeRgbaMetrics(
      scenarioActuals["bitmask-overlap-stripes"],
      getFrame("bitmask-overlap-stripes:konva"),
      dims["bitmask-overlap-stripes"].width,
      dims["bitmask-overlap-stripes"].height,
    );
    const s4CpuMetrics = runResult.checks.clahe4kBrowserMetrics.mediaVsCpuClahe;
    const s4Webgl2Metrics = runResult.checks.clahe4kBrowserMetrics.mediaVsWebgl2Proxy256;
    const s4KonvaMixMetrics = runResult.checks.clahe4kBrowserMetrics.mixVsKonva2d;
    const s5CpuCanvasMetrics = computeRgbaMetrics(
      scenarioActuals["3d-multicam-projection"],
      getFrame("3d-multicam-projection:cpu-canvas2d"),
      dims["3d-multicam-projection"].width,
      dims["3d-multicam-projection"].height,
    );

    const scenarioCrossChecks = {
      "even-odd-hole-self-intersect": {
        passed:
          runResult.checks.evenOddCpu.holeClearAllZeroAlpha &&
          runResult.checks.evenOddCpu.ringFillAllOpaque &&
          runResult.checks.evenOddCpu.underlayAllVisible &&
          s1KonvaMetrics.ssim >= TOLERANCES.vectorVsKonva.evenOdd.minSsim &&
          s1KonvaMetrics.rgbMae255 <= TOLERANCES.vectorVsKonva.evenOdd.maxRgbMae255 &&
          s1KonvaMetrics.alphaMae255 <= TOLERANCES.vectorVsKonva.evenOdd.maxAlphaMae255 &&
          s1KonvaMetrics.edgeMae255 <= TOLERANCES.vectorVsKonva.evenOdd.maxEdgeMae255,
        referenceFrameKey: "even-odd-hole-self-intersect:konva",
        comparisons: {
          cpuEvenOdd: runResult.checks.evenOddCpu,
          vsKonva2d: s1KonvaMetrics,
        },
      },
      "thin-dashed-rotated": {
        passed:
          runResult.checks.thinDashedCpu.hasAlternatingDashes &&
          s2KonvaMetrics.ssim >= TOLERANCES.vectorVsKonva.thinDashed.minSsim &&
          s2KonvaMetrics.rgbMae255 <= TOLERANCES.vectorVsKonva.thinDashed.maxRgbMae255 &&
          s2KonvaMetrics.alphaMae255 <= TOLERANCES.vectorVsKonva.thinDashed.maxAlphaMae255 &&
          s2KonvaMetrics.edgeMae255 <= TOLERANCES.vectorVsKonva.thinDashed.maxEdgeMae255,
        referenceFrameKey: "thin-dashed-rotated:konva",
        comparisons: {
          cpuDashProbe: runResult.checks.thinDashedCpu,
          vsKonva2d: s2KonvaMetrics,
        },
      },
      "bitmask-overlap-stripes": {
        passed:
          s3CpuMetrics.ssim >= TOLERANCES.bitmaskVsCpu.minSsim &&
          s3CpuMetrics.rgbMae255 <= TOLERANCES.bitmaskVsCpu.maxRgbMae255 &&
          s3CpuMetrics.alphaMae255 <= TOLERANCES.bitmaskVsCpu.maxAlphaMae255 &&
          s3KonvaMetrics.ssim >= TOLERANCES.vectorVsKonva.bitmask.minSsim &&
          s3KonvaMetrics.rgbMae255 <= TOLERANCES.vectorVsKonva.bitmask.maxRgbMae255 &&
          s3KonvaMetrics.alphaMae255 <= TOLERANCES.vectorVsKonva.bitmask.maxAlphaMae255,
        referenceFrameKey: "bitmask-overlap-stripes:cpu",
        comparisons: {
          vsCpuBitPacked: s3CpuMetrics,
          vsKonva2d: s3KonvaMetrics,
        },
      },
      "clahe-4k-vector-mix": {
        passed:
          s4CpuMetrics.rgbMae255 <= TOLERANCES.clahe4kVsCpu.maxRgbMae255 &&
          s4CpuMetrics.ssim >= TOLERANCES.clahe4kVsCpu.minSsim &&
          s4Webgl2Metrics.rgbMae255 <= TOLERANCES.clahe4kVsWebgl2Proxy.maxRgbMae255 &&
          s4Webgl2Metrics.ssim >= TOLERANCES.clahe4kVsWebgl2Proxy.minSsim &&
          s4KonvaMixMetrics.rgbMae255 <= TOLERANCES.vectorVsKonva.clahe4kMix.maxRgbMae255 &&
          s4KonvaMixMetrics.ssim >= TOLERANCES.vectorVsKonva.clahe4kMix.minSsim,
        referenceFrameKey: null,
        comparisons: {
          mediaVsCpuClahe: s4CpuMetrics,
          mediaVsWebgl2Proxy256: s4Webgl2Metrics,
          mixVsKonva2d: s4KonvaMixMetrics,
        },
      },
      "3d-multicam-projection": {
        passed:
          runResult.checks.multicam3dCpu.segmentCountMatches &&
          runResult.checks.multicam3dCpu.nearPlaneIntersectionsMatch &&
          runResult.checks.multicam3dCpu.allMeasuredPointsInFrontOfNearPlane &&
          runResult.checks.multicam3dCpu.maxCoordErrorPx <=
            TOLERANCES.multicam3dVsCpu.maxCoordErrorPx &&
          s5CpuCanvasMetrics.ssim >= TOLERANCES.multicam3dVsCpu.minSsim &&
          s5CpuCanvasMetrics.rgbMae255 <= TOLERANCES.multicam3dVsCpu.maxRgbMae255 &&
          runResult.checks.multicam3dCpu.camera3dGpuPass.boundSharedBuffer &&
          runResult.checks.multicam3dCpu.camera3dGpuPass.nearClipMatch &&
          runResult.checks.multicam3dCpu.camera3dGpuPass.disposedBytes === 0 &&
          runResult.checks.multicam3dCpu.camera3dGpuPass.maxCoordErrorPx <=
            TOLERANCES.multicam3dVsCpu.maxCoordErrorPx &&
          runResult.checks.multicam3dCpu.camera3dGpuPass.vsCpuCanvas2d.ssim >=
            TOLERANCES.multicam3dVsCpu.minSsim &&
          runResult.checks.multicam3dCpu.camera3dGpuPass.vsCpuCanvas2d.rgbMae255 <=
            TOLERANCES.multicam3dVsCpu.maxRgbMae255,
        referenceFrameKey: "3d-multicam-projection:cpu-canvas2d",
        comparisons: {
          cpuPinholeGeometry: runResult.checks.multicam3dCpu,
          vsCpuCanvas2d: s5CpuCanvasMetrics,
        },
      },
      "3d-main-and-triview": {
        passed: ["top", "side", "front"].every((view) => {
          const pane = runResult.checks.triView3dCpu.panes[view];
          return pane.insideNonBgPixels > 200 && pane.inBoundsRatio >= 0.95;
        }),
        referenceFrameKey: null,
        comparisons: {
          cpuTriViewSliceBounds: runResult.checks.triView3dCpu,
        },
      },
    };

    const scenarioReports = {};
    const failures = [];

    if (writeGolden) {
      await mkdir(goldenDir, { recursive: true });
      const manifestScenarios = {};
      for (const [scenarioId, actual] of Object.entries(scenarioActuals)) {
        const { width, height } = dims[scenarioId];
        const cross = scenarioCrossChecks[scenarioId];
        if (!cross.passed) {
          failures.push(`${scenarioId}:cross-matrix-failed-during-write-golden`);
        }
        const downsampleFactor = width >= 3840 ? 4 : 1;
        const goldenImage = downsampleRgba(actual, width, height, downsampleFactor);
        const pngBytes = encodeRgbaPng(goldenImage.data, goldenImage.width, goldenImage.height);
        const goldenFile = `${scenarioId}.png`;
        await writeFile(join(goldenDir, goldenFile), pngBytes);
        const rgbaSha256 = sha256Hex(actual);
        const goldenFileSha256 = sha256Hex(pngBytes);
        manifestScenarios[scenarioId] = {
          width,
          height,
          rgbaSha256,
          goldenFile,
          goldenFileSha256,
          goldenWidth: goldenImage.width,
          goldenHeight: goldenImage.height,
          goldenDownsampleFactor: downsampleFactor,
          pngBytes: pngBytes.byteLength,
        };
        scenarioReports[scenarioId] = {
          width,
          height,
          rgbaSha256,
          goldenWritten: goldenFile,
          crossMatrixPassed: cross.passed,
          comparisons: cross.comparisons,
        };
      }
      const manifest = {
        ...runResult.metadata,
        tolerances: TOLERANCES,
        scenarios: manifestScenarios,
      };
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    } else {
      let manifest = null;
      try {
        manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      } catch {
        failures.push("manifest:missing-or-unreadable");
      }
      if (manifest) {
        const meta = runResult.metadata;
        for (const key of [
          "fixtureVersion",
          "referenceVersion",
          "seed",
          "dpr",
          "colorSpace",
          "nearPlaneZ",
        ]) {
          if (manifest[key] !== meta[key]) {
            failures.push(`manifest:metadata-mismatch:${key}`);
          }
        }
      }

      for (const [scenarioId, actual] of Object.entries(scenarioActuals)) {
        const { width, height } = dims[scenarioId];
        const cross = scenarioCrossChecks[scenarioId];
        const actualSha256 = sha256Hex(actual);
        const entrySpec = manifest?.scenarios?.[scenarioId] ?? null;
        let goldenCheck = {
          present: false,
          fileDigestMatch: false,
          frameDigestMatch: false,
          metrics: null,
        };
        let goldenDecodedRgba = null;
        let goldenDecodedW = width;
        let goldenDecodedH = height;

        if (!entrySpec) {
          failures.push(`${scenarioId}:missing-manifest-entry`);
        } else {
          try {
            const pngBytes = await readFile(join(goldenDir, entrySpec.goldenFile));
            const fileSha = sha256Hex(pngBytes);
            const fileDigestMatch = fileSha === entrySpec.goldenFileSha256;
            const decoded = decodeRgbaPng(pngBytes);
            goldenDecodedRgba = decoded.data;
            goldenDecodedW = decoded.width;
            goldenDecodedH = decoded.height;
            const compareActual =
              entrySpec.goldenDownsampleFactor > 1
                ? downsampleRgba(actual, width, height, entrySpec.goldenDownsampleFactor).data
                : actual;
            const goldenMetrics = computeRgbaMetrics(
              compareActual,
              decoded.data,
              decoded.width,
              decoded.height,
            );
            const frameDigestMatch = actualSha256 === entrySpec.rgbaSha256;
            goldenCheck = {
              present: true,
              fileDigestMatch,
              frameDigestMatch,
              expectedSha256: entrySpec.rgbaSha256,
              actualSha256,
              metrics: goldenMetrics,
            };
            if (!fileDigestMatch) failures.push(`${scenarioId}:golden-file-digest-mismatch`);
            if (!frameDigestMatch) failures.push(`${scenarioId}:frame-sha256-mismatch`);
          } catch (error) {
            failures.push(
              `${scenarioId}:missing-or-corrupt-golden-file:${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        if (!cross.passed) {
          failures.push(`${scenarioId}:cross-matrix-gate-failed`);
        }

        const scenarioPassed =
          cross.passed &&
          goldenCheck.present &&
          goldenCheck.fileDigestMatch &&
          goldenCheck.frameDigestMatch;

        let diffArtifacts = null;
        if (!scenarioPassed) {
          if (goldenDecodedRgba) {
            const compareActual =
              entrySpec && entrySpec.goldenDownsampleFactor > 1
                ? downsampleRgba(actual, width, height, entrySpec.goldenDownsampleFactor).data
                : actual;
            diffArtifacts = await emitFailureArtifacts(
              scenarioId,
              compareActual,
              goldenDecodedRgba,
              goldenDecodedW,
              goldenDecodedH,
            );
          } else if (cross.referenceFrameKey) {
            diffArtifacts = await emitFailureArtifacts(
              scenarioId,
              actual,
              getFrame(cross.referenceFrameKey),
              width,
              height,
            );
          }
        }

        scenarioReports[scenarioId] = {
          width,
          height,
          passed: scenarioPassed,
          crossMatrixPassed: cross.passed,
          goldenCheck,
          comparisons: cross.comparisons,
          ...(diffArtifacts ? { diffArtifacts } : {}),
        };
      }
    }

    const hostVerifyMs = Number((performance.now() - evaluateStart).toFixed(3));
    const totalWarmRunMs = Number((runResult.timings.warmRunMs + hostVerifyMs).toFixed(3));
    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      failures.push("runtime:console-or-page-errors");
    }
    if (!browserGpu.hardwareWebGpu || runResult.adapter.isFallbackAdapter === true) {
      failures.push("adapter:hardware-webgpu-not-active");
    }
    if (!writeGolden && failures.length === 0) {
      await rm(failureOutDir, { recursive: true, force: true }).catch(() => {});
    }

    const report = {
      timestamp: new Date().toISOString(),
      mode: writeGolden
        ? "visual-oracle-write-golden"
        : faultInject
          ? `visual-oracle-fault-inject:${faultInject}`
          : "visual-oracle-verify",
      browserVersion: browser.version(),
      browserGpu,
      adapter: runResult.adapter,
      metadata: runResult.metadata,
      timings: {
        coldStartMs,
        shaderCompileMs: runResult.timings.shaderCompileMs,
        warmBrowserRenderAndUploadMs: runResult.timings.warmRunMs,
        warmHostVerifyMs: hostVerifyMs,
        warmRunMs: totalWarmRunMs,
        withinWarmBudget15s: totalWarmRunMs <= TOLERANCES.warmRunBudgetMs,
      },
      scenarios: scenarioReports,
      consoleErrors,
      pageErrors,
      failures,
      passed: failures.length === 0,
    };

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (outputPath) await writeFile(outputPath, json, "utf8");
    process.stdout.write(json);

    if (failures.length > 0) {
      process.exitCode = 1;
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

await main();
