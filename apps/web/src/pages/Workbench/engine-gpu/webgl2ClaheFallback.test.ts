import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import { flipAndUnpremultiplyWebGlRgba, WebGl2ClaheFallbackRenderer } from "./webgl2ClaheFallback";

function createFakeWebGl2Context(canvas: HTMLCanvasElement) {
  let nextTex = 1;
  const gl = {
    canvas,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    MAX_TEXTURE_SIZE: 0x0d33,
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE3: 0x84c3,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    RGBA: 0x1908,
    R8: 0x8229,
    RED: 0x1903,
    UNSIGNED_BYTE: 0x1401,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 0x0004,
    isContextLost: vi.fn(() => false),
    getParameter: vi.fn((p: number) => (p === 0x0d33 ? 8192 : 0)),
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ""),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ""),
    deleteProgram: vi.fn(),
    createVertexArray: vi.fn(() => ({})),
    bindVertexArray: vi.fn(),
    deleteVertexArray: vi.fn(),
    createTexture: vi.fn(() => ({ id: nextTex++ })),
    bindTexture: vi.fn(),
    deleteTexture: vi.fn(),
    texParameteri: vi.fn(),
    getUniformLocation: vi.fn((_p: unknown, name: string) => ({ name })),
    useProgram: vi.fn(),
    activeTexture: vi.fn(),
    pixelStorei: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    viewport: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform2f: vi.fn(),
    drawArrays: vi.fn(),
    readPixels: vi.fn(),
  };
  return gl;
}

function installCanvasMocks() {
  const ctx2dList: Array<{
    canvas: HTMLCanvasElement;
    drawImage: ReturnType<typeof vi.fn>;
    getImageData: ReturnType<typeof vi.fn>;
  }> = [];
  let glMock: ReturnType<typeof createFakeWebGl2Context> | null = null;
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    type: string,
  ) {
    if (type === "webgl2") {
      glMock = createFakeWebGl2Context(this);
      return glMock as unknown as WebGL2RenderingContext;
    }
    if (type === "2d") {
      const ctx = {
        canvas: this,
        imageSmoothingEnabled: true,
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: vi.fn(() => ({
          data: new Uint8ClampedArray(256 * 256 * 4).fill(180),
        })),
      };
      ctx2dList.push(ctx);
      return ctx as unknown as CanvasRenderingContext2D;
    }
    return origGetContext.call(this, type as never);
  } as never);

  return {
    getGl: () => {
      if (!glMock) throw new Error("missing-gl");
      return glMock;
    },
    ctx2dList,
  };
}

