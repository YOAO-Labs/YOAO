import {
  buildManifestFromTiffPyramid,
  inflateDeflateBytes,
  parseTiledTiffHeader,
  unpackTiffRawTileToRgba,
  type HttpRangeReader,
  type ParsedTiffPyramid,
} from "./clientTiffRangeParser";
import type { ImagePyramidManifestV1 } from "./imagePyramid";

type WorkerRequest =
  | { id: number; op: "probe"; url: string; sourceFingerprint: string }
  | { id: number; op: "decodeTile"; url: string; level: number; x: number; y: number }
  | { id: number; op: "evict"; url: string };

type WorkerResponse =
  | { id: number; ok: true; op: "probe"; manifest: ImagePyramidManifestV1 }
  | { id: number; ok: true; op: "decodeTile"; bitmap: ImageBitmap; width: number; height: number }
  | { id: number; ok: true; op: "ack" }
  | { id: number; ok: false; error: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
};

const MAX_TIFF_TILE_BYTES = 16 * 1024 * 1024;
const MAX_ENCODED_TIFF_TILE_BYTES = 2 * MAX_TIFF_TILE_BYTES;
const parsedByUrl = new Map<string, ParsedTiffPyramid>();

function createHttpRangeReader(url: string): HttpRangeReader {
  return async (offset, length, signal) => {
    const end = Math.max(offset, offset + length - 1);
    const res = await fetch(url, {
      headers: { Range: `bytes=${offset}-${end}` },
      signal,
    });
    if (res.status !== 206 && res.status !== 200) {
      throw new Error(`tiff_range_http_${res.status}`);
    }
    const buf = await res.arrayBuffer();
    if (res.status === 200) {
      return new Uint8Array(buf, offset, Math.min(length, Math.max(0, buf.byteLength - offset)));
    }
    return new Uint8Array(buf);
  };
}

