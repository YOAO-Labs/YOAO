import { waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const { read, write, decode } = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  decode: vi.fn(),
}));
vi.mock("@/api/originals", () => ({ originalOwnerKey: () => "actor" }));
vi.mock("@/utils/opfsBinaryCache", () => ({ readOpfsBinary: read, writeOpfsBinary: write }));

const tile = {
  url: "/fixture.tiff",
  sourceFingerprint: "fixture",
  level: 0,
  x: 1,
  y: 1,
  width: 2,
  height: 3,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

async function withWorker() {
  const raster = { width: 2, height: 3, close: vi.fn() };
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (message: { data: unknown }) => void;
      postMessage(request: { id?: number; type?: string }) {
        if (request.type === "yoao:asset-auth-sync" || request.type === "yoao:asset-auth-revoke") {
          return;
        }
        decode(request);
        this.onmessage?.({ data: { ...request, op: "decodeTile", ok: true, bitmap: raster } });
      }
    },
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {
          drawImage: (bitmap: typeof raster) => {
            expect([this.width, this.height]).toEqual([bitmap.width, bitmap.height]);
          },
        };
      }
      convertToBlob() {
        return { arrayBuffer: async () => new Uint8Array([7]).buffer };
      }
    },
  );
  return (await import("./clientTileFallback")).decodeClientTiffTile;
}

it("ignores old padded cache entries and persists only validated edge dimensions", async () => {
  const oldKey = "actor|client-tiff|fixture|0/1/1";
  const padded = { width: 4, height: 4, close: vi.fn() };
  read.mockImplementation(async (_store: string, key: string) =>
    key === oldKey ? new Uint8Array([1]) : null,
  );
  vi.stubGlobal("createImageBitmap", async () => padded);
  const decodeTile = await withWorker();
  const result = await decodeTile(tile);
  expect(result).toMatchObject({ width: 2, height: 3 });
  expect(decode).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(write).toHaveBeenCalledWith(
      "image-tiles-v1",
      "actor|client-tiff-v2|fixture|0/1/1",
      new Uint8Array([7]),
    ),
  );
  result?.release();
});

it("does not reuse or persist quantized tiles when the scientific display can change", async () => {
  const decodeTile = await withWorker();
  const display = { kind: "scalar16", windowCenter: 1025, windowWidth: 2 } as const;
  const result = await decodeTile({ ...tile, display });
  expect(result).toMatchObject({ width: 2, height: 3 });
  expect(decode).toHaveBeenCalledWith(expect.objectContaining({ display }));
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  result?.release();
});
