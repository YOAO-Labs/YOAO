import type { SensorCalibration } from "@/types";

import { colorizePoints, type CameraSample } from "./colorize";
import { buildDepthRaster, buildGpuDepthRaster } from "./depthmap";
import { decodePointCloudFrame } from "./pointcloudFrame";
import type { PointCloudFormat } from "./pointcloudDecoders";
import { processNeighborFramesSync, type NeighborProcessRequest } from "./neighborProcess";
import type { LidarAxisConvention } from "./axisConvention";
import type { PointCloudWorkerFailure } from "./pointCloudComputeSession";

type PointcloudWorkerRequest =
  | {
      reqId: number;
      kind: "decode_pcd";
      buffer: ArrayBuffer;
      convention: LidarAxisConvention;
      decimateThreshold: number;
      format?: PointCloudFormat;
      binLayout?: string | null;
    }
  | {
      reqId: number;
      kind: "colorize";
      positions: Float32Array;
      baseColors: Float32Array | null;
      samples: CameraSample[];
    }
  | {
      reqId: number;
      kind: "build_depth_rasters";
      positions: Float32Array;
      cameras: Array<{ calib: SensorCalibration; width: number; height: number }>;
    }
  | {
      reqId: number;
      kind: "process_neighbor_points";
      request: NeighborProcessRequest;
    };

type WorkerScope = {
  onmessage: ((event: MessageEvent<PointcloudWorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

const ctx = self as unknown as WorkerScope;

ctx.onmessage = (event: MessageEvent<PointcloudWorkerRequest>) => {
  const message = event.data;
  try {
    if (message.kind === "decode_pcd") {
      const frame = decodePointCloudFrame(
        message.buffer,
        message.convention,
        message.decimateThreshold,
        message.format ?? "pcd",
        message.binLayout ?? null,
      );
      const transfer: Transferable[] = [frame.positions.buffer, frame.heightColors.buffer];
      if (frame.intensities) transfer.push(frame.intensities.buffer);
      if (frame.nativeRgb) transfer.push(frame.nativeRgb.buffer);
      ctx.postMessage({ reqId: message.reqId, ok: true, kind: message.kind, frame }, transfer);
      return;
    }
    if (message.kind === "build_depth_rasters") {
      const rasters = message.cameras.map((camera) =>
        buildGpuDepthRaster(message.positions, camera.calib, camera.width, camera.height),
      );
      ctx.postMessage({ reqId: message.reqId, ok: true, kind: message.kind, rasters }, [
        ...rasters.map((raster) => raster.depth.buffer),
      ]);
      return;
    }
    if (message.kind === "process_neighbor_points") {
      const result = processNeighborFramesSync(message.request);
      const transfer: Transferable[] = [];
      const seen = new Set<ArrayBufferLike>();
      for (const frame of result.frames) {
        if (!seen.has(frame.positions.buffer)) {
          seen.add(frame.positions.buffer);
          transfer.push(frame.positions.buffer);
        }
      }
      ctx.postMessage({ reqId: message.reqId, ok: true, kind: message.kind, result }, transfer);
      return;
    }
    const rasters = message.samples.map((sample) =>
      buildDepthRaster(message.positions, sample.calib, sample.width, sample.height),
    );
    const colors = colorizePoints(message.positions, message.baseColors, message.samples, rasters);
    ctx.postMessage({ reqId: message.reqId, ok: true, kind: message.kind, colors }, [
      colors.buffer,
    ]);
  } catch (error) {
    ctx.postMessage({
      reqId: message.reqId,
      ok: false,
      kind: message.kind,
      error: error instanceof Error ? error.message : String(error),
    } satisfies PointCloudWorkerFailure);
  }
};
