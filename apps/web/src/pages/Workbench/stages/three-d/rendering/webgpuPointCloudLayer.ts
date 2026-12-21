import * as THREE from "three";
import { ClippingGroup, PointsNodeMaterial, StorageBufferAttribute } from "three/webgpu";
import type Node from "three/src/nodes/core/Node.js";
import {
  instanceIndex,
  instancedBufferAttribute,
  instancedDynamicBufferAttribute,
  mix,
  select,
  storage,
  uniform,
  varying,
  vec3,
} from "three/tsl";

import {
  attachSharedPointBufferToThreeAttribute,
  detachSharedPointBufferFromThreeAttribute,
  getThreeAttributeGpuBuffer,
  getThreeWebGpuBackend,
  type SharedPointPositionBuffer,
} from "../../../engine-gpu/sharedPointPositionBuffer";
import { NEUTRAL_ADJUST, type ColorAdjust } from "../geometry/colorize";
import {
  createIdentityDrawSlotMapping,
  createInterleavedDrawSlotMapping,
  fillInterleavedDrawSlotMapping,
  type PointDrawSlotMapping,
} from "../pointCloudIdentity";

import {
  createCameraColorAdjustUniforms,
  createCameraTextureColorNode,
  type GpuCameraTextureSample,
} from "./cameraTextureColorNode";
import type { PointCloudRenderer } from "./pointCloudRenderer";

const SELECTION_ATTRIBUTE = "pointSelection";

export interface WebGpuPointCloudSharedBinding {
  readonly renderer: PointCloudRenderer;
  readonly sharedPositions: SharedPointPositionBuffer;
}

export interface WebGpuPointCloudLayer {
  object: THREE.Object3D;
  updatePointData(positions: Float32Array, colors: Float32Array): boolean;
  updateGpuDirectPointCount(count: number): boolean;
  updateColors(colors: Float32Array): void;
  setPointCount(count: number): void;
  setPointSize(size: number): void;
  setSizeAttenuation(enabled: boolean): void;
  setClippingPlanes(planes: THREE.Plane[]): void;
  setSelection(indices: readonly number[] | null, pointIndexStride: number): void;
  setCameraColorization(samples: readonly GpuCameraTextureSample[] | null): void;
  setColorAdjust(adjust: ColorAdjust): void;
  getDrawSlotMapping(): PointDrawSlotMapping;
  getSharedPositionBuffer(): GPUBuffer | null;
  getSharedColorBuffer(): GPUBuffer | null;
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
  pointCapacity?: number;
  initialPointCount?: number;
  sharedPositions?: WebGpuPointCloudSharedBinding | null;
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
  const sharedBinding = options.sharedPositions ?? null;
  const initialSharedSnapshot = sharedBinding?.sharedPositions.getSnapshot() ?? null;
  const useSharedPositions = Boolean(
    sharedBinding &&
    initialSharedSnapshot &&
    getThreeWebGpuBackend(sharedBinding.renderer) !== null,
  );
  const useSharedColors = Boolean(
    useSharedPositions &&
    initialSharedSnapshot?.colorBuffer &&
    initialSharedSnapshot.hasDirectColors,
  );

  const hasPositionAttr = Boolean(geometry.getAttribute("position"));
  const position =
    !useSharedPositions || hasPositionAttr ? ensureInstancedAttribute(geometry, "position") : null;
  const pointCapacity = Math.max(
    0,
    options.pointCapacity ??
      (position ? position.count : (initialSharedSnapshot?.capacityPoints ?? 0)),
  );
  const sourceColorAttribute = geometry.getAttribute("color");
  const colorAttribute =
    !useSharedColors && sourceColorAttribute
      ? ensureInstancedAttribute(geometry, "color")
      : undefined;
  const selectionAttribute = options.selection
    ? ensureSelectionAttribute(geometry, pointCapacity)
    : null;

  const sharedPositionAttribute = useSharedPositions
    ? new StorageBufferAttribute(new Float32Array(4), 4)
    : null;
  if (sharedPositionAttribute && sharedBinding && initialSharedSnapshot) {
    sharedPositionAttribute.setUsage(THREE.StaticDrawUsage);
    attachSharedPointBufferToThreeAttribute(
      sharedBinding.renderer,
      sharedPositionAttribute,
      initialSharedSnapshot,
    );
  }
  const boundSharedGpuBuffer = useSharedPositions ? initialSharedSnapshot!.buffer : null;

  const sharedColorAttribute = useSharedColors
    ? new StorageBufferAttribute(new Float32Array(4), 4)
    : null;
  if (
    sharedColorAttribute &&
    sharedBinding &&
    initialSharedSnapshot &&
    initialSharedSnapshot.colorBuffer
  ) {
    sharedColorAttribute.setUsage(THREE.StaticDrawUsage);
    attachSharedPointBufferToThreeAttribute(sharedBinding.renderer, sharedColorAttribute, {
      buffer: initialSharedSnapshot.colorBuffer,
      device: initialSharedSnapshot.device,
    });
  }
  const boundSharedColorGpuBuffer = useSharedColors ? initialSharedSnapshot!.colorBuffer : null;

