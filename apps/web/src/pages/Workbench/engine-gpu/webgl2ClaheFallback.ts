import { buildToneLut, type MediaEnhanceFullParams } from "../stage/shared/mediaImageEnhancer";
import type { GpuTileDrawEntry, GpuViewportTransform } from "./schemas";

const PROXY_DIM = 256;

const VERTEX_SHADER_300 = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2(3.0, -1.0),
  vec2(-1.0, 3.0)
);
void main() {
  gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_300 = `#version 300 es
precision highp float;
uniform sampler2D uViewportTex;
uniform sampler2D uSourceTex;
uniform sampler2D uCdfTex;
uniform sampler2D uToneLutTex;
uniform vec2 uCanvasSize;
uniform vec2 uTiles;
uniform int uClaheEnabled;
uniform int uDirectSource;
uniform vec2 uPanPx;
uniform float uScalePx;
uniform vec2 uImageSize;

out vec4 fragColor;

float fetchCdf(int tileIndex, int luma) {
  return texelFetch(uCdfTex, ivec2(luma, tileIndex), 0).r * 255.0;
}

float fetchLut(int idx) {
  return texelFetch(uToneLutTex, ivec2(clamp(idx, 0, 255), 0), 0).r;
}

void main() {
  int x = int(gl_FragCoord.x);
  int y = int(uCanvasSize.y) - 1 - int(gl_FragCoord.y);
  if (x < 0 || y < 0 || x >= int(uCanvasSize.x) || y >= int(uCanvasSize.y)) {
    fragColor = vec4(0.0);
    return;
  }
  vec4 px;
  if (uDirectSource != 0) {
    vec2 canvasPx = vec2(float(x) + 0.5, float(y) + 0.5);
    vec2 uv = (canvasPx - uPanPx) / (uScalePx * uImageSize);
    if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) {
      fragColor = vec4(0.0);
      return;
    }
    px = texture(uSourceTex, uv);
  } else {
    px = texelFetch(uViewportTex, ivec2(x, y), 0);
  }
  if (px.a <= 0.0) {
    fragColor = vec4(0.0);
    return;
  }
  vec3 unpremult = clamp(px.rgb / max(px.a, 1e-5), 0.0, 1.0);
  int r = int(floor(unpremult.r * 255.0 + 0.5));
  int g = int(floor(unpremult.g * 255.0 + 0.5));
  int b = int(floor(unpremult.b * 255.0 + 0.5));

  if (uClaheEnabled == 0 || uCanvasSize.x < 4.0 || uCanvasSize.y < 4.0) {
    vec3 mapped = vec3(fetchLut(r), fetchLut(g), fetchLut(b));
    fragColor = vec4(mapped * px.a, px.a);
    return;
  }

  int tilesX = int(uTiles.x);
  int tilesY = int(uTiles.y);
  float tileW = uCanvasSize.x / uTiles.x;
  float tileH = uCanvasSize.y / uTiles.y;
  float fy = (float(y) + 0.5) / tileH - 0.5;
  float fx = (float(x) + 0.5) / tileW - 0.5;

  int ty0 = clamp(int(floor(fy)), 0, tilesY - 1);
  int ty1 = min(tilesY - 1, ty0 + 1);
  float wy = (ty0 == ty1) ? 0.0 : clamp(fy - float(ty0), 0.0, 1.0);

  int tx0 = clamp(int(floor(fx)), 0, tilesX - 1);
  int tx1 = min(tilesX - 1, tx0 + 1);
  float wx = (tx0 == tx1) ? 0.0 : clamp(fx - float(tx0), 0.0, 1.0);

  int luma = min(255, (77 * r + 150 * g + 29 * b) >> 8);
  float c00 = fetchCdf(ty0 * tilesX + tx0, luma);
  float c10 = fetchCdf(ty0 * tilesX + tx1, luma);
  float c01 = fetchCdf(ty1 * tilesX + tx0, luma);
  float c11 = fetchCdf(ty1 * tilesX + tx1, luma);
  float top = c00 + (c10 - c00) * wx;
  float bottom = c01 + (c11 - c01) * wx;
  float targetLuma = top + (bottom - top) * wy;

  float nr;
  float ng;
  float nb;
  if (luma <= 1) {
    float delta = targetLuma - float(luma);
    nr = clamp(float(r) + delta, 0.0, 255.0);
    ng = clamp(float(g) + delta, 0.0, 255.0);
    nb = clamp(float(b) + delta, 0.0, 255.0);
  } else {
    float ratio = clamp(targetLuma / float(luma), 0.25, 3.5);
    nr = clamp(float(r) * ratio, 0.0, 255.0);
    ng = clamp(float(g) * ratio, 0.0, 255.0);
    nb = clamp(float(b) * ratio, 0.0, 255.0);
  }

  vec3 outRgb = vec3(
    fetchLut(int(floor(nr + 0.5))),
    fetchLut(int(floor(ng + 0.5))),
    fetchLut(int(floor(nb + 0.5)))
  );
  fragColor = vec4(outRgb * px.a, px.a);
}
`;

interface DirectSourceInfo {
  readonly source: TexImageSource;
  readonly width: number;
  readonly height: number;
  readonly immutable: boolean;
  readonly isVideo: boolean;
  readonly identityKey: string;
}

function resolveDirectSourceInfo(source: CanvasImageSource): DirectSourceInfo | null {
  if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) {
    if (source.videoWidth <= 0 || source.videoHeight <= 0) return null;
    return {
      source,
      width: source.videoWidth,
      height: source.videoHeight,
      immutable: false,
      isVideo: true,
      identityKey: "",
    };
  }
  if (typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement) {
    const width = source.naturalWidth || source.width;
    const height = source.naturalHeight || source.height;
    if (width <= 0 || height <= 0) return null;
    return {
      source,
      width,
      height,
      immutable: source.complete && source.naturalWidth > 0 && source.naturalHeight > 0,
      isVideo: false,
      identityKey: source.currentSrc || source.src || "",
    };
  }
  if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) {
    if (source.width <= 0 || source.height <= 0) return null;
    return {
      source,
      width: source.width,
      height: source.height,
      immutable: true,
      isVideo: false,
      identityKey: "",
    };
  }
  if (typeof VideoFrame !== "undefined" && source instanceof VideoFrame) {
    const width = source.displayWidth || source.codedWidth;
    const height = source.displayHeight || source.codedHeight;
    if (width <= 0 || height <= 0) return null;
    return {
      source,
      width,
      height,
      immutable: true,
      isVideo: true,
      identityKey: "",
    };
  }
  if (typeof HTMLCanvasElement !== "undefined" && source instanceof HTMLCanvasElement) {
    if (source.width <= 0 || source.height <= 0) return null;
    return {
      source,
      width: source.width,
      height: source.height,
      immutable: false,
      isVideo: false,
      identityKey: "",
    };
  }
  if (typeof OffscreenCanvas !== "undefined" && source instanceof OffscreenCanvas) {
    if (source.width <= 0 || source.height <= 0) return null;
    return {
      source,
      width: source.width,
      height: source.height,
      immutable: false,
      isVideo: false,
      identityKey: "",
    };
  }
  return null;
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("webgl2-shader-alloc-failed");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || "compile-error";
    gl.deleteShader(shader);
    throw new Error(`webgl2-shader-compile-failed: ${info}`);
  }
  return shader;
}

