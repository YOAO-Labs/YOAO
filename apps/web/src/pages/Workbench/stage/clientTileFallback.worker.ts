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
  const idx = y * dir.tilesX + x;
  const offset = dir.tileOffsets[idx];
  const byteCount = dir.tileByteCounts[idx];
  if (offset == null || byteCount == null || byteCount <= 0) {
    throw new Error("tiff_tile_missing");
  }

  const reader = createHttpRangeReader(url);
  const rawBytes = await reader(offset, byteCount);

  if (dir.compression === 7 || dir.compression === 50001) {
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);
    const mime = dir.compression === 7 ? "image/jpeg" : "image/webp";
    const bitmap = await createImageBitmap(new Blob([copy.buffer], { type: mime }));
    return { bitmap, width: bitmap.width, height: bitmap.height };
  }

  let unpackedBytes: Uint8Array;
  if (dir.compression === 1) {
    unpackedBytes = rawBytes;
  } else if (dir.compression === 8 || dir.compression === 32946) {
    unpackedBytes = await inflateDeflateBytes(rawBytes);
  } else if (dir.compression === 5 || dir.compression === 50000 || dir.compression === 34926) {
    const { decompressTiffLeafTileBytes } = await import("./tiffLeafCodecs");
    const expectedTileBytes =
      dir.tileWidth * dir.tileHeight * dir.samplesPerPixel * Math.max(1, dir.bitsPerSample >>> 3);
    unpackedBytes = decompressTiffLeafTileBytes(
      rawBytes,
      dir.compression,
      Math.max(4096, expectedTileBytes * 2),
    );
  } else {
    throw new Error(`tiff_unsupported_compression_${dir.compression}`);
  }

  if (dir.predictor > 1) {
    const { applyTiffPredictorDecode } = await import("./tiffLeafCodecs");
    unpackedBytes = applyTiffPredictorDecode(
      unpackedBytes,
      dir.tileWidth,
      dir.tileHeight,
      dir.samplesPerPixel,
      dir.bitsPerSample,
      dir.predictor,
      parsed.littleEndian,
    );
  }

  const rgba = unpackTiffRawTileToRgba(
    unpackedBytes,
    dir.tileWidth,
    dir.tileHeight,
    dir.samplesPerPixel,
    dir.bitsPerSample,
    parsed.littleEndian,
  );
  const clamped = new Uint8ClampedArray(rgba.byteLength);
  clamped.set(rgba);
  const imageData = new ImageData(clamped, dir.tileWidth, dir.tileHeight);
  const bitmap = await createImageBitmap(imageData);
  return { bitmap, width: dir.tileWidth, height: dir.tileHeight };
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
