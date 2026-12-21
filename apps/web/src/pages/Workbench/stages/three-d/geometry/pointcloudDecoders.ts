export type PointCloudFormat = "pcd" | "ply" | "bin" | "las" | "laz";
export type BinPointLayout = "xyz_f32" | "xyzi_f32" | "xyzir_f32" | "xyzrgb_f32";

export interface ParsedPointCloudRaw {
  positions: Float32Array;
  intensities: Float32Array | null;
  nativeRgb: Float32Array | null;
  totalPoints: number;
  renderedPoints: number;
  decimateStride: number;
}

export class PointCloudFormatDecodeError extends Error {
  readonly code: string;
  constructor(message: string, code = "invalid_point_cloud") {
    super(message);
    this.name = "PointCloudFormatDecodeError";
    this.code = code;
  }
}

const BIN_LAYOUT_STRIDES: Record<BinPointLayout, number> = {
  xyz_f32: 12,
  xyzi_f32: 16,
  xyzir_f32: 20,
  xyzrgb_f32: 24,
};

export function parseBinPointCloud(
  buffer: ArrayBuffer,
  layout: BinPointLayout | string | null | undefined,
  decimateThreshold: number,
): ParsedPointCloudRaw {
  if (!layout || !(layout in BIN_LAYOUT_STRIDES)) {
    throw new PointCloudFormatDecodeError(
      "BIN point cloud requires an explicit layout (xyz_f32, xyzi_f32, xyzir_f32, xyzrgb_f32)",
      "point_cloud_layout_required",
    );
  }
  const stride = BIN_LAYOUT_STRIDES[layout as BinPointLayout];
  if (buffer.byteLength === 0 || buffer.byteLength % stride !== 0) {
    throw new PointCloudFormatDecodeError(
      `BIN byte length ${buffer.byteLength} is not a positive multiple of stride ${stride}`,
    );
  }
  const totalPoints = buffer.byteLength / stride;
  const decimateStride =
    totalPoints > decimateThreshold ? Math.ceil(totalPoints / decimateThreshold) : 1;
  const renderedPoints =
    decimateStride > 1 ? Math.floor(totalPoints / decimateStride) : totalPoints;

  const view = new DataView(buffer);
  const positions = new Float32Array(renderedPoints * 3);
  const hasIntensity = layout === "xyzi_f32" || layout === "xyzir_f32";
  const hasRgb = layout === "xyzrgb_f32";
  const intensities = hasIntensity ? new Float32Array(renderedPoints) : null;
  const nativeRgb = hasRgb ? new Float32Array(renderedPoints * 3) : null;

  for (let i = 0, j = 0; i < totalPoints && j < renderedPoints; i += decimateStride, j += 1) {
    const off = i * stride;
    positions[j * 3] = view.getFloat32(off, true);
    positions[j * 3 + 1] = view.getFloat32(off + 4, true);
    positions[j * 3 + 2] = view.getFloat32(off + 8, true);
    if (intensities) {
      intensities[j] = view.getFloat32(off + 12, true);
    }
    if (nativeRgb) {
      const r = view.getFloat32(off + 12, true);
      const g = view.getFloat32(off + 16, true);
      const b = view.getFloat32(off + 20, true);
      const scale = r > 1 || g > 1 || b > 1 ? 255 : 1;
      nativeRgb[j * 3] = r / scale;
      nativeRgb[j * 3 + 1] = g / scale;
      nativeRgb[j * 3 + 2] = b / scale;
    }
  }

  return {
    positions,
    intensities,
    nativeRgb,
    totalPoints,
    renderedPoints,
    decimateStride,
  };
}

interface PlyProperty {
  name: string;
  type: string;
  byteSize: number;
  isList: boolean;
}

const PLY_TYPE_SIZES: Record<string, number> = {
  char: 1,
  int8: 1,
  uchar: 1,
  uint8: 1,
  short: 2,
  int16: 2,
  ushort: 2,
  uint16: 2,
  int: 4,
  int32: 4,
  uint: 4,
  uint32: 4,
  float: 4,
  float32: 4,
  double: 8,
  float64: 8,
};

