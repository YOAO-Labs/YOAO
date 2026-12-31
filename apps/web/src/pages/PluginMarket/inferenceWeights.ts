import type { PluginAssetApprovalUpdate, PluginManifest } from "@/api/adminInferencePlugins";
import {
  resolveDeployerNodes,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";

export type WeightPlan = NonNullable<PluginManifest["weight_plan"]>;
type Weight = WeightPlan["weights"][number];
type Asset = PluginAssetApprovalUpdate["inventory"][number];

export type WeightSubmission =
  | { kind: "tracking"; id: string }
  | { kind: "failed"; message: string };

export function isWeightPlugin(catalogId: unknown) {
  return (
    catalogId === "rapidocr" ||
    catalogId === "ultralytics-yolo" ||
    catalogId === "yolo" ||
    catalogId === "sam3"
  );
}

export function installsWithoutWeights(job: PluginDeployJobOut) {
  const uv =
    job.action === "deploy_inference_uv" ||
    (job.action === "deploy_inference_ssh" && job.request_summary?.runtime_mode === "uv_venv");
  return uv && job.result?.needs_asset_approval === true;
}

export function formatAssetBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function selectionKeyString(modelId: string, variants: Record<string, string>): string {
  const sortedEntries = Object.entries(variants).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${modelId}::${JSON.stringify(sortedEntries)}`;
}

export function weightOwner(status: PluginDeployerStatusOut | undefined, installationId: string) {
  const owners = resolveDeployerNodes(status).filter(
    (node) =>
      node.online &&
      (node.owned_installations.includes(installationId) ||
        node.ssh_targets?.some((target) => target.installation_id === installationId)),
  );
  if (owners.length !== 1) return null;
  const node = owners[0];
  const ssh = node.ssh_targets?.find((target) => target.installation_id === installationId);
  return { node, ssh };
}

function sameFile(asset: Asset, file: Asset | undefined) {
  return file?.sha256 === asset.sha256 && file.size_bytes === asset.size_bytes;
}

function supportedGrant(pluginId: string, weight: Weight) {
  return (
    (weight.auth_scope === "public" && weight.license === "Apache-2.0") ||
    (weight.auth_scope === "license:agpl-3.0" &&
      weight.license === "AGPL-3.0-only" &&
      !weight.redistributable) ||
    (pluginId === "sam3" &&
      weight.auth_scope === "gated:huggingface" &&
      weight.license === "SAM License" &&
      !weight.redistributable &&
      ["models/sam3.pt", "models/sam3.1_multiplex.pt"].includes(weight.path))
  );
}

export function reviewWeights(
  plan: WeightPlan,
  decision: PluginAssetApprovalUpdate,
  selected: ReadonlySet<string>,
) {
  const catalog = new Map(plan.weights.map((weight) => [weight.path, weight]));
  const inventory = new Map(decision.inventory.map((file) => [file.path, file]));
  const files = new Map<string, { asset: Asset; weight?: Weight; present: boolean }>();
  const approved: PluginAssetApprovalUpdate["approved"] = [];
  const licenses = new Set<string>();
  const terms = new Set<string>();
  const blocked: string[] = [];
  let restricted = false;
  let presentBytes = 0;
  let missingBytes = 0;
  let missingCount = 0;
  for (const { model_id, variants, assets } of decision.descriptor.selections) {
    if (!selected.has(selectionKeyString(model_id, variants))) continue;
    approved.push({ model_id, variants });
    for (const asset of assets) {
      if (files.has(asset.path)) continue;
      const weight = catalog.get(asset.path);
      const present = sameFile(asset, inventory.get(asset.path));
      files.set(asset.path, { asset, weight, present });
      if (present) presentBytes += asset.size_bytes;
      else {
        missingBytes += asset.size_bytes;
        missingCount++;
      }
      if (
        !weight ||
        !sameFile(asset, weight) ||
        !supportedGrant(decision.descriptor.plugin_id, weight)
      ) {
        blocked.push(asset.path);
        continue;
      }
      licenses.add(weight.license);
      if (weight.license_terms) terms.add(weight.license_terms);
      if (!weight.redistributable) restricted = true;
    }
  }
  return {
    approved,
    files: Array.from(files.values()),
    licenses: Array.from(licenses),
    terms: Array.from(terms),
    localOnly: licenses.has("SAM License"),
    restricted,
    blocked,
    presentBytes,
    missingBytes,
    missingCount,
  };
}
