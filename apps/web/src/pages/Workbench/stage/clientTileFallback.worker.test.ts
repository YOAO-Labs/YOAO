import { afterEach, describe, expect, it, vi } from "vitest";

function tiff(samples: number[], { bits = 8, bands = 1 } = {}) {
  const bytes = new Uint8Array(512);
  const view = new DataView(bytes.buffer);
  bytes.set([0x49, 0x49, 42, 0, 8]);
  const offset = 256;
  const entries = [
    [256, 3],
    [257, 2],
    [258, bits],
    [259, 1],
    [262, 1],
    [277, bands],
    [317, 2],
    [322, 4],
    [323, 3],
    [324, offset],
    [325, (samples.length * bits) / 8],
  ];
  view.setUint16(8, entries.length, true);
  entries.forEach(([tag, value], i) => {
    const pos = 10 + i * 12;
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, 4, true);
    view.setUint32(pos + 4, 1, true);
    view.setUint32(pos + 8, value, true);
  });
  samples.forEach((sample, i) => {
    if (bits === 16) view.setUint16(offset + i * 2, sample, true);
    else bytes[offset + i] = sample;
  });
  return bytes;
}

async function workerFor(bytes: Uint8Array, refusedRangeBody?: ReadableStream<Uint8Array>) {
  const wire = {
    onmessage: (_event: { data: Record<string, unknown> }) => {},
    postMessage: vi.fn(),
  };
  vi.stubGlobal("self", wire);
  vi.stubGlobal(
    "ImageData",
    class {
      constructor(
        public data: Uint8ClampedArray,
        public width: number,
        public height: number,
      ) {}
    },
  );
  vi.stubGlobal("createImageBitmap", async (image: ImageData) => image);
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init: RequestInit) => {
      if (refusedRangeBody) {
        return Promise.resolve({
          status: 200,
          headers: { get: () => String(4 * 1024 ** 3) },
          body: refusedRangeBody,
        });
      }
      const header = init.headers && "Range" in init.headers ? String(init.headers.Range) : null;
      const match = header?.match(/^bytes=(\d+)-(\d+)$/);
      if (!match) throw new Error(`Missing range: ${header}`);
      const range = bytes.slice(Number(match[1]), Number(match[2]) + 1);
      return Promise.resolve({
        status: 206,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(range);
            controller.close();
          },
        }),
      });
    }),
  );
  vi.resetModules();
  await import("./clientTileFallback.worker");
  return async (data: Record<string, unknown>) => {
    const response = await new Promise<Record<string, unknown>>((resolve) => {
      wire.postMessage.mockImplementationOnce(resolve);
      wire.onmessage({ data: { id: 1, url: "/fixture.tiff", ...data } });
    });
    if (!response.ok) throw new Error(String(response.error));
    return response;
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("client TIFF worker", () => {
  it("rejects a whole-file response for a large TIFF without reading its body", async () => {
    const cancel = vi.fn();
    const pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    const request = await workerFor(new Uint8Array(), body);
    await expect(request({ op: "probe", sourceFingerprint: "fixture" })).rejects.toThrow(
      "tiff_range_http_200",
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(pull).not.toHaveBeenCalled();
  });

  it("undoes predictor using the padded stride, then discards edge padding", async () => {
    const bytes = tiff([10, 3, 4, 82, 30, 5, 6, 71, 120, 1, 2, 3]);
    const request = await workerFor(bytes);
    const response = await request({ op: "decodeTile", level: 0, x: 0, y: 0 });
    expect(response).toMatchObject({ ok: true, width: 3, height: 2 });
    expect(response).toMatchObject({
      bitmap: {
        data: new Uint8ClampedArray([
          10, 10, 10, 255, 13, 13, 13, 255, 17, 17, 17, 255, 30, 30, 30, 255, 35, 35, 35, 255, 41,
          41, 41, 255,
        ]),
      },
    });
  });

  it("retains 16-bit sample differences in the GPU frame and windowed tile", async () => {
    const request = await workerFor(
      tiff([1024, 1, 2, 500, 512, 1, 2, 500, 700, 1, 1, 1], { bits: 16 }),
    );
    expect(await request({ op: "readOverview" })).toMatchObject({
      samples: {
        kind: "scalar16",
        width: 3,
        height: 2,
        data: new Uint16Array([1024, 1025, 1027, 512, 513, 515]),
      },
    });
    const display = { kind: "scalar16", windowCenter: 1025, windowWidth: 2 };
    expect(await request({ op: "decodeTile", level: 0, x: 0, y: 0, display })).toMatchObject({
      bitmap: {
        data: new Uint8ClampedArray([
          0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0,
          255,
        ]),
      },
    });
  });

  it("preserves all bands as numeric samples and remaps the selected RGB channels", async () => {
    const samples = [
      1024,
      1025,
      1026,
      1027,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      0,
      0,
      0,
      0,
      1027,
      1026,
      1025,
      1024,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...new Array<number>(16).fill(0),
    ];
    const request = await workerFor(tiff(samples, { bits: 16, bands: 4 }));
    expect(await request({ op: "readOverview" })).toMatchObject({
      samples: {
        kind: "multiband",
        bands: [
          new Float32Array([1024, 1025, 1026, 1027, 1027, 1027]),
          new Float32Array([1025, 1026, 1027, 1026, 1026, 1026]),
          new Float32Array([1026, 1027, 1028, 1025, 1025, 1025]),
          new Float32Array([1027, 1028, 1029, 1024, 1024, 1024]),
        ],
      },
    });
    const display = { kind: "multiband", rgbIndices: [3, 1, 0], min: 1024, max: 1027 };
    expect(await request({ op: "decodeTile", level: 0, x: 0, y: 0, display })).toMatchObject({
      bitmap: {
        data: new Uint8ClampedArray([
          255, 85, 0, 255, 255, 170, 85, 255, 255, 255, 170, 255, 0, 170, 255, 255, 0, 170, 255,
          255, 0, 170, 255, 255,
        ]),
      },
    });
  });
});
