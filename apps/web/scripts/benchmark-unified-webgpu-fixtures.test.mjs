import assert from "node:assert/strict";
import { test } from "vitest";
import {
  buildEdgeTiff,
  createOctreeFixture,
  planOctreeFixture,
} from "./benchmark-unified-webgpu-fixtures.mjs";

function assertContiguousPackedLayout({ nodes, totalPoints, byteLength, pointBudget, focus }) {
  let cursor = 0;
  let points = 0;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  assert.equal(byId.size, nodes.length);
  for (const node of nodes) {
    assert.ok(node.point_count > 0);
    assert.equal(node.byte_offset, cursor);
    assert.equal(node.byte_length, node.point_count * 6);
    assert.equal(node.byte_length % 4, 0, node.id + " must be aligned for packed GPU reads");
    if (node.parent !== null) {
      const parent = byId.get(node.parent);
      assert.equal(node.depth, parent.depth + 1);
      for (let axis = 0; axis < 3; axis += 1) {
        assert.ok(node.bounds[axis] >= parent.bounds[axis]);
        assert.ok(node.bounds[axis + 3] <= parent.bounds[axis + 3]);
      }
    }
    cursor += node.byte_length;
    points += node.point_count;
  }
  assert.equal(cursor, byteLength);
  assert.equal(points, totalPoints);
  const target = byId.get(focus.nodeId);
  assert.equal(target.depth, 2);
  assert.ok(target.point_count + nodes[0].point_count <= pointBudget);
  for (let axis = 0; axis < 3; axis += 1) {
    assert.ok(focus.center[axis] > target.bounds[axis]);
    assert.ok(focus.center[axis] < target.bounds[axis + 3]);
  }
}

test("full fixture layout accounts for 20M packed points in real node ranges", () => {
  const plan = planOctreeFixture(false);
  assert.equal(plan.totalPoints, 20_000_000);
  assert.equal(plan.byteLength, 120_000_000);
  assert.equal(plan.nodes.length, 73);
  assertContiguousPackedLayout(plan);
});

test("smoke octree fills root and refinement payloads", () => {
  assertContiguousPackedLayout(planOctreeFixture(true));
  const { manifest, bytes } = createOctreeFixture(true);
  assert.equal(bytes.byteLength, manifest.total_points * 6);
  for (const node of manifest.nodes) {
    const end = node.byte_offset + node.byte_length;
    const firstPackedPoint = bytes.subarray(node.byte_offset, node.byte_offset + 6);
    const lastPackedPoint = bytes.subarray(end - 6, end);
    assert.notDeepEqual(firstPackedPoint, lastPackedPoint);
  }
});

test("bottom-right TIFF tile has a distinct range and partial logical dimensions", () => {
  const payload = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 42);
  const tiff = buildEdgeTiff(payload);
  const start = tiff.readUInt32LE(4);
  const entries = tiff.readUInt16LE(start);
  const tagValues = new Map();
  for (let i = 0; i < entries; i += 1) {
    const at = start + 2 + i * 12;
    tagValues.set(tiff.readUInt16LE(at), tiff.readUInt32LE(at + 8));
  }
  const width = tagValues.get(256);
  const height = tagValues.get(257);
  const tileWidth = tagValues.get(322);
  const tileHeight = tagValues.get(323);
  assert.deepEqual([width - tileWidth, height - tileHeight], [7, 5]);
  const offsets = tagValues.get(324);
  const sizeTable = tagValues.get(325);
  const edgeOffset = tiff.readUInt32LE(offsets + 12);
  const edgeSize = tiff.readUInt32LE(sizeTable + 12);
  assert.ok(edgeOffset > tiff.readUInt32LE(offsets));
  assert.deepEqual(tiff.subarray(edgeOffset, edgeOffset + edgeSize), Buffer.from(payload));
});
