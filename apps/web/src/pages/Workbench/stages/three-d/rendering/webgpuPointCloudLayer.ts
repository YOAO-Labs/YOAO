import * as THREE from "three";
import { ClippingGroup, PointsNodeMaterial } from "three/webgpu";
import type Node from "three/src/nodes/core/Node.js";
import {
  instancedBufferAttribute,
  instancedDynamicBufferAttribute,
  mix,
  uniform,
  vec3,
} from "three/tsl";

import { NEUTRAL_ADJUST, type ColorAdjust } from "../geometry/colorize";

import {
  createCameraColorAdjustUniforms,
  createCameraTextureColorNode,
  type GpuCameraTextureSample,
} from "./cameraTextureColorNode";

const SELECTION_ATTRIBUTE = "pointSelection";

export interface WebGpuPointCloudLayer {
  object: THREE.Object3D;
  updatePointData(positions: Float32Array, colors: Float32Array): boolean;
  updateColors(colors: Float32Array): void;
  setPointCount(count: number): void;
  setPointSize(size: number): void;
  setSizeAttenuation(enabled: boolean): void;
  setClippingPlanes(planes: THREE.Plane[]): void;
  setSelection(indices: readonly number[] | null, pointIndexStride: number): void;
  setCameraColorization(samples: readonly GpuCameraTextureSample[] | null): void;
  setColorAdjust(adjust: ColorAdjust): void;
  getAllocatedBufferBytes(): number;
  dispose(): void;
}

interface WebGpuPointCloudLayerOptions {
  pointSize: number;
  sizeAttenuation: boolean;
  color?: THREE.ColorRepresentation;
  opacity?: number;
  depthWrite?: boolean;
  selection?: boolean;
  clipping?: boolean;
  spreadPointBudget?: boolean;
}

function ensureInstancedAttribute(
  geometry: THREE.BufferGeometry,
  name: string,
): THREE.InstancedBufferAttribute {
  const existing = geometry.getAttribute(name);
  if (existing instanceof THREE.InstancedBufferAttribute) return existing;
  const attribute = new THREE.InstancedBufferAttribute(
    existing.array,
    existing.itemSize,
    existing.normalized,
    1,
  );
  if (existing instanceof THREE.BufferAttribute) attribute.setUsage(existing.usage);
  geometry.setAttribute(name, attribute);
  return attribute;
}

function ensureSelectionAttribute(geometry: THREE.BufferGeometry, count: number) {
  const existing = geometry.getAttribute(SELECTION_ATTRIBUTE) as
    | THREE.InstancedBufferAttribute
    | undefined;
  if (existing && existing.count === count) return existing;
  const attribute = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
  attribute.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute(SELECTION_ATTRIBUTE, attribute);
  return attribute;
}

function dynamicInstancedAttribute(pointCapacity: number, itemSize: number) {
  const attribute = new THREE.InstancedBufferAttribute(
    new Float32Array(pointCapacity * itemSize),
    itemSize,
  );
  attribute.setUsage(THREE.DynamicDrawUsage);
  return attribute;
}