  const drawSlot = options.spreadPointBudget ? new Uint32Array(pointCapacity) : null;
  const drawOrderAttribute =
    useSharedPositions && drawSlot
      ? new THREE.InstancedBufferAttribute(new Uint32Array(pointCapacity), 1)
      : null;
  drawOrderAttribute?.setUsage(THREE.StaticDrawUsage);
  const drawSlotToLogical = drawOrderAttribute
    ? (drawOrderAttribute.array as Uint32Array)
    : drawSlot
      ? new Uint32Array(pointCapacity)
      : null;
  const useDrawOrderUniform = drawOrderAttribute ? uniform(0) : null;
  const drawPosition =
    !useSharedPositions && drawSlot ? dynamicInstancedAttribute(pointCapacity, 3) : position;
  const drawColor =
    !useSharedColors && drawSlot && colorAttribute
      ? dynamicInstancedAttribute(pointCapacity, 3)
      : colorAttribute;
  let pointCount =
    options.initialPointCount !== undefined
      ? Math.max(0, Math.min(pointCapacity, Math.floor(options.initialPointCount)))
      : Number.isFinite(geometry.drawRange.count)
        ? Math.min(pointCapacity, geometry.drawRange.count)
        : pointCapacity;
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
    if (colors.length !== pointCount * 3) return;
    if (useSharedColors && sharedBinding) {
      sharedBinding.sharedPositions.uploadColorsFromRgb(colors, pointCount);
      return;
    }
    if (!colorAttribute || !drawColor) return;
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
    if (!drawSlot || !drawSlotToLogical || pointCount === 0) return;
    fillInterleavedDrawSlotMapping(pointCount, drawSlot, drawSlotToLogical);
    if (drawOrderAttribute) {
      markUpdated(drawOrderAttribute, pointCount);
      if (useDrawOrderUniform) useDrawOrderUniform.value = 1;
      return;
    }
    if (!position || !drawPosition) return;
    const source = position.array;
    const output = drawPosition.array;
    for (let slot = 0; slot < pointCount; slot += 1) {
      const from = drawSlotToLogical[slot] * 3;
      const to = slot * 3;
      output[to] = source[from];
      output[to + 1] = source[from + 1];
      output[to + 2] = source[from + 2];
    }
    markUpdated(drawPosition, pointCount * 3);
  };

  const ensureInterleaved = () => {
    if (!drawSlot || interleaved || pointCount === 0) return;
    interleaveDrawOrder();
    interleaved = true;
    if (!useSharedColors && colorAttribute?.array instanceof Float32Array) {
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
    if (!useSharedPositions && position && drawPosition) {
      (drawPosition.array as Float32Array).set(
        (position.array as Float32Array).subarray(0, pointCount * 3),
      );
      markUpdated(drawPosition, pointCount * 3);
    }
    if (!useSharedColors && colorAttribute?.array instanceof Float32Array) {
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
  let positionNode: Node<"vec3">;
  let colorPositionNode: Node<"vec3">;
  let pointIndexNode: unknown = null;
  if (sharedPositionAttribute && initialSharedSnapshot) {
    pointIndexNode =
      drawOrderAttribute && useDrawOrderUniform
        ? select(
            useDrawOrderUniform.greaterThan(0.5),
            instancedBufferAttribute(drawOrderAttribute),
            instanceIndex,
          )
        : instanceIndex;
    const sharedStorageNode = storage(
      sharedPositionAttribute,
      "vec4",
      initialSharedSnapshot.capacityPoints,
    ).toReadOnly();
    positionNode = sharedStorageNode.element(pointIndexNode as typeof instanceIndex)
      .xyz as unknown as Node<"vec3">;
    colorPositionNode = varying(positionNode) as unknown as Node<"vec3">;
  } else {
    positionNode = instancedBufferAttribute(drawPosition!) as unknown as Node<"vec3">;
    colorPositionNode = positionNode;
  }
  material.positionNode = positionNode;
  material.sizeNode = sizeNode;
  const baseCustomProgramCacheKey = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () =>
    `${baseCustomProgramCacheKey()}:att=${material.sizeAttenuation ? 1 : 0}`;

  let baseColorNode: Node<"vec3">;
  let selectionNode: Node<"float"> | null = null;
  if (sharedColorAttribute && initialSharedSnapshot && pointIndexNode !== null) {
    const sharedColorStorageNode = storage(
      sharedColorAttribute,
      "vec4",
      initialSharedSnapshot.capacityPoints,
    ).toReadOnly();
    const directColorNode = sharedColorStorageNode.element(pointIndexNode as typeof instanceIndex)
      .xyz as unknown as Node<"vec3">;
    baseColorNode = varying(directColorNode) as unknown as Node<"vec3">;
    selectionNode = selectionAttribute
      ? (instancedDynamicBufferAttribute(selectionAttribute) as unknown as Node<"float">)
      : null;
  } else if (drawColor) {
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
  const cameraColorNode = createCameraTextureColorNode(
    colorPositionNode,
    baseColorNode,
    adjustUniforms,
  );
  material.colorNode = applySelection(cameraColorNode.node);

  const sprite = new THREE.Sprite(material as unknown as THREE.SpriteMaterial);
  sprite.count = pointCount;
  sprite.frustumCulled = false;
  const clippingGroup = options.clipping ? new ClippingGroup() : null;
  if (clippingGroup) clippingGroup.add(sprite);

  return {
    object: clippingGroup ?? sprite,
    updatePointData(positions, colors) {
      if (useSharedColors || !position || !colorAttribute) {
        return false;
      }
      const nextPointCount = positions.length / 3;
      if (
        !Number.isInteger(nextPointCount) ||
        nextPointCount > position.count ||
        colors.length !== positions.length
      ) {
        return false;
      }
      if (useSharedPositions) {
        const nextSnap = sharedBinding?.sharedPositions.getSnapshot() ?? null;
        if (
          !nextSnap ||
          nextSnap.buffer !== boundSharedGpuBuffer ||
          nextPointCount > nextSnap.capacityPoints
        ) {
          return false;
        }
      }
      position.array.set(positions);
      if (!useSharedPositions) {
        markUpdated(position, positions.length);
      }
      if (selectionAttribute && hasActiveSelection) {
        const clearedCount = Math.max(pointCount, nextPointCount);
        selectionAttribute.array.fill(0, 0, clearedCount);
        markUpdated(selectionAttribute, clearedCount);
        hasActiveSelection = false;
      }
      pointCount = nextPointCount;
      interleaved = false;
      if (useDrawOrderUniform) {
        useDrawOrderUniform.value = 0;
      }
      if (!useSharedPositions && drawSlot && drawPosition) {
        (drawPosition.array as Float32Array).set(positions);
        markUpdated(drawPosition, positions.length);
      }
      updateColors(colors);
      sprite.count = pointCount;
      geometry.setDrawRange(0, pointCount);
      geometry.boundingSphere = null;
      return true;
    },
    updateGpuDirectPointCount(nextPointCount) {
      if (!useSharedPositions || !useSharedColors || !sharedBinding) {
        return false;
      }
      if (
        !Number.isInteger(nextPointCount) ||
        nextPointCount < 0 ||
        nextPointCount > pointCapacity
      ) {
        return false;
      }
      if (nextPointCount > 0) {
        const nextSnap = sharedBinding.sharedPositions.getSnapshot();
        if (
          !nextSnap ||
          nextSnap.buffer !== boundSharedGpuBuffer ||
          nextSnap.colorBuffer !== boundSharedColorGpuBuffer ||
          !nextSnap.hasDirectColors ||
          nextPointCount > nextSnap.capacityPoints
        ) {
          return false;
        }
      }
      if (selectionAttribute && hasActiveSelection) {
        const clearedCount = Math.max(pointCount, nextPointCount);
        selectionAttribute.array.fill(0, 0, clearedCount);
        markUpdated(selectionAttribute, clearedCount);
        hasActiveSelection = false;
      }
      pointCount = nextPointCount;
      interleaved = false;
      if (useDrawOrderUniform) {
        useDrawOrderUniform.value = 0;
      }
      sprite.count = pointCount;
      geometry.setDrawRange(0, pointCount);
      geometry.boundingSphere = null;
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
    getDrawSlotMapping() {
      if (!drawSlot || !drawSlotToLogical || !interleaved || pointCount === 0) {
        return createIdentityDrawSlotMapping(pointCount);
      }
      return createInterleavedDrawSlotMapping(pointCount, drawSlot, drawSlotToLogical);
    },
    getSharedPositionBuffer() {
      if (!useSharedPositions || !sharedBinding || !sharedPositionAttribute) return null;
      return getThreeAttributeGpuBuffer(sharedBinding.renderer, sharedPositionAttribute);
    },
    getSharedColorBuffer() {
      if (!useSharedColors || !sharedBinding || !sharedColorAttribute) return null;
      return getThreeAttributeGpuBuffer(sharedBinding.renderer, sharedColorAttribute);
    },
    getAllocatedBufferBytes() {
      const positionBytes = useSharedPositions
        ? (drawOrderAttribute?.array.byteLength ?? 0)
        : (drawPosition?.array.byteLength ?? 0);
      const colorBytes = useSharedColors ? 0 : (drawColor?.array.byteLength ?? 0);
      return positionBytes + colorBytes + (selectionAttribute?.array.byteLength ?? 0);
    },
    dispose() {
      cameraColorNode.dispose();
      material.dispose();
      if (sharedPositionAttribute && sharedBinding) {
        detachSharedPointBufferFromThreeAttribute(sharedBinding.renderer, sharedPositionAttribute);
      }
      if (sharedColorAttribute && sharedBinding) {
        detachSharedPointBufferFromThreeAttribute(sharedBinding.renderer, sharedColorAttribute);
      }
    },
  };
}