function buildClippedCdfTable(
  proxyRgba: Uint8ClampedArray,
  proxyW: number,
  proxyH: number,
  tilesX: number,
  tilesY: number,
  clipLimit: number,
  hist: Uint32Array,
  outTable: Uint8Array,
): void {
  const tileW = proxyW / tilesX;
  const tileH = proxyH / tilesY;

  for (let ty = 0; ty < tilesY; ty += 1) {
    const y0 = Math.floor(ty * tileH);
    const y1 = Math.min(proxyH, Math.ceil((ty + 1) * tileH));
    for (let tx = 0; tx < tilesX; tx += 1) {
      const x0 = Math.floor(tx * tileW);
      const x1 = Math.min(proxyW, Math.ceil((tx + 1) * tileW));
      hist.fill(0);
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        let idx = (y * proxyW + x0) * 4;
        for (let x = x0; x < x1; x += 1, idx += 4) {
          if (proxyRgba[idx + 3] === 0) continue;
          const luma =
            (77 * proxyRgba[idx] + 150 * proxyRgba[idx + 1] + 29 * proxyRgba[idx + 2]) >> 8;
          hist[luma] += 1;
          count += 1;
        }
      }
      const rowOffset = (ty * tilesX + tx) * 256;
      if (count <= 0) {
        for (let i = 0; i < 256; i += 1) outTable[rowOffset + i] = i;
        continue;
      }
      const limit = Math.max(1, Math.floor((clipLimit * count) / 256));
      let excess = 0;
      for (let i = 0; i < 256; i += 1) {
        if (hist[i] > limit) {
          excess += hist[i] - limit;
          hist[i] = limit;
        }
      }
      const baseInc = Math.floor(excess / 256);
      const rem = excess - baseInc * 256;
      let running = 0;
      for (let i = 0; i < 256; i += 1) {
        running += hist[i] + baseInc + (i < rem ? 1 : 0);
        outTable[rowOffset + i] = Math.min(255, Math.round((running * 255) / count));
      }
    }
  }
}

