import { createHash } from "node:crypto";
import { validateManifest as validateManifestCore } from "./manifest-core.mjs";

export {
  ALLOWED_ICON_EXTENSIONS,
  EXTENSION_MANIFEST_SCHEMA,
  FORMAT_ADAPTER_PROTOCOL_VERSION,
  INFERENCE_CAPABILITIES,
  INFERENCE_EXECUTION_MODES,
  INFERENCE_PROTOCOL_VERSION,
  INFERENCE_TASK_VALUES,
  INFERENCE_WIRE_PROTOCOL_VERSION,
  MAX_ICON_BYTES,
  TARGET_ARCH_VALUES,
  TARGET_DEVICE_VALUES,
  TARGET_EXECUTION_MODES,
  TARGET_OS_VALUES,
  validateBackendArtifact,
  validateCatalogArtifacts,
  validateSafeIconPath,
} from "./manifest-core.mjs";

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function validateManifest(manifest) {
  return validateManifestCore(manifest, { sha256Hex });
}