export function createWebGpuPointCloudLayer(
  geometry: THREE.BufferGeometry,
  options: WebGpuPointCloudLayerOptions,
): WebGpuPointCloudLayer {
  const position = ensureInstancedAttribute(geometry, "position");
  const sourceColorAttribute = geometry.getAttribute("color");
  const colorAttribute = sourceColorAttribute
    ? ensureInstancedAttribute(geometry, "color")
    : undefined;
  const selectionAttribute = options.selection
    ? ensureSelectionAttribute(geometry, position.count)
    : null;

  const drawSlot = options.spreadPointBudget ? new Uint32Array(position.count) : null;
  const drawPosition = drawSlot ? dynamicInstancedAttribute(position.count, 3) : position;
  const drawColor =
    drawSlot && colorAttribute ? dynamicInstancedAttribute(position.count, 3) : colorAttribute;
  let pointCount = Number.isFinite(geometry.drawRange.count)
    ? Math.min(position.count, geometry.drawRange.count)
    : position.count;
  let interleaved = false;
  let hasActiveSelection = false;

  const markUpdated = (attribute: THREE.BufferAttribute, length: number) => {
    attribute.clearUpdateRanges();
    attribute.addUpdateRange(0, length);
    attribute.needsUpdate = true;
  };
  const copyColorsToDraw = (colors: Float32Array) => {
    if (!drawColor) return;
    const output = drawColor.array as Float32Array;
    if (drawSlot && interleaved) {
      for (let index = 0; index < pointCount; index += 1) {
        const from = index * 3;
        const to = drawSlot[index] * 3;
        output[to] = colors[from];
        output[to + 1] = colors[from + 1];
        output[to + 2] = colors[from + 2];
      }
    } else if (output.buffer !== colors.buffer || output.byteOffset !== colors.byteOffset) {
      output.set(colors);
    }
    markUpdated(drawColor, colors.length);
  };
  const updateColors = (colors: Float32Array) => {
    if (!colorAttribute || !drawColor || colors.length !== pointCount * 3) return;
    const source = colorAttribute.array;
    if (source.buffer !== colors.buffer || source.byteOffset !== colors.byteOffset) {
      source.set(colors);
    }
    markUpdated(colorAttribute, colors.length);
    if (drawSlot) {
      copyColorsToDraw(colors);
    }
  };

  const interleaveDrawOrder = () => {
    if (!drawSlot || pointCount === 0) return;
    const source = position.array;
    const output = drawPosition.array;
    let slot = 0;
    for (let stride = 2 ** Math.floor(Math.log2(pointCount)); stride >= 1; stride /= 2) {
      for (let index = stride - 1; index < pointCount; index += stride * 2) {
        const from = index * 3;
        const to = slot * 3;
        drawSlot[index] = slot++;
        output[to] = source[from];
        output[to + 1] = source[from + 1];
        output[to + 2] = source[from + 2];
      }
    }
    markUpdated(drawPosition, pointCount * 3);
  };

  const ensureInterleaved = () => {
    if (!drawSlot || interleaved || pointCount === 0) return;
    interleaveDrawOrder();
    interleaved = true;
    if (colorAttribute?.array instanceof Float32Array) {
      copyColorsToDraw(colorAttribute.array.subarray(0, pointCount * 3));
    }
    if (selectionAttribute && hasActiveSelection) {
      const values = selectionAttribute.array as Float32Array;
      const linear = values.slice(0, pointCount);
      values.fill(0, 0, pointCount);
      for (let index = 0; index < pointCount; index += 1) {
        if (linear[index] !== 0) values[drawSlot[index]] = linear[index];
      }
      markUpdated(selectionAttribute, pointCount);
    }
  };

  if (drawSlot && pointCount > 0) {
    (drawPosition.array as Float32Array).set(
      (position.array as Float32Array).subarray(0, pointCount * 3),
    );
    markUpdated(drawPosition, pointCount * 3);
    if (colorAttribute?.array instanceof Float32Array) {
      copyColorsToDraw(colorAttribute.array.subarray(0, pointCount * 3));
    }
  }

  const sizeNode = uniform(options.pointSize);
  const material = new PointsNodeMaterial({
    size: options.pointSize,
    sizeAttenuation: options.sizeAttenuation,
    transparent: (options.opacity ?? 1) < 1,
    opacity: options.opacity ?? 1,
    depthWrite: options.depthWrite ?? true,
  });
  const positionNode = instancedBufferAttribute(drawPosition) as unknown as Node<"vec3">;
  material.positionNode = positionNode;
  material.sizeNode = sizeNode;
  const baseCustomProgramCacheKey = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () =>
    `${baseCustomProgramCacheKey()}:att=${material.sizeAttenuation ? 1 : 0}`;

  let baseColorNode: Node<"vec3">;
  let selectionNode: Node<"float"> | null = null;
  if (drawColor) {
    baseColorNode = instancedDynamicBufferAttribute(drawColor) as unknown as Node<"vec3">;
    selectionNode = selectionAttribute
      ? (instancedDynamicBufferAttribute(selectionAttribute) as unknown as Node<"float">)
      : null;
  } else {
    const color = new THREE.Color(options.color ?? 0xffffff);
    material.color.copy(color);
    baseColorNode = vec3(color.r, color.g, color.b) as unknown as Node<"vec3">;
  }
  const adjustUniforms = createCameraColorAdjustUniforms(NEUTRAL_ADJUST);
  const applySelection = (source: Node<"vec3">) =>
    selectionNode
      ? (mix(source, vec3(1, 0.12, 0.12), selectionNode) as unknown as Node<"vec3">)
      : source;
  const cameraColorNode = createCameraTextureColorNode(positionNode, baseColorNode, adjustUniforms);
  material.colorNode = applySelection(cameraColorNode.node);

  const sprite = new THREE.Sprite(material as unknown as THREE.SpriteMaterial);
  sprite.count = pointCount;
  sprite.frustumCulled = false;
  const clippingGroup = options.clipping ? new ClippingGroup() : null;
  if (clippingGroup) clippingGroup.add(sprite);

  return {
    object: clippingGroup ?? sprite,
    updatePointData(positions, colors) {
      const nextPointCount = positions.length / 3;
      if (
        !Number.isInteger(nextPointCount) ||
        nextPointCount > position.count ||
        !colorAttribute ||
        colors.length !== positions.length
      ) {
        return false;
      }
      position.array.set(positions);
      markUpdated(position, positions.length);
      if (selectionAttribute && hasActiveSelection) {
        const clearedCount = Math.max(pointCount, nextPointCount);
        selectionAttribute.array.fill(0, 0, clearedCount);
        markUpdated(selectionAttribute, clearedCount);
        hasActiveSelection = false;
      }
      pointCount = nextPointCount;
      interleaved = false;
      if (drawSlot) {
        (drawPosition.array as Float32Array).set(positions);
        markUpdated(drawPosition, positions.length);
      }
      updateColors(colors);
      sprite.count = pointCount;
      geometry.setDrawRange(0, pointCount);
      return true;
    },
    updateColors,
    setPointCount(count) {
      const clamped = Math.max(0, Math.min(pointCount, Math.floor(count)));
      if (drawSlot && clamped > 0 && clamped < pointCount) {
        ensureInterleaved();
      }
      sprite.count = clamped;
    },
    setPointSize(size) {
      sizeNode.value = size;
      material.size = size;
    },
    setSizeAttenuation(enabled) {
      if (material.sizeAttenuation === enabled) return;
      material.sizeAttenuation = enabled;
      material.needsUpdate = true;
    },
    setClippingPlanes(planes) {
      if (clippingGroup) {
        clippingGroup.clippingPlanes = planes;
      } else {
        material.clippingPlanes = planes;
        material.needsUpdate = true;
      }
    },
    setSelection(indices, pointIndexStride) {
      if (!selectionAttribute) return;
      const nextEmpty = !indices || indices.length === 0;
      if (nextEmpty && !hasActiveSelection) return;
      const values = selectionAttribute.array as Float32Array;
      values.fill(0, 0, pointCount);
      if (!nextEmpty && pointIndexStride > 0) {
        for (let k = 0; k < indices.length; k += 1) {
          const raw = indices[k];
          if (raw % pointIndexStride !== 0) continue;
          const idx = raw / pointIndexStride;
          if (idx >= 0 && idx < pointCount) {
            values[drawSlot && interleaved ? drawSlot[idx] : idx] = 1;
          }
        }
      }
      hasActiveSelection = !nextEmpty;
      markUpdated(selectionAttribute, pointCount);
    },
    setCameraColorization(samples) {
      cameraColorNode.update(samples);
    },
    setColorAdjust(adjust) {
      adjustUniforms.update(adjust);
    },
    getAllocatedBufferBytes() {
      return (
        drawPosition.array.byteLength +
        (drawColor?.array.byteLength ?? 0) +
        (selectionAttribute?.array.byteLength ?? 0)
      );
    },
    dispose() {
      cameraColorNode.dispose();
      material.dispose();
    },
  };
}
