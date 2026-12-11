import { GPU_SHADER_STAGE, GPU_TEXTURE_USAGE } from "./schemas";

export const EXTERNAL_VIDEO_BLIT_WGSL = `
@group(0) @binding(0) var extSampler: sampler;
@group(0) @binding(1) var extTex: texture_external;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsExternalBlit(@builtin(vertex_index) vid: u32) -> VsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let c = corners[vid];
  var out: VsOut;
  out.pos = vec4<f32>(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0);
  out.uv = c;
  return out;
}

@fragment
fn fsExternalBlit(in: VsOut) -> @location(0) vec4<f32> {
  return textureSampleBaseClampToEdge(extTex, extSampler, in.uv);
}
`;

export type ExternalVideoSource = HTMLVideoElement | VideoFrame;

export interface VideoExternalBlitStats {
  ingestedFrames: number;
  closedVideoFrames: number;
  importFailures: number;
}

export function isVideoFrameInstance(value: unknown): value is VideoFrame {
  return typeof globalThis.VideoFrame === "function" && value instanceof globalThis.VideoFrame;
}

export function closeVideoFrameDeterministically(frame: VideoFrame | null | undefined): boolean {
  if (!frame) return false;
  try {
    frame.close();
    return true;
  } catch {
    return false;
  }
}

export function isHtmlVideoReadyForExternalImport(video: HTMLVideoElement): boolean {
  return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
}

export class VideoExternalTextureBlitter {
  private readonly device: GPUDevice;
  private readonly sampler: GPUSampler;
  private readonly bgl: GPUBindGroupLayout;
  private readonly pipeline: GPURenderPipeline;
  private stats: VideoExternalBlitStats = {
    ingestedFrames: 0,
    closedVideoFrames: 0,
    importFailures: 0,
  };

  constructor(device: GPUDevice) {
    this.device = device;
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const mod = device.createShaderModule({ code: EXTERNAL_VIDEO_BLIT_WGSL });
    this.bgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, externalTexture: {} },
      ],
    });
    this.pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.bgl] }),
      vertex: { module: mod, entryPoint: "vsExternalBlit" },
      fragment: {
        module: mod,
        entryPoint: "fsExternalBlit",
        targets: [{ format: "rgba8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
  }

  getStats(): VideoExternalBlitStats {
    return { ...this.stats };
  }

  encodeBlitPass(
    encoder: GPUCommandEncoder,
    source: ExternalVideoSource,
    targetView: GPUTextureView,
  ): boolean {
    if (typeof this.device.importExternalTexture !== "function") {
      this.stats.importFailures += 1;
      return false;
    }
    try {
      const extTexture = this.device.importExternalTexture({ source });
      const bg = this.device.createBindGroup({
        layout: this.bgl,
        entries: [
          { binding: 0, resource: this.sampler },
          { binding: 1, resource: extTexture },
        ],
      });
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: targetView,
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, bg);
      pass.draw(6);
      pass.end();
      this.stats.ingestedFrames += 1;
      return true;
    } catch {
      this.stats.importFailures += 1;
      return false;
    }
  }

  ingestToTextureAndSubmit(options: {
    source: ExternalVideoSource;
    targetTexture: GPUTexture;
    closeSourceAfterSubmit?: boolean;
  }): boolean {
    const shouldClose = options.closeSourceAfterSubmit ?? isVideoFrameInstance(options.source);
    try {
      const enc = this.device.createCommandEncoder();
      const ok = this.encodeBlitPass(enc, options.source, options.targetTexture.createView());
      if (!ok) return false;
      this.device.queue.submit([enc.finish()]);
      return true;
    } finally {
      if (shouldClose && isVideoFrameInstance(options.source)) {
        if (closeVideoFrameDeterministically(options.source)) {
          this.stats.closedVideoFrames += 1;
        }
      }
    }
  }

  allocateTargetTexture(width: number, height: number): GPUTexture {
    return this.device.createTexture({
      label: "workbench-gpu-video-external-target",
      size: [Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height))],
      format: "rgba8unorm",
      usage:
        GPU_TEXTURE_USAGE.RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE.TEXTURE_BINDING |
        GPU_TEXTURE_USAGE.COPY_SRC,
    });
  }
}