function readPlyScalar(
  view: DataView,
  offset: number,
  type: string,
  littleEndian: boolean,
): number {
  switch (type) {
    case "char":
    case "int8":
      return view.getInt8(offset);
    case "uchar":
    case "uint8":
      return view.getUint8(offset);
    case "short":
    case "int16":
      return view.getInt16(offset, littleEndian);
    case "ushort":
    case "uint16":
      return view.getUint16(offset, littleEndian);
    case "int":
    case "int32":
      return view.getInt32(offset, littleEndian);
    case "uint":
    case "uint32":
      return view.getUint32(offset, littleEndian);
    case "float":
    case "float32":
      return view.getFloat32(offset, littleEndian);
    case "double":
    case "float64":
      return view.getFloat64(offset, littleEndian);
    default:
      throw new PointCloudFormatDecodeError(`Unsupported PLY property type: ${type}`);
  }
}

export function parsePlyPointCloud(
  buffer: ArrayBuffer,
  decimateThreshold: number,
): ParsedPointCloudRaw {
  const bytes = new Uint8Array(buffer);
  const headerScanLen = Math.min(bytes.byteLength, 65536);
  const headerText = new TextDecoder("ascii").decode(bytes.subarray(0, headerScanLen));
  const endMarker = "end_header";
  const markerIdx = headerText.indexOf(endMarker);
  if (markerIdx < 0) {
    throw new PointCloudFormatDecodeError("PLY header missing end_header");
  }
  let dataStart = markerIdx + endMarker.length;
  if (bytes[dataStart] === 13 && bytes[dataStart + 1] === 10) dataStart += 2;
  else if (bytes[dataStart] === 10 || bytes[dataStart] === 13) dataStart += 1;

  const lines = headerText
    .slice(0, markerIdx)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines[0] !== "ply") {
    throw new PointCloudFormatDecodeError("Invalid PLY magic");
  }

  let format: "ascii" | "binary_little_endian" | "binary_big_endian" | null = null;
  let vertexCount = 0;
  let inVertex = false;
  const props: PlyProperty[] = [];

  for (const line of lines.slice(1)) {
    if (line.startsWith("comment")) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === "format") {
      if (
        parts[1] === "ascii" ||
        parts[1] === "binary_little_endian" ||
        parts[1] === "binary_big_endian"
      ) {
        format = parts[1];
      }
    } else if (parts[0] === "element") {
      inVertex = parts[1] === "vertex";
      if (inVertex) {
        vertexCount = Number.parseInt(parts[2] ?? "0", 10);
      }
    } else if (parts[0] === "property" && inVertex) {
      if (parts[1] === "list") {
        throw new PointCloudFormatDecodeError("PLY vertex list properties are unsupported");
      }
      const type = parts[1] ?? "";
      const name = parts[2] ?? "";
      const byteSize = PLY_TYPE_SIZES[type];
      if (!byteSize) {
        throw new PointCloudFormatDecodeError(`Unsupported PLY property type: ${type}`);
      }
      props.push({ name, type, byteSize, isList: false });
    }
  }

  if (!format || !Number.isFinite(vertexCount) || vertexCount <= 0) {
    throw new PointCloudFormatDecodeError("Invalid PLY format or vertex count");
  }

  const idxOf = (names: string[]) => props.findIndex((p) => names.includes(p.name));
  const ix = idxOf(["x"]);
  const iy = idxOf(["y"]);
  const iz = idxOf(["z"]);
  if (ix < 0 || iy < 0 || iz < 0) {
    throw new PointCloudFormatDecodeError("PLY vertex element missing x/y/z");
  }
  const ii = idxOf(["intensity", "scalar_intensity", "reflectance"]);
  const ir = idxOf(["red", "r"]);
  const ig = idxOf(["green", "g"]);
  const ib = idxOf(["blue", "b"]);
  const hasRgb = ir >= 0 && ig >= 0 && ib >= 0;

  const totalPoints = vertexCount;
  const decimateStride =
    totalPoints > decimateThreshold ? Math.ceil(totalPoints / decimateThreshold) : 1;
  const renderedPoints =
    decimateStride > 1 ? Math.floor(totalPoints / decimateStride) : totalPoints;

  const positions = new Float32Array(renderedPoints * 3);
  const intensities = ii >= 0 ? new Float32Array(renderedPoints) : null;
  const nativeRgb = hasRgb ? new Float32Array(renderedPoints * 3) : null;

  if (format === "ascii") {
    const bodyText = new TextDecoder("ascii").decode(bytes.subarray(dataStart));
    const dataLines = bodyText.split(/\r?\n/);
    let rowIdx = 0;
    let outIdx = 0;
    for (
      let li = 0;
      li < dataLines.length && rowIdx < totalPoints && outIdx < renderedPoints;
      li++
    ) {
      const trimmed = dataLines[li]?.trim();
      if (!trimmed) continue;
      if (rowIdx % decimateStride === 0) {
        const cols = trimmed.split(/\s+/);
        if (cols.length < props.length) {
          throw new PointCloudFormatDecodeError("Truncated ASCII PLY vertex row");
        }
        positions[outIdx * 3] = Number(cols[ix]);
        positions[outIdx * 3 + 1] = Number(cols[iy]);
        positions[outIdx * 3 + 2] = Number(cols[iz]);
        if (intensities) intensities[outIdx] = Number(cols[ii]);
        if (nativeRgb) {
          const rVal = Number(cols[ir]);
          const gVal = Number(cols[ig]);
          const bVal = Number(cols[ib]);
          const scale =
            props[ir].type.includes("float") || props[ir].type.includes("double") ? 1 : 255;
          nativeRgb[outIdx * 3] = rVal / scale;
          nativeRgb[outIdx * 3 + 1] = gVal / scale;
          nativeRgb[outIdx * 3 + 2] = bVal / scale;
        }
        outIdx += 1;
      }
      rowIdx += 1;
    }
    if (rowIdx < totalPoints) {
      throw new PointCloudFormatDecodeError("Truncated ASCII PLY vertex payload");
    }
  } else {
    const littleEndian = format === "binary_little_endian";
    let stride = 0;
    const offsets: number[] = [];
    for (const prop of props) {
      offsets.push(stride);
      stride += prop.byteSize;
    }
    if (dataStart + totalPoints * stride > buffer.byteLength) {
      throw new PointCloudFormatDecodeError("Truncated binary PLY payload");
    }
    const view = new DataView(buffer);
    const rgbScale =
      hasRgb && (props[ir].type.includes("float") || props[ir].type.includes("double")) ? 1 : 255;
    for (let i = 0, j = 0; i < totalPoints && j < renderedPoints; i += decimateStride, j += 1) {
      const base = dataStart + i * stride;
      positions[j * 3] = readPlyScalar(view, base + offsets[ix], props[ix].type, littleEndian);
      positions[j * 3 + 1] = readPlyScalar(view, base + offsets[iy], props[iy].type, littleEndian);
      positions[j * 3 + 2] = readPlyScalar(view, base + offsets[iz], props[iz].type, littleEndian);
      if (intensities) {
        intensities[j] = readPlyScalar(view, base + offsets[ii], props[ii].type, littleEndian);
      }
      if (nativeRgb) {
        nativeRgb[j * 3] =
          readPlyScalar(view, base + offsets[ir], props[ir].type, littleEndian) / rgbScale;
        nativeRgb[j * 3 + 1] =
          readPlyScalar(view, base + offsets[ig], props[ig].type, littleEndian) / rgbScale;
        nativeRgb[j * 3 + 2] =
          readPlyScalar(view, base + offsets[ib], props[ib].type, littleEndian) / rgbScale;
      }
    }
  }

  return {
    positions,
    intensities,
    nativeRgb,
    totalPoints,
    renderedPoints,
    decimateStride,
  };
}

