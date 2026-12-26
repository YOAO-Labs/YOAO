import {
  getAssetAuthorizationSnapshot,
  isAssetAuthorizationCurrent,
  parseContentRangeHeader,
  registerAssetCacheInvalidator,
  resolveAssetTransport,
  withAuthorizedTransportFetch,
  type AssetAuthorizationPrincipal,
} from "@/api/assetTransport";
import { applyWorkerAssetAuthorizationMessage } from "@/api/desktopAssetBootstrap";
import {
  buildManifestFromTiffPyramid,
  inflateDeflateBytes,
  parseTiledTiffHeader,
  readTiffBytes,
  type HttpRangeReader,
  type ParsedTiffPyramid,
  type TiffTileDirectory,
} from "./clientTiffRangeParser";
import { applyTiffPredictorDecode, decompressTiffLeafTileBytes } from "./tiffLeafCodecs";
import type {
  ClientTiffDisplay,
  ClientTiffSamples,
  ClientTiffScientific,
  ClientTiffWorkerRequest,
  ClientTiffWorkerResponse,
} from "./clientTileFallback.protocol";

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<ClientTiffWorkerRequest>) => void) | null;
  postMessage(message: ClientTiffWorkerResponse, transfer?: Transferable[]): void;
};

const MAX_TILE_BYTES = 16 * 1024 * 1024;
const MAX_RANGE_BYTES = 2 * MAX_TILE_BYTES;
const MAX_OVERVIEW_BYTES = 8 * 1024 * 1024;
const MAX_OVERVIEW_TILES = 32;
const MAX_OVERVIEW_DIMENSION = 2048;
const MAX_BANDS = 32;
const parsedByUrl = new Map<string, ParsedTiffPyramid>();
const active = new Map<number, AbortController>();

registerAssetCacheInvalidator(() => {
  parsedByUrl.clear();
  for (const controller of active.values()) {
    controller.abort();
  }
});

function createHttpRangeReader(
  url: string,
  principal: AssetAuthorizationPrincipal,
): HttpRangeReader {
  const transport = resolveAssetTransport(url);
  return async (offset: number, length: number, signal?: AbortSignal) => {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      !Number.isSafeInteger(offset + length) ||
      offset < 0 ||
      length <= 0 ||
      length > MAX_RANGE_BYTES
    ) {
      throw new Error("tiff_range_unsupported");
    }
    return withAuthorizedTransportFetch(
      transport,
      {
        principal,
        headers: { Range: `bytes=${offset}-${offset + length - 1}` },
        signal,
      },
      async (res, fetchSignal) => {
        if (res.status === 206 && res.body) {
          const rangeHeader = res.headers?.get?.("Content-Range") ?? null;
          if (transport.kind === "desktop-yoao-asset" || rangeHeader !== null) {
            const parsedRange = parseContentRangeHeader(rangeHeader);
            if (
              !parsedRange ||
              parsedRange.start !== offset ||
              parsedRange.end > offset + length - 1
            ) {
              void res.body.cancel().catch(() => undefined);
              throw new Error("tiff_range_header_mismatch");
            }
            const expectedLen = parsedRange.end - parsedRange.start + 1;
            const bytes = await readTiffBytes(res.body, expectedLen, false, fetchSignal);
            if (fetchSignal.aborted || !isAssetAuthorizationCurrent(principal)) {
              throw new DOMException("Asset transport authorization revoked", "AbortError");
            }
            if (bytes.byteLength !== expectedLen) {
              throw new Error("tiff_range_length_mismatch");
            }
            return bytes;
          }
          const bytes = await readTiffBytes(res.body, length, false, fetchSignal);
          if (fetchSignal.aborted || !isAssetAuthorizationCurrent(principal)) {
            throw new DOMException("Asset transport authorization revoked", "AbortError");
          }
          return bytes;
        }
        if (transport.kind === "web" && res.status === 200 && res.body) {
          const sourceLength = Number(res.headers?.get?.("content-length"));
          if (sourceLength > 0 && sourceLength <= MAX_RANGE_BYTES) {
            const bytes = await readTiffBytes(
              res.body,
              Math.min(sourceLength, offset + length),
              true,
              fetchSignal,
            );
            if (fetchSignal.aborted || !isAssetAuthorizationCurrent(principal)) {
              throw new DOMException("Asset transport authorization revoked", "AbortError");
            }
            return bytes.subarray(offset);
          }
        }
        void res.body?.cancel().catch(() => undefined);
        throw new Error(`tiff_range_http_${res.status}`);
      },
    );
  };
}

