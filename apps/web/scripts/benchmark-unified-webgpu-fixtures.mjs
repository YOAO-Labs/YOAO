import { createHash } from "node:crypto";

const OCTREE_BOUNDS = [-90, -90, -2.5, 90, 90, 18];
const OCTREE_BUDGET = 720_000;

function octants(bounds) {
  const mid = bounds.slice(0, 3).map((min, axis) => (min + bounds[axis + 3]) / 2);
  return Array.from({ length: 8 }, (_, octant) => [
    ...mid.map((value, axis) => (octant & (1 << axis) ? value : bounds[axis])),
    ...mid.map((value, axis) => (octant & (1 << axis) ? bounds[axis + 3] : value)),
  ]);
}

export function planOctreeFixture(smoke) {
  const totalPoints = smoke ? 200_000 : 20_000_000;
  const rootPoints = smoke ? 1_200 : 120_000;
  const pointBudget = smoke ? 100_000 : OCTREE_BUDGET;
  const leafPairs = (totalPoints - 9 * rootPoints) / 2 / 64;
  const nodes = [];
  let offset = 0;
  const add = (id, parent, depth, count, bounds, spacing) => {
    nodes.push({
      id,
      parent,
      depth,
      point_count: count,
      spacing,
      bounds,
      byte_offset: offset,
      byte_length: count * 6,
    });
    offset += count * 6;
  };
  add("r", null, 0, rootPoints, OCTREE_BOUNDS, 0.85);
  octants(OCTREE_BOUNDS).forEach((branch, i) => {
    const branchId = `r${i}`;
    add(branchId, "r", 1, rootPoints, branch, 0.35);
    octants(branch).forEach((leaf, j) => {
      const ordinal = i * 8 + j;
      const count = 2 * (Math.floor((ordinal + 1) * leafPairs) - Math.floor(ordinal * leafPairs));
      add(`${branchId}${j}`, branchId, 2, count, leaf, 0.06);
    });
  });

  return {
    totalPoints,
    pointBudget,
    nodes,
    byteLength: offset,
    focus: { nodeId: "r30", center: [22.5, 22.5, -0.5], size: [1, 1, 1], rotation: [0, 0, 0] },
  };
}

export function createOctreeFixture(smoke) {
  const { totalPoints, pointBudget, nodes, byteLength, focus } = planOctreeFixture(smoke);
  const bytes = Buffer.allocUnsafe(byteLength);
  const packed = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let seed = 0x2468ace1;
  for (let i = 0; i < bytes.length; i += 2) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    packed.setUint16(i, seed >>> 16, true);
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    bytes,
    pointBudget,
    focus,
    manifest: {
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: `sha256:${sha256}`,
      total_points: totalPoints,
      axis_convention: "iso_8855",
      bounds: { min: OCTREE_BOUNDS.slice(0, 3), max: OCTREE_BOUNDS.slice(3) },
      attributes: ["xyz"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: {
        content_id: `sha256:${sha256}`,
        sha256,
        size_bytes: bytes.byteLength,
        url: "/__octree_chunk.bin",
      },
      nodes,
    },
  };
}

export function buildEdgeTiff(zstdRgbTile) {
  const width = 71;
  const height = 69;
  const tileSize = 64;
  const offsets = 160;
  const byteCounts = 176;
  const bitsPerSample = 192;
  const tileStart = 200;
  const flatTile = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x60, 0x00, 0x2f, 0x03, 0x80, 0x01, 41);
  const edgeStart = tileStart + flatTile.length;
  const bytes = Buffer.alloc(edgeStart + zstdRgbTile.length);
  const entries = [
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, 3, bitsPerSample],
    [259, 3, 1, 50000],
    [262, 3, 1, 2],
    [277, 3, 1, 3],
    [284, 3, 1, 1],
    [322, 4, 1, tileSize],
    [323, 4, 1, tileSize],
    [324, 4, 4, offsets],
    [325, 4, 4, byteCounts],
  ];
  bytes.write("II");
  bytes.writeUInt16LE(42, 2);
  bytes.writeUInt32LE(8, 4);
  bytes.writeUInt16LE(entries.length, 8);
  entries.forEach(([tag, type, count, value], i) => {
    const at = 10 + i * 12;
    bytes.writeUInt16LE(tag, at);
    bytes.writeUInt16LE(type, at + 2);
    bytes.writeUInt32LE(count, at + 4);
    bytes.writeUInt32LE(value, at + 8);
  });
  for (let i = 0; i < 3; i += 1) bytes.writeUInt16LE(8, bitsPerSample + i * 2);
  for (let i = 0; i < 4; i += 1) {
    const edge = i === 3;
    bytes.writeUInt32LE(edge ? edgeStart : tileStart, offsets + i * 4);
    bytes.writeUInt32LE(edge ? zstdRgbTile.length : flatTile.length, byteCounts + i * 4);
  }
  bytes.set(flatTile, tileStart);
  bytes.set(zstdRgbTile, edgeStart);
  return bytes;
}