export function flipAndUnpremultiplyWebGlRgba(
  raw: Uint8Array,
  width: number,
  height: number,
): Uint8ClampedArray {
  const rowBytes = width * 4;
  const out = new Uint8ClampedArray(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const srcRow = (height - 1 - y) * rowBytes;
    const dstRow = y * rowBytes;
    for (let x = 0; x < rowBytes; x += 4) {
      const a = raw[srcRow + x + 3];
      if (a === 0) {
        out[dstRow + x] = 0;
        out[dstRow + x + 1] = 0;
        out[dstRow + x + 2] = 0;
        out[dstRow + x + 3] = 0;
      } else if (a === 255) {
        out[dstRow + x] = raw[srcRow + x];
        out[dstRow + x + 1] = raw[srcRow + x + 1];
        out[dstRow + x + 2] = raw[srcRow + x + 2];
        out[dstRow + x + 3] = 255;
      } else {
        out[dstRow + x] = Math.min(255, Math.round((raw[srcRow + x] * 255) / a));
        out[dstRow + x + 1] = Math.min(255, Math.round((raw[srcRow + x + 1] * 255) / a));
        out[dstRow + x + 2] = Math.min(255, Math.round((raw[srcRow + x + 2] * 255) / a));
        out[dstRow + x + 3] = a;
      }
    }
  }
  return out;
}

export interface WebGl2MediaFallbackFrame {
  readonly viewport: GpuViewportTransform;
  readonly baseImage: CanvasImageSource | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly tiles: readonly GpuTileDrawEntry[];
  readonly smoothing: boolean;
  readonly enhanceParams: MediaEnhanceFullParams;
}

