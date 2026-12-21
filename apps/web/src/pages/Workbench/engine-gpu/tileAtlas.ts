import { GPU_TEXTURE_USAGE, type GpuMediaImageSource, type GpuTileDrawEntry } from "./schemas";

export type GpuResidentTileDrawEntry = Omit<GpuTileDrawEntry, "image"> & {
  readonly image?: GpuMediaImageSource | null;
};

interface AtlasSlot {
  layer: number;
  sourceIdentity: string | null;
  tileKey: string | null;
  sourceRef: GpuMediaImageSource | null;
  decodedWidth: number;
  decodedHeight: number;
  lastUsedTick: number;
}

export interface GpuTileAtlasOptions {
  readonly device: GPUDevice;
  readonly initialSlotSize?: number;
  readonly maxLayers?: number;
  readonly onVramBytesChange?: (bytes: number) => void;
}

const DEFAULT_SLOT_SIZE = 512;
const INITIAL_LAYERS = 48;
const MAX_ATLAS_BYTES = 192 * 1024 * 1024;

function nextPowerOfTwo(value: number, minVal: number, maxVal: number): number {
  let n = minVal;
  while (n < value && n < maxVal) n *= 2;
  return Math.min(n, maxVal);
}

export class GpuTileAtlas {
  private readonly device: GPUDevice;
  private readonly maxLayers: number;
  private readonly onVramBytesChange?: (bytes: number) => void;

  private slotWidth: number;
  private slotHeight: number;
  private texture: GPUTexture | null = null;
  private view: GPUTextureView | null = null;
  private slots: AtlasSlot[] = [];
  private readonly sourceKeyToLayer = new Map<string, Map<string, number>>();
  private cachedSourceId: string | null = null;
  private cachedSourceMap: Map<string, number> | null = null;
  private residentCount = 0;
  private generationCounter = 0;
  private tick = 1;

  constructor(options: GpuTileAtlasOptions) {
    this.device = options.device;
    const maxDim = this.device.limits?.maxTextureDimension2D ?? 8192;
    const maxArr = this.device.limits?.maxTextureArrayLayers ?? 256;
    const initial = Math.min(options.initialSlotSize ?? DEFAULT_SLOT_SIZE, maxDim);
    this.slotWidth = initial;
    this.slotHeight = initial;
    const memoryLimit = Math.floor(MAX_ATLAS_BYTES / (initial * initial * 4));
    this.maxLayers = Math.max(1, Math.min(options.maxLayers ?? maxArr, maxArr, memoryLimit));
    this.onVramBytesChange = options.onVramBytesChange;
  }

  get capacity(): number {
    return this.maxLayers;
  }

  get atlasWidth(): number {
    return this.slotWidth;
  }

  get atlasHeight(): number {
    return this.slotHeight;
  }

  get residentTileCount(): number {
    return this.residentCount;
  }

  get generation(): number {
    return this.generationCounter;
  }

  get allocatedBytes(): number {
    if (!this.texture) return 0;
    return this.slotWidth * this.slotHeight * this.slots.length * 4;
  }

