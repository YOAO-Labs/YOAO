import { authSessionToken, useAuthStore } from "@/stores/authStore";
import { adminInferenceDataChannelsApi } from "./adminInferenceDataChannels";
import { adminTrainingNodesApi } from "./adminTrainingNodes";
import { asyncJobsApi } from "./asyncJobs";
import type { DesktopManagedRemoteTask, DesktopRemoteTaskSource } from "./desktopBridge";

async function inferenceTasks(signal: AbortSignal): Promise<DesktopManagedRemoteTask[]> {
  const { items } = await adminInferenceDataChannelsApi.listChannels(true, signal);
  const remote = new Map(
    items.filter((item) => item.is_remote).map((item) => [item.registry_id, item]),
  );
  const tasks: DesktopManagedRemoteTask[] = [];
  if (!remote.size) return tasks;
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await asyncJobsApi.list({
      kind: "batch_predict",
      status: "running",
      include_total: false,
      limit: 200,
      cursor,
      signal,
    });
    for (const job of page.items) {
      if (job.kind !== "batch_predict" || job.status !== "running") continue;
      const id = job.payload.ml_backend_id;
      const channel = typeof id === "string" ? remote.get(id) : undefined;
      if (!channel || channel.reachability.model_to_input_mode === "colocated") continue;
      tasks.push({
        kind: "inference",
        taskId: job.id,
        nodeId: channel.registry_id,
        nodeLabel: channel.name,
        inputMode: channel.reachability.model_to_input_mode,
        status: job.status,
      });
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return tasks;
}

async function trainingTasks(signal: AbortSignal): Promise<DesktopManagedRemoteTask[]> {
  const nodes = await adminTrainingNodesApi.listNodes();
  signal.throwIfAborted();
  const tasks = await Promise.all(
    nodes.map(async (node) => {
      const assignments: DesktopManagedRemoteTask[] = [];
      if (node.revoked || node.install_mode === "local") return assignments;
      let mode: DesktopManagedRemoteTask["inputMode"] | undefined;
      for (const slot of node.slots) {
        if (slot.purpose !== "training" || slot.revoked || !slot.busy || !slot.active_subject_id) {
          continue;
        }
        if (!mode) {
          const channel = await adminTrainingNodesApi.getChannel(node.node_id, signal);
          if (channel.mode === "colocated") break;
          mode = channel.mode;
        }
        assignments.push({
          kind: "training",
          taskId: slot.active_subject_id,
          nodeId: node.node_id,
          nodeLabel: node.host,
          inputMode: mode,
          status: slot.online ? "slot_occupied" : "heartbeat_missing",
        });
      }
      return assignments;
    }),
  );
  return tasks.flat();
}

const readers = { inference: inferenceTasks, training: trainingTasks };

export const readDesktopRemoteTasks: DesktopRemoteTaskSource = async (scope) => {
  const { session } = useAuthStore.getState();
  if (
    session.status !== "authenticated" ||
    session.loggingOut ||
    session.user.role !== "super_admin"
  ) {
    return { tasks: [], unavailable: [] };
  }
  const owner = { userId: session.user.id, sessionId: session.sessionId };
  const controller = new AbortController();
  const unsubscribe = useAuthStore.subscribe(({ session: current }) => {
    if (current !== session) controller.abort();
  });
  try {
    const kinds: DesktopManagedRemoteTask["kind"][] =
      scope === "all" ? ["inference", "training"] : [scope];
    const results = await Promise.allSettled(kinds.map((kind) => readers[kind](controller.signal)));
    if (controller.signal.aborted || authSessionToken(owner) !== session.token) {
      return { tasks: [], unavailable: [] };
    }
    return {
      tasks: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
      unavailable: kinds.filter((_, index) => results[index].status === "rejected"),
    };
  } finally {
    unsubscribe();
  }
};