export class WebGl2ClaheFallbackRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly viewportTex: WebGLTexture;
  private readonly sourceTex: WebGLTexture;
  private readonly cdfTex: WebGLTexture;
  private readonly lutTex: WebGLTexture;
  private readonly stage2dCanvas: HTMLCanvasElement;
  private readonly stage2dCtx: CanvasRenderingContext2D;
  private readonly proxyCanvas: HTMLCanvasElement;
  private readonly proxyCtx: CanvasRenderingContext2D;
  private readonly histScratch = new Uint32Array(256);
  private readonly cdfScratch = new Uint8Array(256 * 256);
  private readonly maxTextureSize: number;

  private lutReady = false;
  private lastLutBrightness = Number.NaN;
  private lastLutContrast = Number.NaN;
  private lastLutGamma = Number.NaN;
  private lastLutInvert = false;

  private viewportTexW = 0;
  private viewportTexH = 0;
  private sourceTexW = 0;
  private sourceTexH = 0;
  private sourceTexSmoothing: boolean | null = null;
  private uploadedSource: CanvasImageSource | null = null;
  private uploadedSourceKey = "";
  private cdfTexRows = 0;
  private cdfValid = false;
  private cdfPhysW = 0;
  private cdfPhysH = 0;
  private cdfPanPxX = Number.NaN;
  private cdfPanPxY = Number.NaN;
  private cdfScalePx = Number.NaN;
  private cdfImageW = 0;
  private cdfImageH = 0;
  private cdfTilesX = 0;
  private cdfTilesY = 0;
  private cdfClipLimit = Number.NaN;

  private readonly uViewportLoc: WebGLUniformLocation | null;
  private readonly uSourceLoc: WebGLUniformLocation | null;
  private readonly uCdfLoc: WebGLUniformLocation | null;
  private readonly uLutLoc: WebGLUniformLocation | null;
  private readonly uCanvasSizeLoc: WebGLUniformLocation | null;
  private readonly uTilesLoc: WebGLUniformLocation | null;
  private readonly uClaheEnabledLoc: WebGLUniformLocation | null;
  private readonly uDirectSourceLoc: WebGLUniformLocation | null;
  private readonly uPanPxLoc: WebGLUniformLocation | null;
  private readonly uScalePxLoc: WebGLUniformLocation | null;
  private readonly uImageSizeLoc: WebGLUniformLocation | null;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("webgl2-context-unavailable");
    this.gl = gl;
    this.maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_300);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_300);
    const program = gl.createProgram();
    if (!program) throw new Error("webgl2-program-alloc-failed");
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(program) || "link-error";
      gl.deleteProgram(program);
      throw new Error(`webgl2-program-link-failed: ${info}`);
    }
    this.program = program;

    const vao = gl.createVertexArray();
    const viewportTex = gl.createTexture();
    const sourceTex = gl.createTexture();
    const cdfTex = gl.createTexture();
    const lutTex = gl.createTexture();
    if (!vao || !viewportTex || !sourceTex || !cdfTex || !lutTex) {
      throw new Error("webgl2-resource-alloc-failed");
    }
    this.vao = vao;
    this.viewportTex = viewportTex;
    this.sourceTex = sourceTex;
    this.cdfTex = cdfTex;
    this.lutTex = lutTex;

    for (const tex of [viewportTex, sourceTex, cdfTex, lutTex]) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    this.uViewportLoc = gl.getUniformLocation(program, "uViewportTex");
    this.uSourceLoc = gl.getUniformLocation(program, "uSourceTex");
    this.uCdfLoc = gl.getUniformLocation(program, "uCdfTex");
    this.uLutLoc = gl.getUniformLocation(program, "uToneLutTex");
    this.uCanvasSizeLoc = gl.getUniformLocation(program, "uCanvasSize");
    this.uTilesLoc = gl.getUniformLocation(program, "uTiles");
    this.uClaheEnabledLoc = gl.getUniformLocation(program, "uClaheEnabled");
    this.uDirectSourceLoc = gl.getUniformLocation(program, "uDirectSource");
    this.uPanPxLoc = gl.getUniformLocation(program, "uPanPx");
    this.uScalePxLoc = gl.getUniformLocation(program, "uScalePx");
    this.uImageSizeLoc = gl.getUniformLocation(program, "uImageSize");

    gl.useProgram(program);
    gl.uniform1i(this.uViewportLoc, 0);
    gl.uniform1i(this.uCdfLoc, 1);
    gl.uniform1i(this.uLutLoc, 2);
    gl.uniform1i(this.uSourceLoc, 3);

    this.stage2dCanvas = document.createElement("canvas");
    const stageCtx = this.stage2dCanvas.getContext("2d");
    this.proxyCanvas = document.createElement("canvas");
    this.proxyCanvas.width = PROXY_DIM;
    this.proxyCanvas.height = PROXY_DIM;
    const proxyCtx = this.proxyCanvas.getContext("2d", { willReadFrequently: true });
    if (!stageCtx || !proxyCtx) throw new Error("webgl2-helper-2d-unavailable");
    this.stage2dCtx = stageCtx;
    this.proxyCtx = proxyCtx;
  }

  renderFrame(frame: WebGl2MediaFallbackFrame): boolean {
    const { viewport, baseImage, imageWidth, imageHeight, tiles, smoothing, enhanceParams } = frame;
    const physW = Math.max(1, Math.round(viewport.canvasWidth * viewport.dpr));
    const physH = Math.max(1, Math.round(viewport.canvasHeight * viewport.dpr));
    const gl = this.gl;
    if (gl.isContextLost()) return false;

    if (gl.canvas.width !== physW || gl.canvas.height !== physH) {
      gl.canvas.width = physW;
      gl.canvas.height = physH;
    }

    const scalePx = viewport.scale * viewport.dpr;
    const panPxX = viewport.panX * viewport.dpr;
    const panPxY = viewport.panY * viewport.dpr;
    const sourceInfo =
      tiles.length === 0 && baseImage && imageWidth > 0 && imageHeight > 0 && scalePx > 0
        ? resolveDirectSourceInfo(baseImage)
        : null;
    const useDirectSource =
      sourceInfo !== null &&
      sourceInfo.width <= this.maxTextureSize &&
      sourceInfo.height <= this.maxTextureSize;

    const tilesX = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesX)));
    const tilesY = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesY)));

    try {
      let sourceReused = false;
      if (useDirectSource && baseImage) {
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
        if (this.sourceTexSmoothing !== smoothing) {
          const filter = smoothing ? gl.LINEAR : gl.NEAREST;
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
          this.sourceTexSmoothing = smoothing;
        }
        sourceReused =
          sourceInfo.immutable &&
          this.uploadedSource === baseImage &&
          this.uploadedSourceKey === sourceInfo.identityKey &&
          this.sourceTexW === sourceInfo.width &&
          this.sourceTexH === sourceInfo.height;
        if (!sourceReused) {
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, sourceInfo.isVideo ? 0 : 1);
          if (
            !sourceInfo.isVideo &&
            this.sourceTexW === sourceInfo.width &&
            this.sourceTexH === sourceInfo.height
          ) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceInfo.source);
          } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceInfo.source);
            this.sourceTexW = sourceInfo.width;
            this.sourceTexH = sourceInfo.height;
          }
          if (!sourceInfo.isVideo) {
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
          }
          this.uploadedSource = sourceInfo.immutable ? baseImage : null;
          this.uploadedSourceKey = sourceInfo.immutable ? sourceInfo.identityKey : "";
          this.cdfValid = false;
        }
      } else {
        this.uploadedSource = null;
        this.uploadedSourceKey = "";
        this.cdfValid = false;
        if (this.stage2dCanvas.width !== physW || this.stage2dCanvas.height !== physH) {
          this.stage2dCanvas.width = physW;
          this.stage2dCanvas.height = physH;
        }
        const ctx = this.stage2dCtx;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, physW, physH);
        ctx.imageSmoothingEnabled = smoothing;
        ctx.setTransform(scalePx, 0, 0, scalePx, panPxX, panPxY);
        if (baseImage) {
          ctx.drawImage(baseImage, 0, 0, imageWidth, imageHeight);
        }
        for (const tile of tiles) {
          ctx.drawImage(
            tile.image,
            tile.crop.x,
            tile.crop.y,
            tile.crop.width,
            tile.crop.height,
            tile.world.x,
            tile.world.y,
            tile.world.width,
            tile.world.height,
          );
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.viewportTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
        if (this.viewportTexW === physW && this.viewportTexH === physH) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.stage2dCanvas);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.stage2dCanvas);
          this.viewportTexW = physW;
          this.viewportTexH = physH;
        }
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      }

      if (enhanceParams.clahe.enabled) {
        const canReuseCdf =
          useDirectSource &&
          sourceReused &&
          this.cdfValid &&
          this.cdfPhysW === physW &&
          this.cdfPhysH === physH &&
          this.cdfPanPxX === panPxX &&
          this.cdfPanPxY === panPxY &&
          this.cdfScalePx === scalePx &&
          this.cdfImageW === imageWidth &&
          this.cdfImageH === imageHeight &&
          this.cdfTilesX === tilesX &&
          this.cdfTilesY === tilesY &&
          this.cdfClipLimit === enhanceParams.clahe.clipLimit;

        if (!canReuseCdf) {
          const proxyCtx = this.proxyCtx;
          proxyCtx.setTransform(1, 0, 0, 1, 0, 0);
          proxyCtx.clearRect(0, 0, PROXY_DIM, PROXY_DIM);
          if (useDirectSource && baseImage) {
            proxyCtx.imageSmoothingEnabled = smoothing;
            const sx = PROXY_DIM / physW;
            const sy = PROXY_DIM / physH;
            proxyCtx.setTransform(scalePx * sx, 0, 0, scalePx * sy, panPxX * sx, panPxY * sy);
            proxyCtx.drawImage(baseImage, 0, 0, imageWidth, imageHeight);
          } else {
            proxyCtx.drawImage(this.stage2dCanvas, 0, 0, PROXY_DIM, PROXY_DIM);
          }
          const proxyData = proxyCtx.getImageData(0, 0, PROXY_DIM, PROXY_DIM).data;
          const totalTiles = tilesX * tilesY;
          buildClippedCdfTable(
            proxyData,
            PROXY_DIM,
            PROXY_DIM,
            tilesX,
            tilesY,
            enhanceParams.clahe.clipLimit,
            this.histScratch,
            this.cdfScratch,
          );
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, this.cdfTex);
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          const cdfView = this.cdfScratch.subarray(0, totalTiles * 256);
          if (this.cdfTexRows === totalTiles) {
            gl.texSubImage2D(
              gl.TEXTURE_2D,
              0,
              0,
              0,
              256,
              totalTiles,
              gl.RED,
              gl.UNSIGNED_BYTE,
              cdfView,
            );
          } else {
            gl.texImage2D(
              gl.TEXTURE_2D,
              0,
              gl.R8,
              256,
              totalTiles,
              0,
              gl.RED,
              gl.UNSIGNED_BYTE,
              cdfView,
            );
            this.cdfTexRows = totalTiles;
          }
          this.cdfValid = useDirectSource && Boolean(sourceInfo?.immutable);
          this.cdfPhysW = physW;
          this.cdfPhysH = physH;
          this.cdfPanPxX = panPxX;
          this.cdfPanPxY = panPxY;
          this.cdfScalePx = scalePx;
          this.cdfImageW = imageWidth;
          this.cdfImageH = imageHeight;
          this.cdfTilesX = tilesX;
          this.cdfTilesY = tilesY;
          this.cdfClipLimit = enhanceParams.clahe.clipLimit;
        }
      }

      if (
        !this.lutReady ||
        this.lastLutBrightness !== enhanceParams.brightness ||
        this.lastLutContrast !== enhanceParams.contrast ||
        this.lastLutGamma !== enhanceParams.gamma ||
        this.lastLutInvert !== enhanceParams.invert
      ) {
        const lut = buildToneLut(enhanceParams);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        if (this.lutReady) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RED, gl.UNSIGNED_BYTE, lut);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 1, 0, gl.RED, gl.UNSIGNED_BYTE, lut);
          this.lutReady = true;
        }
        this.lastLutBrightness = enhanceParams.brightness;
        this.lastLutContrast = enhanceParams.contrast;
        this.lastLutGamma = enhanceParams.gamma;
        this.lastLutInvert = enhanceParams.invert;
      }

      gl.viewport(0, 0, physW, physH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);
      gl.uniform2f(this.uCanvasSizeLoc, physW, physH);
      gl.uniform2f(this.uTilesLoc, tilesX, tilesY);
      gl.uniform1i(this.uClaheEnabledLoc, enhanceParams.clahe.enabled ? 1 : 0);
      gl.uniform1i(this.uDirectSourceLoc, useDirectSource ? 1 : 0);
      if (useDirectSource) {
        gl.uniform2f(this.uPanPxLoc, panPxX, panPxY);
        gl.uniform1f(this.uScalePxLoc, scalePx);
        gl.uniform2f(this.uImageSizeLoc, imageWidth, imageHeight);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return true;
    } catch {
      this.uploadedSource = null;
      this.uploadedSourceKey = "";
      this.cdfValid = false;
      return false;
    }
  }

  renderAndReadbackRgba(frame: WebGl2MediaFallbackFrame): Uint8ClampedArray | null {
    if (!this.renderFrame(frame)) return null;
    const physW = Math.max(1, Math.round(frame.viewport.canvasWidth * frame.viewport.dpr));
    const physH = Math.max(1, Math.round(frame.viewport.canvasHeight * frame.viewport.dpr));
    const gl = this.gl;
    if (gl.isContextLost()) return null;
    const raw = new Uint8Array(physW * physH * 4);
    gl.readPixels(0, 0, physW, physH, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    return flipAndUnpremultiplyWebGlRgba(raw, physW, physH);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteTexture(this.viewportTex);
    gl.deleteTexture(this.sourceTex);
    gl.deleteTexture(this.cdfTex);
    gl.deleteTexture(this.lutTex);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
    this.uploadedSource = null;
    this.stage2dCanvas.width = 0;
    this.stage2dCanvas.height = 0;
    this.proxyCanvas.width = 0;
    this.proxyCanvas.height = 0;
  }
}