  private ensureTexture(minWidth: number, minHeight: number, visibleLayers = 1): GPUTexture | null {
    const maxDim = this.device.limits?.maxTextureDimension2D ?? 8192;
    if (minWidth > maxDim || minHeight > maxDim) return null;
    const neededW = nextPowerOfTwo(minWidth, this.slotWidth, maxDim);
    const neededH = nextPowerOfTwo(minHeight, this.slotHeight, maxDim);
    const limit = Math.min(this.maxLayers, Math.floor(MAX_ATLAS_BYTES / (neededW * neededH * 4)));
    if (!limit) return null;
    const neededLayers = Math.min(limit, visibleLayers);
    if (
      this.texture &&
      neededW === this.slotWidth &&
      neededH === this.slotHeight &&
      this.slots.length >= neededLayers
    ) {
      return this.texture;
    }

    const layers = Math.min(
      limit,
      Math.max(INITIAL_LAYERS, nextPowerOfTwo(neededLayers, 1, limit)),
    );
    this.destroyTextureOnly();
    this.slotWidth = neededW;
    this.slotHeight = neededH;
    this.texture = this.device.createTexture({
      label: "workbench-gpu-tile-atlas",
      size: [neededW, neededH, layers],
      format: "rgba8unorm",
      usage:
        GPU_TEXTURE_USAGE.TEXTURE_BINDING |
        GPU_TEXTURE_USAGE.COPY_DST |
        GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    this.view = this.texture.createView({ dimension: "2d-array" });
    this.slots = Array.from({ length: layers }, (_, layer) => ({
      layer,
      sourceIdentity: null,
      tileKey: null,
      sourceRef: null,
      decodedWidth: 0,
      decodedHeight: 0,
      lastUsedTick: 0,
    }));
    this.clearLookupMaps();
    this.generationCounter += 1;
    this.onVramBytesChange?.(this.allocatedBytes);
    return this.texture;
  }

  private clearLookupMaps(): void {
    this.sourceKeyToLayer.clear();
    this.cachedSourceId = null;
    this.cachedSourceMap = null;
    this.residentCount = 0;
  }

  private getSourceMap(sourceIdentity: string, create: boolean): Map<string, number> | null {
    if (this.cachedSourceId === sourceIdentity && this.cachedSourceMap) {
      return this.cachedSourceMap;
    }
    let map = this.sourceKeyToLayer.get(sourceIdentity) ?? null;
    if (!map && create) {
      map = new Map<string, number>();
      this.sourceKeyToLayer.set(sourceIdentity, map);
    }
    if (map) {
      this.cachedSourceId = sourceIdentity;
      this.cachedSourceMap = map;
    }
    return map;
  }

  getView(): GPUTextureView | null {
    return this.view;
  }

  prepareFrame(tiles: readonly GpuResidentTileDrawEntry[]): number {
    if (!tiles.length) return 0;
    let hasUploadableImage = false;
    let width = this.slotWidth;
    let height = this.slotHeight;
    for (const tile of tiles) {
      if (tile.image) hasUploadableImage = true;
      width = Math.max(width, tile.decodedWidth);
      height = Math.max(height, tile.decodedHeight);
    }
    if (!hasUploadableImage) {
      return this.texture ? this.slots.length : 0;
    }
    return this.ensureTexture(width, height, tiles.length) ? this.slots.length : 0;
  }

  hasResidentTile(
    sourceIdentity: string,
    key: string,
    decodedWidth: number,
    decodedHeight: number,
  ): boolean {
    if (!this.texture) return false;
    const existingLayer = this.getSourceMap(sourceIdentity, false)?.get(key);
    if (existingLayer === undefined) return false;
    const slot = this.slots[existingLayer];
    return Boolean(
      slot &&
      slot.decodedWidth === Math.max(1, Math.floor(decodedWidth)) &&
      slot.decodedHeight === Math.max(1, Math.floor(decodedHeight)),
    );
  }

  beginFrame(): void {
    this.tick += 1;
  }

  ensureTileLayer(sourceIdentity: string, tile: GpuResidentTileDrawEntry): number | null {
    const w = Math.max(1, Math.floor(tile.decodedWidth));
    const h = Math.max(1, Math.floor(tile.decodedHeight));
    const sourceMap = this.getSourceMap(sourceIdentity, false);
    const existingLayer = sourceMap?.get(tile.key);
    if (!tile.image) {
      if (!this.texture || existingLayer === undefined) return null;
      const slot = this.slots[existingLayer];
      if (!slot || slot.decodedWidth !== w || slot.decodedHeight !== h) {
        return null;
      }
      slot.lastUsedTick = this.tick;
      return existingLayer;
    }
    const tex = this.ensureTexture(w, h);
    if (!tex) return null;
    if (existingLayer !== undefined) {
      const slot = this.slots[existingLayer];
      if (slot && slot.sourceRef === tile.image) {
        slot.lastUsedTick = this.tick;
        return existingLayer;
      }
    }

    let victim = existingLayer === undefined ? null : this.slots[existingLayer];
    if (victim?.lastUsedTick === this.tick) return null;
    if (!victim) {
      for (const slot of this.slots) {
        if (slot.lastUsedTick === this.tick) continue;
        if (!victim || slot.lastUsedTick < victim.lastUsedTick) victim = slot;
        if (slot.tileKey === null) break;
      }
    }
    if (!victim) return null;

    if (victim.sourceIdentity !== null && victim.tileKey !== null) {
      const prevMap = this.sourceKeyToLayer.get(victim.sourceIdentity);
      if (prevMap?.delete(victim.tileKey)) {
        this.residentCount -= 1;
        if (prevMap.size === 0) {
          this.sourceKeyToLayer.delete(victim.sourceIdentity);
          if (this.cachedSourceId === victim.sourceIdentity) {
            this.cachedSourceId = null;
            this.cachedSourceMap = null;
          }
        }
      }
    }

    this.device.queue.copyExternalImageToTexture(
      { source: tile.image as GPUCopyExternalImageSource },
      { texture: tex, origin: [0, 0, victim.layer] },
      [w, h],
    );

    victim.sourceIdentity = sourceIdentity;
    victim.tileKey = tile.key;
    victim.sourceRef = tile.image;
    victim.decodedWidth = w;
    victim.decodedHeight = h;
    victim.lastUsedTick = this.tick;
    const targetMap = this.getSourceMap(sourceIdentity, true)!;
    targetMap.set(tile.key, victim.layer);
    this.residentCount += 1;
    this.generationCounter += 1;
    return victim.layer;
  }

  evictToBytes(targetBytesToFree: number): number {
    if (!this.texture || targetBytesToFree <= 0) return 0;
    const anyPinned = this.slots.some((s) => s.lastUsedTick === this.tick);
    if (anyPinned) return 0;
    const bytes = this.allocatedBytes;
    this.destroyTextureOnly();
    this.onVramBytesChange?.(0);
    return bytes;
  }

  private destroyTextureOnly(): void {
    this.texture?.destroy();
    this.texture = null;
    this.view = null;
    this.slots = [];
    this.clearLookupMaps();
    this.generationCounter += 1;
  }

  dispose(): void {
    this.destroyTextureOnly();
    this.onVramBytesChange?.(0);
  }
}
