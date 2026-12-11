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
uniform sampler2D uCdfTex;
uniform sampler2D uToneLutTex;
uniform vec2 uCanvasSize;
uniform vec2 uTiles;
uniform int uClaheEnabled;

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
  vec4 px = texelFetch(uViewportTex, ivec2(x, int(uCanvasSize.y) - 1 - y), 0);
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
  outTable: Uint8Array,
): void {
  const tileW = proxyW / tilesX;
  const tileH = proxyH / tilesY;
  const hist = new Uint32Array(256);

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
  private readonly cdfTex: WebGLTexture;
  private readonly lutTex: WebGLTexture;
  private readonly stage2dCanvas: HTMLCanvasElement;
  private readonly stage2dCtx: CanvasRenderingContext2D;
  private readonly proxyCanvas: HTMLCanvasElement;
  private readonly proxyCtx: CanvasRenderingContext2D;
  private readonly cdfScratch = new Uint8Array(256 * 256);
  private lastLutKey = "";

  private readonly uViewportLoc: WebGLUniformLocation | null;
  private readonly uCdfLoc: WebGLUniformLocation | null;
  private readonly uLutLoc: WebGLUniformLocation | null;
  private readonly uCanvasSizeLoc: WebGLUniformLocation | null;
  private readonly uTilesLoc: WebGLUniformLocation | null;
  private readonly uClaheEnabledLoc: WebGLUniformLocation | null;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("webgl2-context-unavailable");
    this.gl = gl;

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
    const cdfTex = gl.createTexture();
    const lutTex = gl.createTexture();
    if (!vao || !viewportTex || !cdfTex || !lutTex) {
      throw new Error("webgl2-resource-alloc-failed");
    }
    this.vao = vao;
    this.viewportTex = viewportTex;
    this.cdfTex = cdfTex;
    this.lutTex = lutTex;

    for (const tex of [viewportTex, cdfTex, lutTex]) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    this.uViewportLoc = gl.getUniformLocation(program, "uViewportTex");
    this.uCdfLoc = gl.getUniformLocation(program, "uCdfTex");
    this.uLutLoc = gl.getUniformLocation(program, "uToneLutTex");
    this.uCanvasSizeLoc = gl.getUniformLocation(program, "uCanvasSize");
    this.uTilesLoc = gl.getUniformLocation(program, "uTiles");
    this.uClaheEnabledLoc = gl.getUniformLocation(program, "uClaheEnabled");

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
    if (this.stage2dCanvas.width !== physW || this.stage2dCanvas.height !== physH) {
      this.stage2dCanvas.width = physW;
      this.stage2dCanvas.height = physH;
    }

    const ctx = this.stage2dCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, physW, physH);
    ctx.imageSmoothingEnabled = smoothing;
    ctx.setTransform(
      viewport.scale * viewport.dpr,
      0,
      0,
      viewport.scale * viewport.dpr,
      viewport.panX * viewport.dpr,
      viewport.panY * viewport.dpr,
    );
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

    const tilesX = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesX)));
    const tilesY = Math.max(2, Math.min(16, Math.round(enhanceParams.clahe.tilesY)));

    try {
      if (enhanceParams.clahe.enabled) {
        this.proxyCtx.clearRect(0, 0, PROXY_DIM, PROXY_DIM);
        this.proxyCtx.drawImage(this.stage2dCanvas, 0, 0, PROXY_DIM, PROXY_DIM);
        const proxyData = this.proxyCtx.getImageData(0, 0, PROXY_DIM, PROXY_DIM).data;
        const totalTiles = tilesX * tilesY;
        buildClippedCdfTable(
          proxyData,
          PROXY_DIM,
          PROXY_DIM,
          tilesX,
          tilesY,
          enhanceParams.clahe.clipLimit,
          this.cdfScratch,
        );
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.cdfTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.R8,
          256,
          totalTiles,
          0,
          gl.RED,
          gl.UNSIGNED_BYTE,
          this.cdfScratch.subarray(0, totalTiles * 256),
        );
      }

      const lutKey = `${enhanceParams.brightness}:${enhanceParams.contrast}:${enhanceParams.gamma}:${enhanceParams.invert}`;
      if (lutKey !== this.lastLutKey) {
        this.lastLutKey = lutKey;
        const lut = buildToneLut(enhanceParams);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 1, 0, gl.RED, gl.UNSIGNED_BYTE, lut);
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.viewportTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.stage2dCanvas);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

      gl.viewport(0, 0, physW, physH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);
      gl.uniform1i(this.uViewportLoc, 0);
      gl.uniform1i(this.uCdfLoc, 1);
      gl.uniform1i(this.uLutLoc, 2);
      gl.uniform2f(this.uCanvasSizeLoc, physW, physH);
      gl.uniform2f(this.uTilesLoc, tilesX, tilesY);
      gl.uniform1i(this.uClaheEnabledLoc, enhanceParams.clahe.enabled ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteTexture(this.viewportTex);
    gl.deleteTexture(this.cdfTex);
    gl.deleteTexture(this.lutTex);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
    this.stage2dCanvas.width = 0;
    this.stage2dCanvas.height = 0;
  }
}
