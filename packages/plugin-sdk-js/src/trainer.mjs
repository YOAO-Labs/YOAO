import crypto from "node:crypto";
import { encodeCanonicalJson } from "./trainer-core.mjs";

export {
  PREVIEW_MAX_EDGE,
  PREVIEW_MAX_OUTPUTS,
  PREVIEW_MAX_OUTPUT_BOXES,
  PREVIEW_MAX_OUTPUT_BYTES,
  PREVIEW_MAX_POOL_BOXES,
  PREVIEW_MAX_POOL_BYTES,
  PREVIEW_MAX_POOL_PIXELS,
  PREVIEW_MAX_SOURCES,
  PREVIEW_MAX_SOURCE_BOXES,
  PREVIEW_MAX_SOURCE_BYTES,
  PREVIEW_MAX_SOURCE_PIXELS,
  PREVIEW_SEED_MAX,
  SHA256_PATTERN,
  TRAINER_PROTOCOL_VERSION,
  validateConfigResult,
  validatePreviewReport,
  validatePreviewSpec,
  validateServingCompatibility,
  validateTrainEvent,
  validateTrainReceipt,
  validateTrainSpec,
  validateTrainerCapabilities,
} from "./trainer-core.mjs";

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function canonicalJsonDigest(payload) {
  if (!isPlainObject(payload)) {
    throw new Error("payload must be a plain JSON object");
  }
  const encoded = encodeCanonicalJson(payload);
  return crypto.createHash("sha256").update(encoded, "utf8").digest("hex");
}

export function trainerEntrypointDigest(entrypoint) {
  if (!Array.isArray(entrypoint) || entrypoint.length === 0) {
    throw new Error("entrypoint must be a non-empty array of strings");
  }
  const items = entrypoint.map((item) => {
    if (typeof item !== "string" || !item) {
      throw new Error("entrypoint must be a non-empty array of strings");
    }
    return item;
  });
  return canonicalJsonDigest({ entrypoint: items });
}
