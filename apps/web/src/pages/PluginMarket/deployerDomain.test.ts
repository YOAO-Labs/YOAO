import { describe, expect, it } from "vitest";
import type {
  PluginDeployerNodeOut,
  PluginDeployerStatusOut,
  PluginDeployNodeRecordOut,
} from "@/api/adminPluginDeployments";
import {
  describeDeployerNodeIssue,
  describeJobInspection,
  isDeployerNodeEligibleFor,
  isFreshPostIssuanceHeartbeat,
  mergeDeployerNodes,
} from "./deployerDomain";

function makeHeartbeat(overrides: Partial<PluginDeployerNodeOut> = {}): PluginDeployerNodeOut {
  return {
    deployment: "gpu-node-1",
    node_id: "11111111-1111-4111-8111-111111111111",
    runner_id: "runner-1",
    endpoint_host: "10.0.0.1",
    hostname: "host-1",
    transport: "http",
    online: true,
    available: true,
    reason: null,
    allowed_image_hosts: ["ghcr.io"],
    docker_network: "yoao-plugins",
    allowed_ports: [18100, 18101],
    occupied_ports: [18100],
    free_ports: [18101],
    available_gpus: [{ gpu_resource_id: "gpu-0", physical_gpu_uuid: "GPU-0" }],
    owned_installations: ["inst-1"],
    docker_available: true,
    uv_available: true,
    execution_modes: ["container", "uv_venv"],
    build_enabled: true,
    requires_inspection: false,
    active_job_id: null,
    last_seen_at: "2026-12-29T12:00:00Z",
    ...overrides,
  };
}

function makeRecord(overrides: Partial<PluginDeployNodeRecordOut> = {}): PluginDeployNodeRecordOut {
  return {
    node_id: "11111111-1111-4111-8111-111111111111",
    deployment: "gpu-node-1",
    status: "active",
    hostname: "host-1",
    endpoint_host: "10.0.0.1",
    created_at: "2026-12-29T10:00:00Z",
    updated_at: "2026-12-29T10:00:00Z",
    last_seen_at: "2026-12-29T12:00:00Z",
    revoked_at: null,
    ...overrides,
  };
}

function makeStatus(nodes: PluginDeployerNodeOut[]): PluginDeployerStatusOut {
  return {
    available: nodes.some((n) => n.available),
    allowed_image_hosts: [],
    allowed_ports: [],
    available_gpus: [],
    owned_installations: [],
    requires_inspection: nodes.some((n) => n.requires_inspection),
    nodes,
    jobs: [],
  };
}