const LAS_RGB_OFFSETS: Record<number, number> = {
  2: 20,
  3: 28,
  5: 28,
  7: 30,
  8: 30,
  10: 30,
};

export function parseLasPointCloud(
  buffer: ArrayBuffer,
  decimateThreshold: number,
): ParsedPointCloudRaw {
  if (buffer.byteLength < 227) {
    throw new PointCloudFormatDecodeError("LAS file smaller than minimum 227-byte header");
  }
  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  if (magic !== "LASF") {
    throw new PointCloudFormatDecodeError("Invalid LAS magic");
  }
  const versionMajor = view.getUint8(24);
  const versionMinor = view.getUint8(25);
  const pointDataOffset = view.getUint32(96, true);
  const rawFormat = view.getUint8(104);
  const isLazCompressed = (rawFormat & 0x80) !== 0;
  if (isLazCompressed) {
    throw new PointCloudFormatDecodeError(
      "LAZ compressed point cloud requires a LAZ decompressor codec",
      "point_cloud_format_unsupported",
    );
  }
  const pointRecordLength = view.getUint16(105, true);
  const legacyCount = view.getUint32(107, true);
  let totalPoints = legacyCount;
  if (versionMajor === 1 && versionMinor >= 4 && buffer.byteLength >= 375) {
    const extCount = Number(view.getBigUint64(247, true));
    if (extCount > 0) totalPoints = extCount;
  }
  if (totalPoints <= 0 || pointRecordLength < 14) {
    throw new PointCloudFormatDecodeError("Invalid LAS point count or record length");
  }
  if (pointDataOffset + totalPoints * pointRecordLength > buffer.byteLength) {
    throw new PointCloudFormatDecodeError("Truncated LAS point payload");
  }

  const xScale = view.getFloat64(131, true);
  const yScale = view.getFloat64(139, true);
  const zScale = view.getFloat64(147, true);
  const xOffset = view.getFloat64(155, true);
  const yOffset = view.getFloat64(163, true);
  const zOffset = view.getFloat64(171, true);

  const decimateStride =
    totalPoints > decimateThreshold ? Math.ceil(totalPoints / decimateThreshold) : 1;
  const renderedPoints =
    decimateStride > 1 ? Math.floor(totalPoints / decimateStride) : totalPoints;

  const positions = new Float32Array(renderedPoints * 3);
  const intensities = new Float32Array(renderedPoints);
  const rgbOffset = LAS_RGB_OFFSETS[rawFormat];
  const hasRgb = rgbOffset !== undefined && pointRecordLength >= rgbOffset + 6;
  const nativeRgb = hasRgb ? new Float32Array(renderedPoints * 3) : null;

  for (let i = 0, j = 0; i < totalPoints && j < renderedPoints; i += decimateStride, j += 1) {
    const base = pointDataOffset + i * pointRecordLength;
    positions[j * 3] = view.getInt32(base, true) * xScale + xOffset;
    positions[j * 3 + 1] = view.getInt32(base + 4, true) * yScale + yOffset;
    positions[j * 3 + 2] = view.getInt32(base + 8, true) * zScale + zOffset;
    intensities[j] = view.getUint16(base + 12, true);
    if (nativeRgb && rgbOffset !== undefined) {
      const r = view.getUint16(base + rgbOffset, true);
      const g = view.getUint16(base + rgbOffset + 2, true);
      const b = view.getUint16(base + rgbOffset + 4, true);
      const scale = r > 255 || g > 255 || b > 255 ? 65535 : 255;
      nativeRgb[j * 3] = r / scale;
      nativeRgb[j * 3 + 1] = g / scale;
      nativeRgb[j * 3 + 2] = b / scale;
    }
  }

  return {
    positions,
    intensities,
    nativeRgb,
    totalPoints,
    renderedPoints,
    decimateStride,
  };
}
