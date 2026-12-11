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

const here = dirname(fileURLToPath(import.meta.url));
const repoWebDir = resolve(here, "..");

const { chromium } = await import(join(repoWebDir, "node_modules/@playwright/test/index.mjs"));
const { browserEnvironment } = await import(
  join(repoWebDir, "e2e/helpers/browser-environment.mjs")
);

const rounds = Math.max(
  1,
  Math.min(10, Number.parseInt(process.env.UNIFIED_GPU_BENCH_ROUNDS ?? "5", 10)),
);
const expectDefaultEnabled =
  process.argv.includes("--expect-default-enabled") ||
  process.env.UNIFIED_GPU_EXPECT_DEFAULT === "1";
const outIdx = process.argv.indexOf("--output");
const outputPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;

const hostUptime = (() => {
  try {
    return execFileSync("uptime", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})();
const hostCores = os.cpus().length;

const zstd64RgbFixtureB64 =
  "KLUv/QRYtYcADAEBABEiM0RVZneImaq7zN3u/xAhMkNUZXaHmKm6y9zt/g8tPE9eaXiLmqW0x9bh8AMSPUxfbnmIm6q1xNfm8QATIlpLeGmej7yt0sPw4RYHNCVKe2iZjr+s3cLz4BEGNyRVR1altIOS4fDP3i08CxppeFemtYST4vHA3y49DBtqeUi0pZaH8OHSwzwtHg94aVpLpJWG9+DRwjMsHQ5/aFlKu+Hwg5KltEdWaXgLGi08z97xgJOitURXZnkIGyo9zN/ujp+svUpbaHkGFyQ1wtPg8Z6vvE1aa3gJFic0xdLj8IG7qllIf24dDDMi0cD35pWEq1pJeG8eDTwj0sHw55aFtGh5SlssPQ4f4PHC06S1hpd4SVorPA0e7/DB0qO0hZZnVUQ3JhEA8+LdzL+umYh7akU0JxYB8OPSzbyvnol4a1rC0+DxBhckNUpbaHmOn6y90uPwARYnNEVaa3iJnq+8ze/+DRwrOklYZ3aFlKOywdD/Dh0sO0pZaHeGlaSzwtHgHA0+L1hJemuUhban0MHy4ww9Ll9IeWqbhLWm18Dx4hMJGGt6TVyvvoGQ4/LF1Cc2GWh7Sl2sv46R4PPC1SQ3BnZnVEWyo5CB/u/czTorGAlmV0S1opOA8e7fzD0qGwh5IzLB0Of2hZSruklYb34NHDPC0eD3hpWku0pZaH8OHSzQwfLjlIW2p1hJemscDT4vwPHik4S1pldIeWobDD0u3/3sn465qFtKdWQXBjEg08LtnI++qVhLemUUBzYh0MPyqruImW5/TF0iMwAR5vfE1bqLmGl+T1wtMgMQ4fbH1KWXhnVkU0IxIB8O/ezbyrmoh3ZlVEMyIRAP/u3cy7qpmISVprfA0eLzDB0uP0hZanuUpbbH0OHyAxwtPk9YaXqLsaDTwvXkFwY5KFtKfWyfjqHQw/LlFAc2KVhLem2cj77ez/ztGgs4KVZHdGWSg7Chzv/sHQo7KFlGd2SVgrOg0cvaKTgPHm18Q1KhsIeW5fTbKjkIH259TFOisYCX5vXEOCkaC3xtXk+woZKD9OXWxygZCntsXU6/oJGC8+TVxjdldAcWITDD0u38j56puEtadQQXJjHA0+L9jJ+uuUhbahIDMCHWx/Tlmou4qV5PfG0CMyDRxvfklYq7qFlOf2wdPy7dzPvqmYi3plVEc2IRAC/ezfzrmom4p1ZFdGMSATDs/c7fqLmKm2R1RlcgMQIT/M3er7iJmmt0RVYnMAES49nIu6qdjH9uUUAzIhUE9+bJuKuajXxvXkEwIxIF9OfWRldkdYKToLHO3+z9ChsoOVZndIWSo7DB3u/8DRorOElzYpGAt6bVxPvqGQg/Ll1MY5KBsKfWxfTrGgk4L15NfKCxgpPk9cbXKDkKG2x9Tl+wgZLj9MXWJzgJGmt8TV6vjZzv/snYKzoFFGd2QVCjsp3s/87ZKDsKFWR3RlGgs4L669jJPi8cDXJjUEG2p5SF6tvIOS4fDH1iU0CxppeE9ae2RVRjcgEQLz7N3Ov6iZi3RlVkcwIRID/O3ez7ipmoVEV2ZxABMiPczf7vmIm6q0R1ZhcAMSLTzP3un4i5qltBUCMyBRTn9snYq7qNnG9+USAzAhXk98bZqLuKnWx/Ti4/DB3q+8jZpreElWJzQFE+Dxzt+svYqbaHlGVyQ1AhGwr56N/OvayTgnFgV0Y1JAv66djPvq2cg3JhUEc2JRQIGSo7TF1uf4CRorPE1eb3GCk6S1xtfo+QobLD1OX2BzUkV0ZxYJOCvazfzvnoGwolVEd2YZCDsq3cz/7pGAs6YnNAUaa3hJXq+8jZLj8MHXJDUKG2h5Tl+svYKT4PHG1PXq28i5rp+MfWJTQDEmFwX669jJvq+cjXJjUEE2JxQLytno/46drLNCUWB3BhUkOsnY7/6NnKOyQVBndgUUKz6fiLmq28T15hcAMSJTTH1vmIm6q9TF9ucQATIjXE1+aWh7SlUkNwYR4PPC3ay/jphrekVUJzYBEOPyzdyvvomYOSYXBHViU0Cxrp+M/erbyTYnFAVyY1BBvq+cjfrr2McGFSQzQlFgf46drLvK2ej2BRQjMkFQb36NnKu6ydjn9dTD8uGQj76tXEt6aRgHNiTTwvHgn469rFtKeWgXBjUsrb6PkOHyw9QlNgcYaXpLXa6/gJHi88TVJjcIGWp7TF9+YVBDMiUUB/bp2Mu6rZyOcWBTQjUkFwb56NvKvayfgkNQYXYHFCU6y9jp/o+crbNAUWZ3BBUqO8jZ7v+MnaKxEAc2JVRLemmYj76t3MPy4BcGNSRbSnlon469rNPC8efm9cTbqrmIn259TFMiMQAW5fTL2qm4j55tfENSITAHErOsnY7/6NnKOyQVBndgUUO8rZ6P+OnayzQlFgdwYVJNjJ+uucjb6vUEFyYxQFNifI+eqbjL2uX0BxYhMENSbXxdSntoGQY3JNXC8+CRjr+tWkt4aRYHNCXSw/Dhno+8qyo5CBdmdURTorGAn+79zNopOAcWZXRDUqGwj57t/MvZ+OfWxbSjkoFwb15NPCsaCPfm1cSzopGAf25dTDsqGQjJ2uv8jZ6vsEFSY3QFFic5ytvs/Y6foLFCU2R1BhcoO5qNvK/ewfDjEgU0J1ZJeGqdjL+u0cDz4hUENyZZSHtub3xNUiMwARbn9MXaq7iJn2x9QlMgMQYX5PXK26i5jp08IxIBcGdWRbSrmon4797MMyIRAHdmVUS7qpmI/+7dxAUWJzBBUmN8jZ6vuMna6/UGFyAxQlNsfY6fqLnK2+T218Dx4pOMva5fSHlqGwQ1J9DB8uOcjb6vWEl6axQFNiGgs4Kd7P/O2Sg7ChVkd0ZQo7KNnO/+ydgrOgUUZ3ZBUHFuX0w9KhsI+ebXxLWik4F+b1xNOisYCfbn1MWyo5CPTl1sewoZKDfG1eTzgpGgvk1ca3oJGCc2xdTj8oGQr7ITBDUmV0h5apuMva7fwPHjFAU2J1hJemucjb6v0MHy5OX2x9ipuoucbX5PUCEyAxXm98jZqruMnW5/QFEiMwQXtqmYi/rt3M8+IRADcmVURrmom4r97N/OMSATAnVkV0qLmKm+z9zt8gMQITZHVGV7iJmuv8zd4vMAESY3RFVqeVhPfm0cAzIh0Mf25ZSLuqhfTn1sEwIxINfG9eSbirmoKToLFGV2R1ChsoOc7f7P2So7BBVmd0BRorOMne7/yNr75NXGt6CRgnNsXU4/KBkL9OXWx7ChkoN8bV5POCkaBcTX5vGAk6K9TF9ueQgbKjTH1uHwg5KtvE9eaXgLGiU0lYKzoNHO/+wdCjsoWUZ3ZZKDsKHez/ztGgs4KVZHdGNicUBfLj0MG+r5yNemtYSSYXBPXi08Cxrp+MfWpbSDnj8gEQJzZFVGt6iZivvs3c8wIRIDdGVWR7ipmov87d7BABMiNURXZnmIm6q9zN/u8AMSJTRHVml4i5qtvM/e4fPSxfTnlom4q1pNfG8eATAi1cT35pmIu6pdTH9uEQAzJqe0hZrr+MneLzwNEmNwQVektYqb6PnO3yw9AhNgcUZVdGtaSTgvHg3849LBsKeWhHtqWUg/Lh0M8+LRwLemlYxNXm94CRorNMXW5/CBkqO9Tl9oeQobJDXG1+DxgpOsvx4JOCtaRXRnloGwo9LN/O4ZCDsqVUR3ZpGAs6LdzP/p6PvK1aS3hpFgc0JdLD8OGOv6xdSntoGQY3JNXC8+CRi5ppeE9eLTwDEuHwx9altJtqeUhfLj0ME+LxwNemtYR4aVpLPC0eD/Dh0sO0pZaHaFlKOywdDv/g0cKzpJWGd6W0x9bh8AMSLTxPXml4i5r/7h0MOypZSHdmlYSzotHA7x4NPCtaSXhnloW0o9LB8Cw9Dh9oeUpbpLWGl+DxwtM8DR5veElaq7SFlufwwdIjGQh7al1Mv66RgPPi1cQ3Jgl4a1pNvK+egfDj0sU0JxbN3K++iZhrekVUJzYBEOPy3ay/jploe0pVJDcGEeDzwrqrmIl+b1xNMiMQAfbn1MWqm4h5bl9MPSITAPHm18S17v/M3So7CBlmd0RVorOAkf7P3C06CxhpdkdUpbKDkOHbyjkoHw59bFNCsaCXhvXkyzopGA9+bVxDsqGQh/bl1EhZansMHS4/wNHi84SVprdYaXoLHC0+z9Dh8oOUpbZHDx7t/MvaqbiHlmV0Q1IhMB/u/czbqrmIl2Z1RFMiMQD87d7PuKmai3RlVkcwIRID7N3Ov6iZintkVUY3IBEC8yk4S1ptfI+eobDD0uX0BxY5SFtqfYyfrrHA0+L1BBcmnYz/7tnIOyoVBHdmUUCzoo38797JOCsaBXRnVkGwo5KKm6i5Tl9sfQITIDHG1+T1mqu4SV5vfA0SIzDB1uf0hT4vHA3669jJtqeUhXJjUEEuHwz96tvIuaaXhHViU0Ax6/oJGC8+TVxjcoGQp7bF1PsKGSg/Tl1sc4KRoLfG1eQYCTorXE1+b5CBsqPUxfbnCDkqW0x9bp+AsaLTxPXmF19Ovaybivno18Y1JBMCcWBPvq2ci/rp2Mc2JRQDcmFQzN3u/4iZqrtEVWZ3ABEiM9zt/o+YqbpLVGV2BxAhMsP56JuKvaxfTnFgEwI1JNfG6ZiLuq1cT35hEAMyJdTH9q28z97p+AsaJTRHVmFwg5K9zN/u+QgbKjVEV2ZxgJOi2sv46R4PPC1SQ3Bhloe0pcr76BkOPyxdQnNgkYa3pNUOHyw9ytvo+YaXpLVCU2BxHi88zdrr+ImWp7RFUmNwATsq2cj/7p2Ms6JRQHdmFQQr2sn4756NvKNSQXBnFgU06PnK26y9jp9gcUJTJDUGF/jJ2qu8jZ5vcEFSIzQFFudvfo2cq7rJ2Of2BRQjMkFQf46drLvK2ej3BhUkM0JRYJyNvq/YyfrrFAU2J1BBcmOMva7fyPnqGwQ1JldAcWKTiZjr+s3cLz4BEGNyRVSntpno+8rdLD8OEWBzQlWkt4Z9bB8OOSjbyvXkl4axoFNCbRwPPinYy/rllIe2oVBDcio7CBnu/8zdorOAkWZ3RFU6Cxjp/s/crbKDkGF2R1QlXk98bZqLuKnWx/TlEgMwIU5/bJ2Ku6jZxvfkFQIzIFFLWqm4j57t/MPSITAHFmV0W6q5iJ/u/czTIjEAF2Z1RLipmov87d7PMCESA3RlVkeomYr77N3OPyARAnNkVUa3v65dTHtqGQg3JtXE8+KRgK9eTXxrGgk4J9bF9OOSgbBsfU5fKDkKG+T1xtegsYKTfE1eLzgJGuv0xdansIGSY1lIOyodDP/u0cCzopWEd2ZJOCsaDfzv3sGwo5KFdGdWDRxvfklYq7qFlOf2wdAjMh1sf05ZqLuKleT3xtEgMwJ6a1hJvq+cjfLj0ME2JxQFaltIua6fjP3i08AxJhcEda6/jJ1qe0hZJjcEFeLzwNG+j5xtektYKTYHFOXyw9Chm4p5aF9OPSwTAvHg18a1pIt6aVhPPi0cA/Lh0Me2pZSCA6jCz/+vmwHCjp/mAxI4//7//2/dHwDawrIv1IWifaILy76wLhTtE2Zhsi+1ULtPmIXJvqALtftEF5Z9oS4U7RNjYbIvtVBrnzALk32hC7X7hC4s+yJdKNonZmGyL2qhdp+YhYl9QRdq9wldWPZFXSjaJ8zCZF/KQu0+MQuTfUEXaveJLiz7Ql0osk+Yhcm+1ELtPmEWJvuCLtTuE11Y9gUWihiwT8oH7OvHgfuCJbivngP2NUtwX1gJ7guQwL7KCtwXG8F9CR6wr2UH7ouV4L4IDtjXLMF9wQuTAWb7Ur1bAetNsOM=";

function encodePackedNode(positions, bounds) {
  const pointCount = Math.floor(positions.length / 3);
  const out = new Uint8Array(pointCount * 6);
  const view = new DataView(out.buffer);
  const [minX, minY, minZ, maxX, maxY, maxZ] = bounds;
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const spanZ = Math.max(1e-6, maxZ - minZ);
  for (let i = 0; i < pointCount; i += 1) {
    const qx = Math.max(
      0,
      Math.min(65535, Math.round(((positions[i * 3] - minX) / spanX) * 65535)),
    );
    const qy = Math.max(
      0,
      Math.min(65535, Math.round(((positions[i * 3 + 1] - minY) / spanY) * 65535)),
    );
    const qz = Math.max(
      0,
      Math.min(65535, Math.round(((positions[i * 3 + 2] - minZ) / spanZ) * 65535)),
    );
    const dst = i * 6;
    view.setUint16(dst, qx, true);
    view.setUint16(dst + 2, qy, true);
    view.setUint16(dst + 4, qz, true);
  }
  return out;
}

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

const pcdFramesBinary = [0, 1, 2, 3].map((idx) => buildBinaryPcd(300_000, idx * 997));

let octSeed = 0x2468ace1;
const octRand = () => {
  octSeed = (Math.imul(octSeed, 1664525) + 1013904223) >>> 0;
  return octSeed / 0xffffffff;
};
function genPointsInBox(count, bounds) {
  const [minX, minY, minZ, maxX, maxY, maxZ] = bounds;
  const arr = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    arr[i * 3] = minX + octRand() * (maxX - minX);
    arr[i * 3 + 1] = minY + octRand() * (maxY - minY);
    arr[i * 3 + 2] = minZ + octRand() * (maxZ - minZ);
  }
  return arr;
}

const octNodeSpecs = [
  {
    id: "r",
    parent: null,
    depth: 0,
    count: 120_000,
    spacing: 0.85,
    bounds: [-90, -90, -2.5, 90, 90, 18],
  },
  {
    id: "front-near",
    parent: "r",
    depth: 1,
    count: 260_000,
    spacing: 0.22,
    bounds: [-25, 2, -2.0, 25, 42, 8],
  },
  {
    id: "leaf-focus",
    parent: "front-near",
    depth: 2,
    count: 240_000,
    spacing: 0.04,
    bounds: [4, 16, -1.6, 12, 22, 2.2],
  },
  {
    id: "rear-culled",
    parent: "r",
    depth: 1,
    count: 320_000,
    spacing: 0.25,
    bounds: [-45, -88, -2.0, 45, -35, 10],
  },
];

const octEncodedSlices = [];
const octManifestNodes = [];
let octRunningOffset = 0;
for (const spec of octNodeSpecs) {
  const pts = genPointsInBox(spec.count, spec.bounds);
  const packed = encodePackedNode(pts, spec.bounds);
  octEncodedSlices.push(packed);
  octManifestNodes.push({
    id: spec.id,
    parent: spec.parent,
    depth: spec.depth,
    point_count: spec.count,
    spacing: spec.spacing,
    bounds: spec.bounds,
    byte_offset: octRunningOffset,
    byte_length: packed.byteLength,
  });
  octRunningOffset += packed.byteLength;
}
const fullOctreeChunk = new Uint8Array(octRunningOffset);
for (let i = 0; i < octEncodedSlices.length; i += 1) {
  fullOctreeChunk.set(octEncodedSlices[i], octManifestNodes[i].byte_offset);
}

const OCTREE_MANIFEST = {
  schema_version: "aap-pointcloud-lod/v1",
  generation: 1,
  source_fingerprint: "sha256:unified-bench-20m-scan",
  total_points: 20_000_000,
  axis_convention: "iso_8855",
  bounds: { min: [-90, -90, -2.5], max: [90, 90, 18] },
  attributes: ["xyz"],
  node_format: "aap-pcnode-packed-v1",
  chunk_file: {
    content_id: "cid-unified-bench-20m",
    sha256: "sha256-unified-bench-20m",
    size_bytes: fullOctreeChunk.byteLength,
    url: "/__octree_chunk.bin",
  },
  nodes: octManifestNodes,
};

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

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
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

function waitForNextMainRenderSubmit(host) {
  const previousPassCount = Number(host.dataset.pointcloudMainPassCount);
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!(Number(host.dataset.pointcloudMainPassCount) > previousPassCount)) return;
      const submittedAt = Number(host.dataset.pointcloudLastSubmitAt);
      observer.disconnect();
      clearTimeout(timeout);
      resolve(submittedAt);
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error("Octree preview did not submit a main viewport render"));
    }, 10_000);
    observer.observe(host, {
      attributes: true,
      attributeFilter: ["data-pointcloud-main-pass-count"],
    });
  });
}