describe("mergeDeployerNodes", () => {
  it("merges exact matching node_id and exposes capability flags", () => {
    const merged = mergeDeployerNodes(makeStatus([makeHeartbeat()]), [makeRecord()]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      deployment: "gpu-node-1",
      credentialState: "active",
      connectivity: "online",
      hasIdentityConflict: false,
      canDeployContainer: true,
      canDeployUv: true,
      canBuildImage: true,
      canRevokeCredential: true,
      ownedInstallationsCount: 1,
    });
  });

  it("keeps revoked nodes non-selectable even if a stale heartbeat exists", () => {
    const merged = mergeDeployerNodes(
      makeStatus([makeHeartbeat({ online: true, available: true })]),
      [makeRecord({ status: "revoked", revoked_at: "2026-12-29T12:01:00Z" })],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].credentialState).toBe("revoked");
    expect(merged[0].connectivity).toBe("offline");
    expect(isDeployerNodeEligibleFor(merged[0], "container")).toBe(false);
    expect(isDeployerNodeEligibleFor(merged[0], "any_online")).toBe(false);
    expect(merged[0].canRevokeCredential).toBe(false);
    expect(merged[0].canRotateCredential).toBe(true);
  });

  it("associates one legacy heartbeat for display without granting credential controls", () => {
    const heartbeat = makeHeartbeat({ node_id: null, transport: "local" });
    const record = makeRecord();
    const merged = mergeDeployerNodes(makeStatus([heartbeat]), [record]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      heartbeat,
      record,
      hasIdentityConflict: false,
      canRotateCredential: false,
      canRevokeCredential: false,
    });
    const [revoked] = mergeDeployerNodes(makeStatus([heartbeat]), [
      makeRecord({ status: "revoked" }),
    ]);
    expect(revoked.canDeployContainer).toBe(false);
    expect(revoked.canRunSshProxy).toBe(false);
  });

  it("does not associate an ambiguous legacy heartbeat by name", () => {
    const first = makeHeartbeat({ node_id: null });
    const second = makeHeartbeat({ node_id: null, runner_id: "another" });
    const merged = mergeDeployerNodes(makeStatus([first, second]), [makeRecord()]);
    expect(merged).toHaveLength(3);
    for (const node of merged) {
      expect(node.hasIdentityConflict).toBe(true);
      expect(node.canDeployUv).toBe(false);
      expect(node.canRotateCredential).toBe(false);
    }
  });

  it("never merges distinct node_ids sharing one deployment name and flags identity conflict", () => {
    const rec = makeRecord({ node_id: "11111111-1111-4111-8111-111111111111" });
    const hb = makeHeartbeat({ node_id: "22222222-2222-4222-8222-222222222222" });
    const merged = mergeDeployerNodes(makeStatus([hb]), [rec]);
    expect(merged).toHaveLength(2);
    for (const item of merged) {
      expect(item.hasIdentityConflict).toBe(true);
      expect(item.canDeployContainer).toBe(false);
      expect(item.canRevokeCredential).toBe(false);
      expect(item.canRotateCredential).toBe(false);
    }
  });

  it("distinguishes waiting_for_first_heartbeat from offline and leaves unobserved counts null", () => {
    const waitingRec = makeRecord({
      node_id: "aaaa1111-1111-4111-8111-111111111111",
      deployment: "new-node",
      last_seen_at: null,
    });
    const offlineRec = makeRecord({
      node_id: "bbbb1111-1111-4111-8111-111111111111",
      deployment: "old-node",
      last_seen_at: "2026-12-28T00:00:00Z",
    });
    const merged = mergeDeployerNodes(makeStatus([]), [waitingRec, offlineRec]);
    const byDep = Object.fromEntries(merged.map((m) => [m.deployment, m]));
    expect(byDep["new-node"].connectivity).toBe("waiting_for_first_heartbeat");
    expect(byDep["new-node"].ownedInstallationsCount).toBeNull();
    expect(byDep["old-node"].connectivity).toBe("offline");
    expect(byDep["old-node"].ownedInstallationsCount).toBeNull();
  });

  it("treats failed ledger fetch as unknown credential state rather than unpaired", () => {
    const hb = makeHeartbeat({ node_id: null, transport: "local" });
    const merged = mergeDeployerNodes(makeStatus([hb]), null, { ledgerFailed: true });
    expect(merged[0].credentialState).toBe("unknown");
    expect(merged[0].canRevokeCredential).toBe(false);
    expect(merged[0].canDeployContainer).toBe(false);
    expect(merged[0].canRunSshProxy).toBe(false);
  });

  it("marks online node without docker or uv as non-deployable and preserves offline + inspection", () => {
    const noRuntime = makeHeartbeat({
      deployment: "empty-node",
      node_id: "cccc1111-1111-4111-8111-111111111111",
      docker_available: false,
      uv_available: false,
      execution_modes: [],
      available: false,
    });
    const offlineLocked = makeHeartbeat({
      deployment: "locked-offline",
      node_id: "dddd1111-1111-4111-8111-111111111111",
      online: false,
      available: false,
      requires_inspection: true,
    });
    const merged = mergeDeployerNodes(makeStatus([noRuntime, offlineLocked]), []);
    const byDep = Object.fromEntries(merged.map((m) => [m.deployment, m]));
    expect(byDep["empty-node"].hasRuntimeEnvironment).toBe(false);
    expect(byDep["empty-node"].canDeployContainer).toBe(false);
    expect(describeDeployerNodeIssue(byDep["empty-node"], "container")).toContain("运行环境");
    expect(byDep["locked-offline"].connectivity).toBe("offline");
    expect(byDep["locked-offline"].requiresInspection).toBe(true);
  });

  it("keeps active_job_id informative without making an available node ineligible", () => {
    const busy = makeHeartbeat({ active_job_id: "job-123", available: true });
    const merged = mergeDeployerNodes(makeStatus([busy]), [makeRecord()]);
    expect(merged[0].activeJobId).toBe("job-123");
    expect(merged[0].canDeployContainer).toBe(true);
  });
});

describe("isFreshPostIssuanceHeartbeat", () => {
  it("requires a matching online HTTP heartbeat strictly after issuance", () => {
    const issuedAt = Date.parse("2026-12-29T12:00:00Z");
    const nodeId = "11111111-1111-4111-8111-111111111111";
    expect(isFreshPostIssuanceHeartbeat(makeHeartbeat(), nodeId, issuedAt)).toBe(false);
    expect(
      isFreshPostIssuanceHeartbeat(
        makeHeartbeat({ node_id: nodeId, last_seen_at: "2026-12-29T12:00:05Z" }),
        nodeId,
        issuedAt,
      ),
    ).toBe(true);
    expect(
      isFreshPostIssuanceHeartbeat(
        makeHeartbeat({ node_id: nodeId, last_seen_at: "2026-12-29T11:59:59Z" }),
        nodeId,
        issuedAt,
      ),
    ).toBe(false);
    expect(
      isFreshPostIssuanceHeartbeat(
        makeHeartbeat({ node_id: null, last_seen_at: "2026-12-29T12:05:00Z" }),
        nodeId,
        issuedAt,
      ),
    ).toBe(false);
    expect(
      isFreshPostIssuanceHeartbeat(
        makeHeartbeat({
          node_id: nodeId,
          transport: "local",
          last_seen_at: "2026-12-29T12:05:00Z",
        }),
        nodeId,
        issuedAt,
      ),
    ).toBe(false);
  });
});

describe("describeJobInspection", () => {
  it("classifies all four inspection kinds accurately", () => {
    expect(
      describeJobInspection({
        action: "deploy_inference_container",
        requires_inspection: true,
        inspection_kind: "manual_acknowledge",
        can_acknowledge: true,
      })?.canAcknowledge,
    ).toBe(true);
    expect(
      describeJobInspection({
        action: "deploy_inference_ssh",
        requires_inspection: true,
        inspection_kind: "ssh_launch_pending",
        can_acknowledge: false,
      })?.actionType,
    ).toBe("ssh_recovery");
    expect(
      describeJobInspection({
        action: "update_inference_plugin",
        requires_inspection: true,
        inspection_kind: "cutover_pending",
        can_acknowledge: false,
      })?.actionType,
    ).toBe("wait_cutover");
    expect(
      describeJobInspection({
        action: "recover_inference_container",
        requires_inspection: true,
        inspection_kind: "recovery_governance",
        can_acknowledge: false,
      })?.actionType,
    ).toBe("instance_governance");
  });
});