function bitmapCompression(compression: number) {
  return compression === 7 || compression === 50001;
}

function validRawLayout(dir: TiffTileDirectory) {
  const {
    bitsPerSample: bits,
    sampleFormat: format,
    predictor,
    samplesPerPixel: bands,
    planar,
  } = dir;
  return (
    bands >= 1 &&
    bands <= MAX_BANDS &&
    (planar === 1 || planar === 2) &&
    ((format === 1 && (bits === 8 || bits === 16)) ||
      (format === 2 && bits === 16) ||
      (format === 3 && bits === 32)) &&
    (predictor === 1 || (predictor === 2 && format !== 3) || (predictor === 3 && format === 3))
  );
}

function scientificLayout(dir: TiffTileDirectory): ClientTiffScientific | null {
  if (bitmapCompression(dir.compression) || !validRawLayout(dir)) return null;
  const {
    bitsPerSample: bits,
    sampleFormat: format,
    samplesPerPixel: bands,
    photometric,
    alphaBand,
  } = dir;
  if (
    bits === 8 &&
    (bands === 1 ||
      (bands === 2 && alphaBand === 1) ||
      (photometric === 2 && (bands === 3 || (bands === 4 && alphaBand === 3))))
  )
    return null;
  if (format === 1 && bits === 16 && bands === 1) {
    return {
      bandCount: 1,
      display: { kind: "scalar16", windowCenter: 32767.5, windowWidth: 65535 },
    };
  }
  return {
    bandCount: bands,
    autoRange: format === 3,
    display: {
      kind: "multiband",
      rgbIndices: [0, bands > 1 ? 1 : 0, bands > 2 ? 2 : 0],
      min: format === 2 ? -32768 : 0,
      max: format === 3 ? 1 : format === 2 ? 32767 : 2 ** bits - 1,
    },
  };
}

function supportedDirectory(dir: TiffTileDirectory) {
  const tiles = dir.tilesX * dir.tilesY;
  const { compression } = dir;
  if (bitmapCompression(compression)) {
    return dir.planar === 1 && dir.bitsPerSample === 8 && dir.tileOffsets.length === tiles;
  }
  return (
    validRawLayout(dir) &&
    [1, 5, 8, 32946, 34926, 50000].includes(compression) &&
    dir.tileOffsets.length === tiles * (dir.planar === 2 ? dir.samplesPerPixel : 1)
  );
}

async function readPyramid(
  cacheKey: string,
  principal: AssetAuthorizationPrincipal,
  reader: HttpRangeReader,
  signal: AbortSignal,
) {
  if (!isAssetAuthorizationCurrent(principal)) {
    throw new DOMException("Asset transport authorization revoked", "AbortError");
  }
  const cached = parsedByUrl.get(cacheKey);
  if (cached) return cached;
  const parsed = await parseTiledTiffHeader(reader, signal);
  if (!parsed) throw new Error("not_tiled_tiff");
  const full = parsed.levels[0];
  if (!supportedDirectory(full)) throw new Error("tiff_tile_layout_unsupported");
  const scientific = scientificLayout(full);
  const levels = parsed.levels.filter(
    (dir) =>
      dir === full ||
      (supportedDirectory(dir) &&
        dir.width < full.width &&
        dir.height <= full.height &&
        (!scientific ||
          (scientificLayout(dir)?.display.kind === scientific.display.kind &&
            dir.samplesPerPixel === full.samplesPerPixel &&
            dir.sampleFormat === full.sampleFormat &&
            dir.bitsPerSample === full.bitsPerSample &&
            dir.photometric === full.photometric))),
  );
  const pyramid = { ...parsed, levels };
  if (isAssetAuthorizationCurrent(principal)) {
    if (parsedByUrl.size >= 4) {
      const oldest = parsedByUrl.keys().next().value;
      if (oldest !== undefined) parsedByUrl.delete(oldest);
    }
    parsedByUrl.set(cacheKey, pyramid);
  }
  return pyramid;
}

function tileExtent(dir: TiffTileDirectory, x: number, y: number) {
  if (
    !Number.isInteger(x) ||
    x < 0 ||
    x >= dir.tilesX ||
    !Number.isInteger(y) ||
    y < 0 ||
    y >= dir.tilesY
  )
    throw new Error("tiff_tile_missing");
  return {
    width: Math.min(dir.tileWidth, dir.width - x * dir.tileWidth),
    height: Math.min(dir.tileHeight, dir.height - y * dir.tileHeight),
    index: y * dir.tilesX + x,
  };
}