window.__runUnifiedGpuBench = async ({ rounds, zstd64RgbFixtureB64, manifestUrl }) => {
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
    vendor: runtime.getStatus(true).adapterVendor,
    architecture: runtime.getStatus(true).adapterArchitecture,
    isFallbackAdapter: session.adapterInfo.isFallbackAdapter,
    hasTimestampQuery: session.hasTimestampQuery,
    swapFormat: session.swapFormat,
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

  const w4k = 3840;
  const h4k = 2160;
  const cols = 6;
  const rows = 4;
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
      for (let k = 0; k < 5; k += 1) {
        await new Promise((res) => requestAnimationFrame(res));
        const t0 = performance.now();
        claheRenderer.renderFrame({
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

  const videoChunks = [];
  let videoDecoderConfig = null;
  const encSrcCanvas = new OffscreenCanvas(w4k, h4k);
  const encSrcCtx = encSrcCanvas.getContext("2d");
  const vEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      videoChunks.push({
        type: chunk.type,
        timestamp: chunk.timestamp,
        duration: chunk.duration ?? 33333,
        data,
      });
      if (meta?.decoderConfig) {
        videoDecoderConfig = meta.decoderConfig;
      }
    },
    error: (err) => {
      throw err;
    },
  });
  vEncoder.configure({
    codec: "vp8",
    width: w4k,
    height: h4k,
    bitrate: 18_000_000,
    framerate: 30,
  });
  for (let i = 0; i < 6; i += 1) {
    encSrcCtx.drawImage(fullSrcCanvas, 0, 0);
    encSrcCtx.fillStyle = "#dce7f7";
    encSrcCtx.fillRect(160 + i * 48, 180, 460, 300);
    const encVf = new VideoFrame(encSrcCanvas, { timestamp: i * 33333 });
    vEncoder.encode(encVf, { keyFrame: i === 0 });
    encVf.close();
  }
  await vEncoder.flush();
  vEncoder.close();
  const resolvedVideoConfig = videoDecoderConfig ?? {
    codec: "vp8",
    codedWidth: w4k,
    codedHeight: h4k,
  };

  const videoCanvas4k = document.createElement("canvas");
  videoCanvas4k.style.cssText = "position:absolute;inset:0;width:1280px;height:720px;";
  videoCanvas4k.width = w4k;
  videoCanvas4k.height = h4k;
  stageHost.appendChild(videoCanvas4k);
  const videoRenderer = new WebGpuClaheSurfaceRenderer(runtime, session, videoCanvas4k);

  let openVideoFrames = 0;
  const runDecodedGopClaheBurst = async (burstId) => {
    const decodedFrames = [];
    const decoder = new VideoDecoder({
      output: (decodedFrame) => {
        openVideoFrames += 1;
        const origClose = decodedFrame.close.bind(decodedFrame);
        let closed = false;
        decodedFrame.close = () => {
          if (!closed) {
            closed = true;
            openVideoFrames -= 1;
            origClose();
          }
        };
        decodedFrames.push(decodedFrame);
      },
      error: (err) => {
        throw err;
      },
    });
    decoder.configure(resolvedVideoConfig);
    for (const c of videoChunks) {
      decoder.decode(
        new EncodedVideoChunk({
          type: c.type,
          timestamp: c.timestamp,
          duration: c.duration,
          data: c.data,
        }),
      );
    }
    await decoder.flush();
    decoder.close();

    await new Promise((res) => requestAnimationFrame(res));
    const t0 = performance.now();
    for (let fIdx = 0; fIdx < decodedFrames.length; fIdx += 1) {
      const df = decodedFrames[fIdx];
      videoRenderer.renderFrame({
        sourceIdentity: "video-4k",
        viewport: { canvasWidth: w4k, canvasHeight: h4k, dpr: 1, panX: 0, panY: 0, scale: 1 },
        baseImage: null,
        externalVideo: {
          source: df,
          frameToken: burstId * 100 + fIdx,
          width: df.displayWidth || w4k,
          height: df.displayHeight || h4k,
          closeSourceAfterSubmit: true,
        },
        imageWidth: w4k,
        imageHeight: h4k,
        tiles: [],
        smoothing: true,
        enhanceParams,
      });
    }
    await session.device.queue.onSubmittedWorkDone();
    return (performance.now() - t0) / decodedFrames.length;
  };

  await runDecodedGopClaheBurst(-1);

  const videoCpuP95s = [];
  const videoGpuFenceP95s = [];
  for (let r = 0; r < rounds; r += 1) {
    const runVideoGpu = async () => {
      await runDecodedGopClaheBurst(-2);
      const samples = [];
      for (let b = 0; b < 5; b += 1) {
        samples.push(await runDecodedGopClaheBurst(r * 10 + b));
      }
      videoGpuFenceP95s.push(summarize(samples).p95Ms);
    };
    const runVideoCpu = () => {
      cpuScratchCtx.drawImage(fullSrcCanvas, 0, 0);
      const t0 = performance.now();
      const d = cpuScratchCtx.getImageData(0, 0, w4k, h4k);
      applyToneAndClaheToRgba(d.data, w4k, h4k, enhanceParams);
      cpuScratchCtx.putImageData(d, 0, 0);
      videoCpuP95s.push(Number((performance.now() - t0).toFixed(3)));
    };
    if (r % 2 === 0) {
      runVideoCpu();
      await runVideoGpu();
    } else {
      await runVideoGpu();
      runVideoCpu();
    }
  }
  videoRenderer.dispose();
  videoCanvas4k.remove();

  const shapeCount2d = 25_000;
  const shapes2d = [];
  for (let i = 0; i < shapeCount2d - 1; i += 1) {
    const col = i % 200;
    const row = Math.floor(i / 200);
    const bx = (col + 0.15) / 200;
    const by = (row + 0.15) / 126;
    const bw = 0.7 / 200;
    const bh = 0.7 / 126;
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
  for (let t = 0; t < 10; t += 1) {
    const alpha = new Uint8Array(256 * 256);
    const packedBits = new Uint8Array((256 * 256) / 8);
    for (let y = 24; y < 232; y += 1) {
      for (let x = 24; x < 232; x += 1) {
        const dx = x - 128;
        const dy = y - 128;
        if (dx * dx + dy * dy <= 96 * 96) {
          const idx = y * 256 + x;
          alpha[idx] = 255;
          packedBits[idx >> 3] |= 1 << (idx & 7);
        }
      }
    }
    tiledEditorTiles.push({
      key: "mask-tile-" + t,
      x: 120 + t * 340,
      y: 220 + (t % 3) * 420,
      width: 256,
      height: 256,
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

  vecClahe.renderFrame({
    sourceIdentity: "vec-4k-base",
    viewport: { canvasWidth: vpW, canvasHeight: vpH, dpr: 1, panX: 0, panY: 0, scale: 0.35 },
    baseImage: null,
    imageWidth: w4k,
    imageHeight: h4k,
    tiles: tileCanvases,
    smoothing: true,
    enhanceParams,
    vectorMaskOverlay: vecPass,
  });
  await session.device.queue.onSubmittedWorkDone();

  const konvaDiv = document.createElement("div");
  konvaDiv.style.cssText = "position:fixed;left:-9999px;top:0;width:1280px;height:800px;";
  document.body.appendChild(konvaDiv);
  const konvaStage = new Konva.Stage({ container: konvaDiv, width: vpW, height: vpH });
  const konvaLayer = new Konva.Layer({ listening: false });
  konvaStage.add(konvaLayer);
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

  const konva25kP95s = [];
  const webgpu25kFenceP95s = [];
  for (let r = 0; r < rounds; r += 1) {
    const runKonva = async () => {
      const samples = [];
      for (let k = 0; k < 3; k += 1) {
        const t0 = performance.now();
        konvaStage.position({ x: -k * 20, y: -k * 12 });
        konvaStage.scale({ x: 0.35 + k * 0.02, y: 0.35 + k * 0.02 });
        konvaLayer.draw();
        await session.device.queue.onSubmittedWorkDone();
        samples.push(performance.now() - t0);
      }
      await new Promise((res) => requestAnimationFrame(res));
      await session.device.queue.onSubmittedWorkDone();
      konva25kP95s.push(summarize(samples).p95Ms);
    };
    const runWebGpuVec = async () => {
      vecClahe.renderFrame({
        sourceIdentity: "vec-4k-base",
        viewport: { canvasWidth: vpW, canvasHeight: vpH, dpr: 1, panX: 0, panY: 0, scale: 0.35 },
        baseImage: null,
        imageWidth: w4k,
        imageHeight: h4k,
        tiles: tileCanvases,
        smoothing: true,
        enhanceParams,
        vectorMaskOverlay: vecPass,
      });
      await session.device.queue.onSubmittedWorkDone();
      const samples = [];
      for (let k = 0; k < 20; k += 1) {
        await new Promise((res) => requestAnimationFrame(res));
        const sc = 0.35 + (k % 10) * 0.015;
        const px = -k * 12;
        const py = -k * 8;
        const t0 = performance.now();
        vecClahe.renderFrame({
          sourceIdentity: "vec-4k-base",
          viewport: {
            canvasWidth: vpW,
            canvasHeight: vpH,
            dpr: 1,
            panX: px,
            panY: py,
            scale: sc,
          },
          baseImage: null,
          imageWidth: w4k,
          imageHeight: h4k,
          tiles: tileCanvases,
          smoothing: true,
          enhanceParams,
          vectorMaskOverlay: vecPass,
        });
        await session.device.queue.onSubmittedWorkDone();
        samples.push(performance.now() - t0);
      }
      webgpu25kFenceP95s.push(summarize(samples).p95Ms);
    };
    if (r % 2 === 0) {
      await runKonva();
      await runWebGpuVec();
    } else {
      await runWebGpuVec();
      await runKonva();
    }
  }
  konvaStage.destroy();
  konvaDiv.remove();

  const pickVp = {
    canvasWidth: vpW,
    canvasHeight: vpH,
    dpr: 1,
    panX: 0,
    panY: 0,
    scale: 0.33,
  };
  const rimScreenX = 0.42 * w4k * 0.33;
  const rimScreenY = 0.42 * h4k * 0.33;
  const holeScreenX = 0.5 * w4k * 0.33;
  const holeScreenY = 0.5 * h4k * 0.33;
  const initialPick = await picker.pickAtScreenPoint(vecPass, pickVp, rimScreenX, rimScreenY);
  const rimPickedId = initialPick.annotationId;
  const pickSamples = [];
  for (let i = 0; i < 50; i += 1) {
    const probeX = (0.41 + (i % 10) * 0.004) * w4k * 0.33;
    const probeY = (0.41 + Math.floor(i / 10) * 0.004) * h4k * 0.33;
    const res = await picker.pickAtScreenPoint(vecPass, pickVp, probeX, probeY);
    pickSamples.push(res.latencyMs);
  }
  const holeRes = await picker.pickAtScreenPoint(vecPass, pickVp, holeScreenX, holeScreenY);
  const holePickedId = holeRes.annotationId;

  picker.dispose();
  vecPass.dispose();
  vecClahe.dispose();
  vecCanvas.remove();

  const pcRendererMode = pointCloudRendererModeFromExperiment(true);
  const octScene = await PointCloudScene.create(stageHost, { rendererMode: pcRendererMode });
  octScene.setPointBudgetConfig({ mode: "manual", manualBudget: 720_000 });
  const octreeLoadStartedAt = performance.now();
  const octCold = await octScene.loadOctreeLodManifest(manifestUrl, { awaitInitialRefinement: false });
  if (octCold.renderedPoints === 0) throw new Error("Octree preview has no points");
  const octreeFirstRenderSubmitMs = (await waitForNextMainRenderSubmit(stageHost)) - octreeLoadStartedAt;
  if (!Number.isFinite(octreeFirstRenderSubmitMs) || octreeFirstRenderSubmitMs < octCold.rootFirstFrameMs) {
    throw new Error("Octree main viewport submitted before root data was ready");
  }
  octScene.setTriViewBox({ center: [8, 19, 0], size: [5.2, 2.4, 2.0], rotation: [0, 0, 0.2] });
  const octRefined = await octScene.refineOctreeLodForCurrentView();
  const threeBackend = octScene.getRendererStatus().actualBackend;

  const pcdUrls = [0, 1, 2, 3].map((i) => window.location.origin + "/__pcd/frame-" + i + ".pcd");
  const pcdHost = document.createElement("div");
  pcdHost.style.cssText = "position:fixed;left:0;top:0;width:960px;height:600px;";
  document.body.appendChild(pcdHost);
  const pcdScene = await PointCloudScene.create(pcdHost, { rendererMode: pcRendererMode });
  const pcdCold = [];
  for (let i = 0; i < pcdUrls.length; i += 1) {
    const t0 = performance.now();
    await pcdScene.loadPcd(pcdUrls[i], "iso_8855");
    await new Promise((r) => requestAnimationFrame(r));
    pcdCold.push(performance.now() - t0);
  }
  const pcdWarm = [];
  for (let i = 0; i < pcdUrls.length; i += 1) {
    const t0 = performance.now();
    await pcdScene.loadPcd(pcdUrls[i], "iso_8855");
    await new Promise((r) => requestAnimationFrame(r));
    pcdWarm.push(performance.now() - t0);
  }

  const numPts5M = 5_000_000;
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
    if (i >= 800_000 && i < 1_000_000) {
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
  const gpuFit = new GpuCuboidFitCompute(runtime, session);
  gpuFit.syncPointPositions("unified-5m", positions5M);
  await session.device.queue.onSubmittedWorkDone();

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
        ks.push(res.gpuComputeMs ?? res.latencyMs);
      }
      gpuFitWallP95s.push(summarize(ws).p95Ms);
      gpuFitKernelP95s.push(summarize(ks).p95Ms);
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

  const numPts2M = 2_000_000;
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
    const dec = decompressTiffLeafTileBytes(zstdBin, TIFF_COMPRESSION_ZSTD);
    zstdSamples.push(performance.now() - t0);
    if (r === 0) {
      if (dec.length !== expected64Rgb.length) zstdExact = false;
      for (let i = 0; i < dec.length; i += 1) {
        if (dec[i] !== expected64Rgb[i]) {
          zstdExact = false;
          break;
        }
      }
    }
  }

  const lzwEncoded = compressTiffLzw(expected64Rgb);
  const lzwDecoded = applyTiffPredictorDecode(
    decompressTiffLeafTileBytes(lzwEncoded, TIFF_COMPRESSION_LZW),
    64,
    64,
    3,
    8,
    1,
    true,
  );
  let lzwExact = lzwDecoded.length === expected64Rgb.length;
  for (let i = 0; lzwExact && i < lzwDecoded.length; i += 1) {
    if (lzwDecoded[i] !== expected64Rgb[i]) lzwExact = false;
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
  await new Promise((res) => setTimeout(res, 60));
  await new Promise((res) => requestAnimationFrame(res));

  runtime.simulateDeviceLossForTesting("unified-bench-fault-injection");
  await new Promise((res) => setTimeout(res, 60));
  await new Promise((res) => requestAnimationFrame(res));
  const statusAfterLoss = runtime.getStatus(true);
  underlayRoot.unmount();
  underlayHost.remove();
  runtime.dispose();
  const statusAfterDispose = runtime.getStatus(false);

  return {
    adapterProbe,
    clahe4kTiles: {
      cpuBaselineP50Ms: summarize(cpuClaheSamples).p50Ms,
      webgpuSubmitMedianP50Ms: medianOf(gpuClaheSubmitP50s),
      webgpuFenceMedianP50Ms: medianOf(gpuClaheFenceP50s),
      maeVsCpuOracle: clahe4kMae,
    },
    video4kExternalTextureClahe: {
      cpuBaselineMedianP95Ms: medianOf(videoCpuP95s),
      webgpuFenceMedianP95Ms: medianOf(videoGpuFenceP95s),
      leakedVideoFrameHandles: openVideoFrames,
    },
    vectorMask25kPanZoom: {
      konvaBaselineMedianP95Ms: medianOf(konva25kP95s),
      webgpuFenceMedianP95Ms: medianOf(webgpu25kFenceP95s),
      pickP95Ms: summarize(pickSamples).p95Ms,
      rimPickedId,
      holeInteriorSkipped: holePickedId !== "hero-holed",
    },
    pointCloud3d: {
      threeActualBackend: threeBackend,
      octree20mRootDataReadyMs: Number(octCold.rootFirstFrameMs.toFixed(2)),
      octree20mFirstRenderSubmitMs: Number(octreeFirstRenderSubmitMs.toFixed(2)),
      octreeRefinedPoints: octRefined?.renderedPoints ?? 0,
      octreeUnpackBackend: octRefined?.unpackBackend ?? octCold.unpackBackend,
      singleFilePcdColdP50Ms: summarize(pcdCold).p50Ms,
      singleFilePcdWarmP50Ms: summarize(pcdWarm).p50Ms,
      cuboidFit5mCpuMedianP95Ms: medianOf(cpuFitP95s),
      cuboidFit5mGpuKernelMedianP95Ms: medianOf(gpuFitKernelP95s),
      cuboidFit5mGpuWallMedianP95Ms: medianOf(gpuFitWallP95s),
      cuboidFit5mMaxAbsDiffM: Number(fitParityMaxDiffM.toFixed(7)),
    },
    leafCodecs: {
      lzf2mPointsDecoded: lzfParsedCount,
      lzf2mDecodeP50Ms: summarize(lzfSamples).p50Ms,
      zstdTileDecodeP50Ms: summarize(zstdSamples).p50Ms,
      zstdExactParity: zstdExact,
      lzwExactParity: lzwExact,
    },
    lifecycleAndFallback: {
      backendAfterSimulatedLoss: statusAfterLoss.backend,
      vramAfterLossBytes: statusAfterLoss.allocatedVramBytes,
      vramAfterDisposeBytes: statusAfterDispose.allocatedVramBytes,
    },
  };
};
`;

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
  bytes: JSON.stringify(OCTREE_MANIFEST),
  type: "application/json",
});
pcdFramesBinary.forEach((bytes, i) => {
  files.set(`/__pcd/frame-${i}.pcd`, { bytes, type: "application/octet-stream" });
});

const server = createServer((req, res) => {
  if (req.method !== "GET") {
    res.writeHead(405, { Allow: "GET" }).end();
    return;
  }
  const path = req.url?.split("?", 1)[0];
  if (path === "/__octree_chunk.bin") {
    const size = fullOctreeChunk.byteLength;
    const headers = { "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes" };
    if (req.headers.range !== undefined) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
      const start = Number(match?.[1]);
      const end = Math.min(Number(match?.[2]), size - 1);
      if (!match || !Number.isSafeInteger(start) || end < start) {
        res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
        return;
      }
      const bytes = fullOctreeChunk.subarray(start, end + 1);
      res
        .writeHead(206, {
          ...headers,
          "Content-Length": bytes.byteLength,
          "Content-Range": `bytes ${start}-${end}/${size}`,
        })
        .end(bytes);
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": size }).end(fullOctreeChunk);
    return;
  }
  const file = files.get(path);
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "Content-Type": file.type }).end(file.bytes);
});

let browser = null;
try {
  await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const unlisted = await fetch(`${origin}/src/__unified_gpu_bench.ts`);
  if (unlisted.status !== 404) throw new Error("Benchmark HTTP server served an unlisted route");
  const isMac = process.platform === "darwin";
  browser = await chromium.launch({
    headless: true,
    env: browserEnvironment({ dropForwardedDisplay: true }),
    ...(isMac ? { channel: "chromium" } : {}),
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
    zstd64RgbFixtureB64,
    manifestUrl: `${origin}/__octree_manifest.json`,
  });

  const gates = {
    hardwareWebGpuActive:
      result.adapterProbe.isSecureContext &&
      Boolean(result.adapterProbe.vendor) &&
      result.adapterProbe.isFallbackAdapter !== true &&
      result.pointCloud3d.threeActualBackend === "webgpu",
    defaultFlagMatchesExpectation: expectDefaultEnabled
      ? result.adapterProbe.defaultFlagOnFreshProfile === true
      : true,
    clahe4kGatePassed:
      result.clahe4kTiles.webgpuSubmitMedianP50Ms <= 2.0 &&
      result.clahe4kTiles.webgpuFenceMedianP50Ms <= 10.0 &&
      result.clahe4kTiles.maeVsCpuOracle <= 1.0,
    video4kExternalTextureGatePassed:
      result.video4kExternalTextureClahe.webgpuFenceMedianP95Ms <= 16.0 &&
      result.video4kExternalTextureClahe.leakedVideoFrameHandles === 0,
    vectorMask25kGatePassed:
      result.vectorMask25kPanZoom.webgpuFenceMedianP95Ms <= 16.7 &&
      result.vectorMask25kPanZoom.pickP95Ms <= 2.0 &&
      result.vectorMask25kPanZoom.rimPickedId === "hero-holed" &&
      result.vectorMask25kPanZoom.holeInteriorSkipped === true,
    pointCloud3dGatePassed:
      result.pointCloud3d.octree20mRootDataReadyMs <= 500 &&
      result.pointCloud3d.octreeUnpackBackend === "webgpu" &&
      result.pointCloud3d.singleFilePcdWarmP50Ms < result.pointCloud3d.singleFilePcdColdP50Ms &&
      result.pointCloud3d.cuboidFit5mGpuWallMedianP95Ms <= 3.0 &&
      result.pointCloud3d.cuboidFit5mMaxAbsDiffM < 1e-4,
    leafCodecsGatePassed:
      result.leafCodecs.lzf2mPointsDecoded === 2_000_000 &&
      result.leafCodecs.zstdExactParity === true &&
      result.leafCodecs.lzwExactParity === true,
    deviceLossAndVramCleanupPassed:
      result.lifecycleAndFallback.backendAfterSimulatedLoss === "webgl2-media-fallback" &&
      result.lifecycleAndFallback.vramAfterLossBytes === 0 &&
      result.lifecycleAndFallback.vramAfterDisposeBytes === 0,
    zeroRuntimeErrors: consoleErrors.length === 0 && pageErrors.length === 0,
  };

  const report = {
    timestamp: new Date().toISOString(),
    host: { uptime: hostUptime, cores: hostCores },
    browserVersion: browser.version(),
    rounds,
    ...result,
    consoleErrors,
    pageErrors,
    gates,
    passed: Object.values(gates).every(Boolean),
  };

  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) {
    await writeFile(outputPath, jsonText, "utf8");
  }
  process.stdout.write(jsonText);

  if (!report.passed) {
    const failed = Object.entries(gates)
      .filter(([, ok]) => !ok)
      .map(([k]) => k)
      .join(", ");
    throw new Error(`Unified WebGPU qualification gates failed: ${failed}`);
  }
} finally {
  await browser?.close().catch(() => {});
  if (server.listening) {
    await new Promise((done, reject) => server.close((error) => (error ? reject(error) : done())));
  }
}
