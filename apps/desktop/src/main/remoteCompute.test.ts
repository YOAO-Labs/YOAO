import { describe, expect, it, vi } from "vitest";
import {
  parseManagedRemoteTasks,
  RemoteComputeCoordinator,
  type RemoteAttemptObservation,
} from "./remoteCompute.js";

const FP_A = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const FP_B = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

describe("D4b RemoteComputeCoordinator", () => {
  it("assesses managed work without granting SSH access, retaining it, or trusting alleged leases", () => {
    const coord = new RemoteComputeCoordinator();
    const tasks = parseManagedRemoteTasks([
      {
        kind: "training",
        taskId: "attempt",
        nodeId: "remote",
        nodeLabel: "Lab",
        status: "slot_occupied",
        inputMode: "direct_url",
        leaseExpiresAtMs: Number.MAX_SAFE_INTEGER,
        transportMode: "bidirectional_lan",
        dataGrantActive: true,
      },
      {
        kind: "inference",
        taskId: "batch",
        nodeId: "model",
        nodeLabel: "Detector",
        status: "running",
        inputMode: "ssh_data_channel",
      },
    ]);
    const snapshot = coord.getSnapshot(tasks);
    expect(snapshot.nodes).toEqual([]);
    expect(snapshot.tasks.map((task) => task.taskId)).toEqual(["attempt", "batch"]);
    expect(snapshot.tasks[0]).not.toHaveProperty("leaseExpiresAtMs");
    expect(snapshot.tasks[0]).not.toHaveProperty("dataGrantActive");
    for (const trigger of ["suspend", "quit"] as const) {
      const notices = coord.evaluateContinuity(trigger, tasks);
      expect(notices.map((notice) => notice.taskId)).toEqual(["attempt", "batch"]);
      for (const notice of notices) {
        expect(notice).toMatchObject({
          trigger,
          canContinueOffline: null,
          preservesRemoteLogsAndCheckpoints: null,
          stopsUserManagedRemoteServices: false,
          blocksLocalAnnotation: false,
        });
      }
    }
    expect(coord.getSnapshot().tasks).toEqual([]);
    expect(coord.evaluateContinuity("quit")).toEqual([]);
    expect(() => coord.reconnectNode("remote", FP_A)).toThrow();
    expect(() => parseManagedRemoteTasks([{ ...tasks[0], status: "completed" }])).toThrow(
      TypeError,
    );
  });

  it("reuses pairing on matching fingerprint, disables on mismatch, and separates SSH disconnect from unbind", () => {
    const coord = new RemoteComputeCoordinator({ now: () => 1_000_000 });
    const paired = coord.pairNode({
      nodeId: "dell-4060",
      label: "Lab RTX 4060",
      host: "dell.local",
      port: 22,
      fingerprint: FP_A,
    });
    expect(paired.pairingState).toBe("paired");
    expect(paired.localManagementExposed).toBe(false);

    const sameReconnect = coord.reconnectNode("dell-4060", FP_A);
    expect(sameReconnect.ok).toBe(true);
    expect(sameReconnect.reusedPairing).toBe(true);

    const mismatch = coord.reconnectNode("dell-4060", FP_B);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.node.pairingState).toBe("fingerprint_changed");
    expect(() =>
      coord.registerTask({
        taskId: "t-blocked",
        attemptId: "a1",
        attemptGeneration: 1,
        nodeId: "dell-4060",
        kind: "training",
        transportMode: "bidirectional_lan",
        leaseExpiresAtMs: 2_000_000,
        totalBytes: 1024,
      }),
    ).toThrow();

    const confirmed = coord.confirmFingerprintChange("dell-4060", FP_B);
    expect(confirmed.pairingState).toBe("paired");
    expect(confirmed.pinnedFingerprint).toBe(FP_B);

    const sshDropped = coord.handleManagementSshDisconnect("dell-4060");
    expect(sshDropped.managementSshConnected).toBe(false);
    expect(sshDropped.dataGrantActive).toBe(true);

    const offlineUnbound = coord.unbindNode("dell-4060", { remoteReachable: false });
    expect(offlineUnbound.dataGrantActive).toBe(false);
    expect(offlineUnbound.pairingState).toBe("unpaired_pending_cleanup");
    expect(offlineUnbound.pendingRemoteCleanup).toBe(true);
  });

  it("explains offline continuity before suspend/quit without stopping remote services or blocking local annotation", () => {
    let nowMs = 1_000_000;
    const coord = new RemoteComputeCoordinator({ now: () => nowMs });
    coord.pairNode({
      nodeId: "dell-4060",
      label: "Lab RTX 4060",
      host: "dell.local",
      port: 22,
      fingerprint: FP_A,
    });

    coord.registerTask({
      taskId: "t-lan",
      attemptId: "att-1",
      attemptGeneration: 1,
      nodeId: "dell-4060",
      kind: "training",
      transportMode: "bidirectional_lan",
      leaseExpiresAtMs: nowMs + 600_000,
      totalBytes: 10_000,
      datasetCacheHit: true,
    });
    coord.registerTask({
      taskId: "t-ssh",
      attemptId: "att-2",
      attemptGeneration: 1,
      nodeId: "dell-4060",
      kind: "training",
      transportMode: "outbound_ssh_only",
      leaseExpiresAtMs: nowMs + 600_000,
      totalBytes: 10_000,
    });

    const notices = coord.handleSystemSuspend();
    const lanNotice = notices.find((n) => n.taskId === "t-lan")!;
    const sshNotice = notices.find((n) => n.taskId === "t-ssh")!;
    expect(lanNotice.canContinueOffline).toBe(true);
    expect(lanNotice.stopsUserManagedRemoteServices).toBe(false);
    expect(lanNotice.blocksLocalAnnotation).toBe(false);
    expect(sshNotice.canContinueOffline).toBe(false);
    expect(sshNotice.preservesRemoteLogsAndCheckpoints).toBe(true);

    const quitNotices = coord.evaluateContinuity("quit");
    expect(quitNotices.every((n) => n.stopsUserManagedRemoteServices === false)).toBe(true);
    expect(coord.getSnapshot().localAnnotationBlocked).toBe(false);
  });

  it("deduplicates concurrent wakes, rejects stale responses, handles auth expiry, resumes pending artifacts, and respects cancel races", async () => {
    let nowMs = 1_000_000;
    const coord = new RemoteComputeCoordinator({ now: () => nowMs });
    coord.pairNode({
      nodeId: "dell-4060",
      label: "Lab RTX 4060",
      host: "dell.local",
      port: 22,
      fingerprint: FP_A,
    });
    coord.registerTask({
      taskId: "t-train",
      attemptId: "att-gen2",
      attemptGeneration: 2,
      nodeId: "dell-4060",
      kind: "training",
      transportMode: "outbound_ssh_only",
      leaseExpiresAtMs: nowMs + 300_000,
      totalBytes: 50_000,
      datasetCacheHit: true,
    });

    const staleOutcome = await coord.reconcileTaskOnWake("t-train", async () => ({
      taskId: "t-train",
      attemptId: "att-gen1",
      attemptGeneration: 1,
      remoteState: "completed",
      leaseExpiresAtMs: nowMs + 100_000,
      hasCheckpoint: true,
      pendingArtifactBytes: 0,
    }));
    expect(staleOutcome.action).toBe("ignored_stale_response");
    expect(staleOutcome.autoRestartedTraining).toBe(false);

    const authExpired = await coord.reconcileTaskOnWake("t-train", async () => ({
      taskId: "t-train",
      attemptId: "att-gen2",
      attemptGeneration: 2,
      remoteState: "running",
      leaseExpiresAtMs: nowMs + 100_000,
      hasCheckpoint: true,
      pendingArtifactBytes: 4096,
      credentialExpired: true,
    }));
    expect(authExpired.action).toBe("reauth_required");
    expect(authExpired.autoRestartedTraining).toBe(false);

    const probeSpy = vi.fn(async (): Promise<RemoteAttemptObservation> => {
      await new Promise((r) => setTimeout(r, 15));
      return {
        taskId: "t-train",
        attemptId: "att-gen2",
        attemptGeneration: 2,
        remoteState: "completed_pending_artifacts",
        leaseExpiresAtMs: nowMs + 100_000,
        hasCheckpoint: true,
        pendingArtifactBytes: 8192,
      };
    });
    const [w1, w2] = await Promise.all([
      coord.reconcileTaskOnWake("t-train", probeSpy),
      coord.reconcileTaskOnWake("t-train", probeSpy),
    ]);
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(w1.action).toBe("resume_artifact_upload");
    expect(w2.action).toBe("resume_artifact_upload");
    expect(w1.autoRestartedTraining).toBe(false);

    nowMs += 900_000;
    const expiredLease = await coord.reconcileTaskOnWake("t-train", async () => ({
      taskId: "t-train",
      attemptId: "att-gen2",
      attemptGeneration: 2,
      remoteState: "expired",
      leaseExpiresAtMs: nowMs - 1_000,
      hasCheckpoint: true,
      pendingArtifactBytes: 0,
    }));
    expect(expiredLease.action).toBe("guide_recovery");
    expect(expiredLease.autoRestartedTraining).toBe(false);

    const cancelWakePromise = coord.reconcileTaskOnWake("t-train", async () => {
      await new Promise((r) => setTimeout(r, 20));
      return {
        taskId: "t-train",
        attemptId: "att-gen2",
        attemptGeneration: 2,
        remoteState: "completed",
        leaseExpiresAtMs: nowMs + 100_000,
        hasCheckpoint: true,
        pendingArtifactBytes: 0,
      };
    });
    coord.cancelTask("t-train");
    const afterCancel = await cancelWakePromise;
    expect(afterCancel.action).toBe("ignored_cancelled");
  });
});