const baseEnhance = resolveMediaEnhanceFullParams("", {
  ...DEFAULT_MEDIA_ENHANCE_ADVANCED,
  gamma: 1.4,
  clahe: { enabled: true, clipLimit: 2.5, tilesX: 4, tilesY: 4 },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WebGl2ClaheFallbackRenderer", () => {
  it("uploads an immutable ImageBitmap once across pans and caches CLAHE CDF on tone tweaks", () => {
    const { getGl, ctx2dList } = installCanvasMocks();
    vi.stubGlobal(
      "ImageBitmap",
      class {
        width = 1920;
        height = 1080;
      },
    );
    const canvas = document.createElement("canvas");
    const renderer = new WebGl2ClaheFallbackRenderer(canvas);
    const gl = getGl();
    const stageCtx = ctx2dList[0];
    const proxyCtx = ctx2dList[1];
    const bitmap = new ImageBitmap();

    const frame = {
      viewport: { canvasWidth: 1280, canvasHeight: 720, dpr: 1, panX: 0, panY: 0, scale: 0.5 },
      baseImage: bitmap,
      imageWidth: 1920,
      imageHeight: 1080,
      tiles: [],
      smoothing: true,
      enhanceParams: baseEnhance,
    };

    expect(renderer.renderFrame(frame)).toBe(true);
    expect(stageCtx.drawImage).not.toHaveBeenCalled();
    expect(gl.pixelStorei).not.toHaveBeenCalledWith(gl.UNPACK_FLIP_Y_WEBGL, 1);

    const sourceUploads = () =>
      gl.texImage2D.mock.calls.filter((call) => call[5] === bitmap).length +
      gl.texSubImage2D.mock.calls.filter((call) => call[6] === bitmap).length;
    expect(sourceUploads()).toBe(1);
    expect(proxyCtx.getImageData).toHaveBeenCalledTimes(1);

    expect(
      renderer.renderFrame({
        ...frame,
        enhanceParams: { ...baseEnhance, gamma: 1.8 },
      }),
    ).toBe(true);
    expect(sourceUploads()).toBe(1);
    expect(proxyCtx.getImageData).toHaveBeenCalledTimes(1);
    expect(
      gl.texSubImage2D.mock.calls.filter((call) => call[4] === 256 && call[5] === 1).length,
    ).toBe(1);

    expect(
      renderer.renderFrame({
        ...frame,
        viewport: { ...frame.viewport, panX: 40 },
      }),
    ).toBe(true);
    expect(sourceUploads()).toBe(1);
    expect(proxyCtx.getImageData).toHaveBeenCalledTimes(2);
    expect(
      gl.texSubImage2D.mock.calls.filter((call) => call[4] === 256 && call[5] === 16).length,
    ).toBe(1);

    renderer.dispose();
    expect(gl.deleteTexture).toHaveBeenCalledTimes(gl.createTexture.mock.calls.length);
  });

  it("uses fast-path texImage2D without alpha premultiply for video, texSubImage2D for dynamic canvas, and falls back for tiles", () => {
    const { getGl, ctx2dList } = installCanvasMocks();
    const canvas = document.createElement("canvas");
    const renderer = new WebGl2ClaheFallbackRenderer(canvas);
    const gl = getGl();
    const stageCtx = ctx2dList[0];

    const video = document.createElement("video");
    Object.defineProperties(video, {
      videoWidth: { value: 3840 },
      videoHeight: { value: 2160 },
    });

    const noClahe = {
      ...baseEnhance,
      clahe: { ...baseEnhance.clahe, enabled: false },
    };
    const frame = {
      viewport: { canvasWidth: 1280, canvasHeight: 720, dpr: 1, panX: 0, panY: 0, scale: 1 / 3 },
      baseImage: video,
      imageWidth: 3840,
      imageHeight: 2160,
      tiles: [],
      smoothing: true,
      enhanceParams: noClahe,
    };

    expect(renderer.renderFrame(frame)).toBe(true);
    expect(renderer.renderFrame(frame)).toBe(true);
    expect(stageCtx.drawImage).not.toHaveBeenCalled();
    expect(gl.texImage2D.mock.calls.filter((call) => call[5] === video)).toHaveLength(2);
    expect(gl.texSubImage2D.mock.calls.filter((call) => call[6] === video)).toHaveLength(0);
    expect(gl.pixelStorei).not.toHaveBeenCalledWith(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);

    const dynamicCanvas = document.createElement("canvas");
    dynamicCanvas.width = 640;
    dynamicCanvas.height = 360;
    const canvasFrame = {
      ...frame,
      baseImage: dynamicCanvas,
      imageWidth: 640,
      imageHeight: 360,
    };
    expect(renderer.renderFrame(canvasFrame)).toBe(true);
    expect(renderer.renderFrame(canvasFrame)).toBe(true);
    expect(gl.texImage2D.mock.calls.filter((call) => call[5] === dynamicCanvas)).toHaveLength(1);
    expect(gl.texSubImage2D.mock.calls.filter((call) => call[6] === dynamicCanvas)).toHaveLength(1);

    const tileCanvas = document.createElement("canvas");
    tileCanvas.width = 512;
    tileCanvas.height = 512;
    expect(
      renderer.renderFrame({
        ...frame,
        tiles: [
          {
            key: "t0",
            image: tileCanvas as unknown as ImageBitmap,
            decodedWidth: 512,
            decodedHeight: 512,
            crop: { x: 0, y: 0, width: 512, height: 512 },
            world: { x: 0, y: 0, width: 512, height: 512 },
          },
        ],
      }),
    ).toBe(true);
    expect(stageCtx.drawImage).toHaveBeenCalled();
    renderer.dispose();
  });

  it("invalidates cached CLAHE CDF when a new source is uploaded while CLAHE is disabled", () => {
    const { ctx2dList } = installCanvasMocks();
    vi.stubGlobal(
      "ImageBitmap",
      class {
        width = 1920;
        height = 1080;
      },
    );
    const canvas = document.createElement("canvas");
    const renderer = new WebGl2ClaheFallbackRenderer(canvas);
    const proxyCtx = ctx2dList[1];
    const bitmapA = new ImageBitmap();
    const bitmapB = new ImageBitmap();
    const viewport = { canvasWidth: 1280, canvasHeight: 720, dpr: 1, panX: 0, panY: 0, scale: 0.5 };
    const claheOff = { ...baseEnhance, clahe: { ...baseEnhance.clahe, enabled: false } };

    expect(
      renderer.renderFrame({
        viewport,
        baseImage: bitmapA,
        imageWidth: 1920,
        imageHeight: 1080,
        tiles: [],
        smoothing: true,
        enhanceParams: baseEnhance,
      }),
    ).toBe(true);
    expect(proxyCtx.getImageData).toHaveBeenCalledTimes(1);

    expect(
      renderer.renderFrame({
        viewport,
        baseImage: bitmapB,
        imageWidth: 1920,
        imageHeight: 1080,
        tiles: [],
        smoothing: true,
        enhanceParams: claheOff,
      }),
    ).toBe(true);
    expect(proxyCtx.getImageData).toHaveBeenCalledTimes(1);

    expect(
      renderer.renderFrame({
        viewport,
        baseImage: bitmapB,
        imageWidth: 1920,
        imageHeight: 1080,
        tiles: [],
        smoothing: true,
        enhanceParams: baseEnhance,
      }),
    ).toBe(true);
    expect(proxyCtx.getImageData).toHaveBeenCalledTimes(2);

    renderer.dispose();
  });

  it("flips Y-axis and unpremultiplies premultiplied WebGL RGBA in renderAndReadbackRgba", () => {
    const { getGl } = installCanvasMocks();
    const canvas = document.createElement("canvas");
    const renderer = new WebGl2ClaheFallbackRenderer(canvas);
    const gl = getGl();

    gl.readPixels.mockImplementation(
      (
        _x: number,
        _y: number,
        _w: number,
        _h: number,
        _format: number,
        _type: number,
        pixels: Uint8Array,
      ) => {
        pixels.set([100, 50, 25, 128, 0, 0, 0, 0, 10, 20, 30, 255, 64, 32, 16, 128]);
      },
    );

    const frame = {
      viewport: { canvasWidth: 2, canvasHeight: 2, dpr: 1, panX: 0, panY: 0, scale: 1 },
      baseImage: null,
      imageWidth: 2,
      imageHeight: 2,
      tiles: [],
      smoothing: false,
      enhanceParams: { ...baseEnhance, clahe: { ...baseEnhance.clahe, enabled: false } },
    };

    const rgba = renderer.renderAndReadbackRgba(frame);
    expect(rgba).toBeInstanceOf(Uint8ClampedArray);
    expect(Array.from(rgba ?? [])).toEqual([
      10, 20, 30, 255, 128, 64, 32, 128, 199, 100, 50, 128, 0, 0, 0, 0,
    ]);
    expect(gl.readPixels).toHaveBeenCalledWith(
      0,
      0,
      2,
      2,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      expect.any(Uint8Array),
    );

    gl.isContextLost.mockReturnValue(true);
    expect(renderer.renderAndReadbackRgba(frame)).toBeNull();

    const direct = flipAndUnpremultiplyWebGlRgba(
      new Uint8Array([200, 100, 50, 128, 255, 255, 255, 255]),
      1,
      2,
    );
    expect(Array.from(direct)).toEqual([255, 255, 255, 255, 255, 199, 100, 128]);
    renderer.dispose();
  });
});