async function decodeTiffTileToBitmap(
  url: string,
  parsed: ParsedTiffPyramid,
  level: number,
  x: number,
  y: number,
): Promise<{ bitmap: ImageBitmap; width: number; height: number }> {
  const dir = parsed.levels[level];
  if (!dir) throw new Error("tiff_level_not_found");
  const { tileWidth, tileHeight, samplesPerPixel, bitsPerSample, predictor, compression } = dir;
  const tilePixels = tileWidth * tileHeight;
  if (
    !Number.isSafeInteger(tileWidth) ||
    !Number.isSafeInteger(tileHeight) ||
    tileWidth <= 0 ||
    tileHeight <= 0 ||
    tilePixels * 4 > MAX_TIFF_TILE_BYTES
  ) {
    throw new Error("tiff_tile_dimensions_unsupported");
  }

  const isBitmap = compression === 7 || compression === 50001;
  const isDeflate = compression === 8 || compression === 32946;
  const isLeafCodec = compression === 5 || compression === 50000 || compression === 34926;
  if (!isBitmap && !isDeflate && !isLeafCodec && compression !== 1) {
    throw new Error(`tiff_unsupported_compression_${compression}`);
  }

  let expectedTileBytes: number | null = null;
  if (!isBitmap) {
    if (
      (bitsPerSample !== 8 && bitsPerSample !== 16) ||
      !Number.isInteger(samplesPerPixel) ||
      samplesPerPixel < 1 ||
      samplesPerPixel > 4 ||
      (predictor !== 1 && predictor !== 2 && predictor !== 3)
    ) {
      throw new Error("tiff_tile_layout_unsupported");
    }
    expectedTileBytes = tilePixels * samplesPerPixel * (bitsPerSample / 8);
    if (expectedTileBytes > MAX_TIFF_TILE_BYTES) throw new Error("tiff_tile_output_limit_exceeded");
  }

  if (
    !Number.isSafeInteger(x) ||
    x < 0 ||
    x >= dir.tilesX ||
    !Number.isSafeInteger(y) ||
    y < 0 ||
    y >= dir.tilesY
  ) {
    throw new Error("tiff_tile_missing");
  }
  const idx = y * dir.tilesX + x;
  const offset = dir.tileOffsets[idx];
  const byteCount = dir.tileByteCounts[idx];
  if (offset == null || byteCount == null || offset < 0 || byteCount <= 0) {
    throw new Error("tiff_tile_missing");
  }
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(byteCount) ||
    !Number.isSafeInteger(offset + byteCount) ||
    byteCount > MAX_ENCODED_TIFF_TILE_BYTES
  ) {
    throw new Error("tiff_tile_range_unsupported");
  }

  const reader = createHttpRangeReader(url);
  const rawBytes = await reader(offset, byteCount);
  if (rawBytes.byteLength !== byteCount) throw new Error("tiff_tile_range_size_mismatch");

  if (expectedTileBytes === null) {
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);
    const mime = compression === 7 ? "image/jpeg" : "image/webp";
    const bitmap = await createImageBitmap(new Blob([copy.buffer], { type: mime }));
    return { bitmap, width: bitmap.width, height: bitmap.height };
  }

  let unpackedBytes: Uint8Array;
  if (compression === 1) {
    unpackedBytes = rawBytes;
  } else if (isDeflate) {
    unpackedBytes = await inflateDeflateBytes(rawBytes);
  } else {
    const { decompressTiffLeafTileBytes } = await import("./tiffLeafCodecs");
    unpackedBytes = decompressTiffLeafTileBytes(rawBytes, compression, expectedTileBytes);
  }
  if (unpackedBytes.byteLength !== expectedTileBytes) {
    throw new Error("tiff_tile_output_size_mismatch");
  }

  if (predictor > 1) {
    const { applyTiffPredictorDecode } = await import("./tiffLeafCodecs");
    unpackedBytes = applyTiffPredictorDecode(
      unpackedBytes,
      tileWidth,
      tileHeight,
      samplesPerPixel,
      bitsPerSample,
      predictor,
      parsed.littleEndian,
    );
  }

  const rgba = unpackTiffRawTileToRgba(
    unpackedBytes,
    tileWidth,
    tileHeight,
    samplesPerPixel,
    bitsPerSample,
    parsed.littleEndian,
  );
  const clamped = new Uint8ClampedArray(rgba.byteLength);
  clamped.set(rgba);
  const imageData = new ImageData(clamped, tileWidth, tileHeight);
  const bitmap = await createImageBitmap(imageData);
  return { bitmap, width: tileWidth, height: tileHeight };
}

workerScope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  void (async () => {
    try {
      if (req.op === "evict") {
        parsedByUrl.delete(req.url);
        workerScope.postMessage({ id: req.id, ok: true, op: "ack" });
        return;
      }

      if (req.op === "probe") {
        const reader = createHttpRangeReader(req.url);
        const parsed = await parseTiledTiffHeader(reader);
        if (!parsed) {
          workerScope.postMessage({ id: req.id, ok: false, error: "not_tiled_tiff" });
          return;
        }
        parsedByUrl.set(req.url, parsed);
        const manifest = buildManifestFromTiffPyramid(parsed, req.sourceFingerprint);
        workerScope.postMessage({ id: req.id, ok: true, op: "probe", manifest });
        return;
      }

      let parsed = parsedByUrl.get(req.url);
      if (!parsed) {
        const reader = createHttpRangeReader(req.url);
        parsed = (await parseTiledTiffHeader(reader)) ?? undefined;
        if (!parsed) {
          workerScope.postMessage({ id: req.id, ok: false, error: "not_tiled_tiff" });
          return;
        }
        parsedByUrl.set(req.url, parsed);
      }

      const decoded = await decodeTiffTileToBitmap(req.url, parsed, req.level, req.x, req.y);
      workerScope.postMessage(
        {
          id: req.id,
          ok: true,
          op: "decodeTile",
          bitmap: decoded.bitmap,
          width: decoded.width,
          height: decoded.height,
        },
        [decoded.bitmap],
      );
    } catch (error) {
      workerScope.postMessage({
        id: req.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
};