async function readLeaf(
  reader: HttpRangeReader,
  dir: TiffTileDirectory,
  index: number,
  signal: AbortSignal,
) {
  const offset = dir.tileOffsets[index];
  const byteCount = dir.tileByteCounts[index];
  if (offset == null || byteCount == null) throw new Error("tiff_tile_missing");
  const raw = await reader(offset, byteCount, signal);
  if (raw.byteLength !== byteCount) throw new Error("tiff_tile_range_size_mismatch");
  return raw;
}

async function readTileSamples(
  reader: HttpRangeReader,
  dir: TiffTileDirectory,
  index: number,
  littleEndian: boolean,
  signal: AbortSignal,
) {
  if (!validRawLayout(dir)) throw new Error("tiff_tile_layout_unsupported");
  const { tileWidth, tileHeight, samplesPerPixel, bitsPerSample, predictor, compression } = dir;
  const separated = dir.planar === 2;
  const planeCount = separated ? samplesPerPixel : 1;
  const components = separated ? 1 : samplesPerPixel;
  const sampleBytes = bitsPerSample / 8;
  const planeBytes = tileWidth * tileHeight * components * sampleBytes;
  if (planeBytes * planeCount > MAX_TILE_BYTES) throw new Error("tiff_tile_output_limit_exceeded");
  const planes: DataView[] = [];
  for (let plane = 0; plane < planeCount; plane += 1) {
    const raw = await readLeaf(reader, dir, index + plane * dir.tilesX * dir.tilesY, signal);
    let decoded: Uint8Array = raw;
    if (compression === 8 || compression === 32946) {
      decoded = await inflateDeflateBytes(raw, planeBytes);
    } else if (compression !== 1) {
      decoded = decompressTiffLeafTileBytes(raw, compression, planeBytes);
    }
    if (decoded.byteLength !== planeBytes) throw new Error("tiff_tile_output_size_mismatch");
    decoded = applyTiffPredictorDecode(
      decoded,
      tileWidth,
      tileHeight,
      components,
      bitsPerSample,
      predictor,
      littleEndian,
    );
    planes.push(new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength));
  }
  return (pixel: number, band: number) => {
    const view = planes[separated ? band : 0];
    const offset = (pixel * components + (separated ? 0 : band)) * sampleBytes;
    if (bitsPerSample === 8) return view.getUint8(offset);
    if (dir.sampleFormat === 3) return view.getFloat32(offset, littleEndian);
    if (dir.sampleFormat === 2) return view.getInt16(offset, littleEndian);
    return view.getUint16(offset, littleEndian);
  };
}

async function readOverview(
  reader: HttpRangeReader,
  pyramid: ParsedTiffPyramid,
  signal: AbortSignal,
): Promise<ClientTiffSamples | null> {
  const scientific = scientificLayout(pyramid.levels[0]);
  if (!scientific) return null;
  const scalar = scientific.display.kind === "scalar16";
  const dir = pyramid.levels.find((level) => {
    if (
      level.width > MAX_OVERVIEW_DIMENSION ||
      level.height > MAX_OVERVIEW_DIMENSION ||
      level.width * level.height * (scalar ? 2 : 4 * scientific.bandCount) > MAX_OVERVIEW_BYTES ||
      level.tileOffsets.length > MAX_OVERVIEW_TILES
    )
      return false;
    return level.tileByteCounts.reduce((total, bytes) => total + bytes, 0) <= MAX_RANGE_BYTES;
  });
  if (!dir) return null;
  const { width, height, tileWidth, tileHeight } = dir;
  const image: ClientTiffSamples = scalar
    ? { kind: "scalar16", width, height, data: new Uint16Array(width * height) }
    : {
        kind: "multiband",
        width,
        height,
        bands: Array.from({ length: scientific.bandCount }, () => new Float32Array(width * height)),
      };
  for (let ty = 0; ty < dir.tilesY; ty += 1) {
    for (let tx = 0; tx < dir.tilesX; tx += 1) {
      const extent = tileExtent(dir, tx, ty);
      const read = await readTileSamples(reader, dir, extent.index, pyramid.littleEndian, signal);
      for (let y = 0; y < extent.height; y += 1) {
        for (let x = 0; x < extent.width; x += 1) {
          const pixel = y * tileWidth + x;
          const dest = (ty * tileHeight + y) * width + tx * tileWidth + x;
          if (image.kind === "scalar16") {
            const value = read(pixel, 0);
            image.data[dest] = dir.photometric === 0 ? 65535 - value : value;
          } else {
            for (let band = 0; band < image.bands.length; band += 1)
              image.bands[band][dest] = read(pixel, band);
          }
        }
      }
    }
  }
  return image;
}

async function decodeTile(
  reader: HttpRangeReader,
  pyramid: ParsedTiffPyramid,
  level: number,
  x: number,
  y: number,
  display: ClientTiffDisplay | undefined,
  signal: AbortSignal,
) {
  const dir = pyramid.levels[level];
  if (!dir) throw new Error("tiff_level_not_found");
  const { width, height, index } = tileExtent(dir, x, y);
  if (dir.tileWidth * dir.tileHeight * 4 > MAX_TILE_BYTES)
    throw new Error("tiff_tile_dimensions_unsupported");
  if (bitmapCompression(dir.compression)) {
    const bytes = await readLeaf(reader, dir, index, signal);
    const type = dir.compression === 7 ? "image/jpeg" : "image/webp";
    const bitmap = await createImageBitmap(new Blob([bytes], { type }));
    if (bitmap.width === width && bitmap.height === height) return bitmap;
    try {
      if (bitmap.width < width || bitmap.height < height)
        throw new Error("tiff_tile_output_size_mismatch");
      return await createImageBitmap(bitmap, 0, 0, width, height);
    } finally {
      bitmap.close();
    }
  }

  const read = await readTileSamples(reader, dir, index, pyramid.littleEndian, signal);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const settings = display ?? scientificLayout(dir)?.display;
  const min = settings
    ? settings.kind === "scalar16"
      ? settings.windowCenter - settings.windowWidth / 2
      : settings.min
    : 0;
  const max = settings
    ? settings.kind === "scalar16"
      ? min + settings.windowWidth
      : settings.max
    : 255;
  const gain = 255 / Math.max(1e-6, max - min);
  const bandIndices =
    settings?.kind === "multiband"
      ? settings.rgbIndices
      : !settings && dir.photometric === 2 && dir.samplesPerPixel >= 3
        ? [0, 1, 2]
        : [0, 0, 0];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const input = y * dir.tileWidth + x;
      const output = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const value = read(input, bandIndices[channel]);
        const light =
          dir.photometric === 0 && settings?.kind !== "multiband"
            ? (settings ? 65535 : 255) - value
            : value;
        rgba[output + channel] = Math.round((light - min) * gain);
      }
      rgba[output + 3] = !settings && dir.alphaBand >= 0 ? read(input, dir.alphaBand) : 255;
    }
  }
  return createImageBitmap(new ImageData(rgba, width, height));
}

workerScope.onmessage = ({ data: req }) => {
  if (applyWorkerAssetAuthorizationMessage(req)) {
    return;
  }
  if (req.op === "cancel") {
    active.get(req.id)?.abort();
    return;
  }
  const controller = new AbortController();
  const { signal } = controller;
  active.set(req.id, controller);
  void (async () => {
    try {
      const principal = getAssetAuthorizationSnapshot();
      const cacheKey = `${principal.ownerKey}|${principal.sessionId}|${principal.authorizationGeneration}|${principal.rootHandleRevision}|${req.url}`;
      const reader = createHttpRangeReader(req.url, principal);
      const parsed = await readPyramid(cacheKey, principal, reader, signal);
      if (req.op === "probe") {
        const manifest = buildManifestFromTiffPyramid(parsed, req.sourceFingerprint);
        const scientific = scientificLayout(parsed.levels[0]);
        workerScope.postMessage({
          id: req.id,
          ok: true,
          op: "probe",
          probe: { manifest, scientific },
        });
      } else if (req.op === "readOverview") {
        const samples = await readOverview(reader, parsed, signal);
        const transfer = !samples
          ? []
          : samples.kind === "scalar16"
            ? [samples.data.buffer]
            : samples.bands.map((band) => band.buffer);
        if (!signal.aborted)
          workerScope.postMessage({ id: req.id, ok: true, op: "readOverview", samples }, transfer);
      } else {
        const bitmap = await decodeTile(
          reader,
          parsed,
          req.level,
          req.x,
          req.y,
          req.display,
          signal,
        );
        if (signal.aborted) bitmap.close();
        else
          workerScope.postMessage(
            {
              id: req.id,
              ok: true,
              op: "decodeTile",
              bitmap,
              width: bitmap.width,
              height: bitmap.height,
            },
            [bitmap],
          );
      }
    } catch (error) {
      if (!signal.aborted)
        workerScope.postMessage({
          id: req.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      active.delete(req.id);
    }
  })();
};
