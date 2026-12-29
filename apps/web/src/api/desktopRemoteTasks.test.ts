import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import { createTestUser } from "@/test/auth";
import type { DesktopRemoteScope, DesktopRemoteTaskSource } from "./desktopBridge";
import "./desktopBridge";

const readDesktopRemoteTasks = vi.hoisted(() => {
  let read: DesktopRemoteTaskSource;
  vi.stubGlobal("__YOAO_DESKTOP__", {
    registerRemoteTaskSource(source: DesktopRemoteTaskSource) {
      read = source;
    },
  });
  return (scope: DesktopRemoteScope) => read(scope);
});

const trainingSlot = {
  purpose: "training",
  busy: true,
  online: true,
  active_subject_id: "attempt",
};
const node = {
  node_id: "training-1",
  host: "lab.local",
  install_mode: "ssh",
  slots: [trainingSlot],
};
const registry = {
  registry_id: "registry-1",
  name: "实验室推理",
  is_remote: true,
  active_input_grants: 4,
  reachability: { model_to_input_mode: "direct_url" },
};
const job = {
  id: "batch-1",
  kind: "batch_predict",
  status: "running",
  payload: { ml_backend_id: "registry-1", task_ids: ["private"] },
};

describe("desktop managed remote tasks", () => {
  beforeEach(() => {
    useAuthStore.getState().setAuth("desktop-token", createTestUser({ role: "super_admin" }));
  });

  afterEach(() => {
    useAuthStore.getState().logout();
    vi.unstubAllGlobals();
  });

  it("matches running jobs across pages to remote registries and occupied slots to remote training nodes", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
      const url = new URL(path, "http://localhost");
      requests.push(url.pathname);
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer desktop-token");
      switch (url.pathname) {
        case "/api/v1/admin/training/nodes":
          return Response.json([
            {
              ...node,
              slots: [
                trainingSlot,
                { ...trainingSlot, purpose: "preview", active_subject_id: "preview" },
                { ...trainingSlot, revoked: true, active_subject_id: "revoked" },
                { ...trainingSlot, busy: false, active_subject_id: "idle" },
              ],
            },
            { ...node, node_id: "local", install_mode: "local" },
            { ...node, node_id: "manual-local", install_mode: "manual" },
            { ...node, node_id: "revoked", revoked: true },
          ]);
        case "/api/v1/admin/training/nodes/training-1/data-channel":
          return Response.json({ node_id: "training-1", mode: "ssh_data_channel" });
        case "/api/v1/admin/training/nodes/manual-local/data-channel":
          return Response.json({ node_id: "manual-local", mode: "colocated" });
        case "/api/v1/admin/inference-data-channels":
          return Response.json({
            items: [registry, { ...registry, registry_id: "local", is_remote: false }],
          });
        case "/api/v1/async-jobs":
          expect(url.searchParams.get("kind")).toBe("batch_predict");
          expect(url.searchParams.get("status")).toBe("running");
          return Response.json(
            url.searchParams.get("cursor") === "next"
              ? { items: [job], has_more: false }
              : {
                  items: [
                    { ...job, id: "completed", status: "completed" },
                    { ...job, id: "local", payload: { ml_backend_id: "local" } },
                    { ...job, id: "missing", payload: {} },
                  ],
                  has_more: true,
                  next_cursor: "next",
                },
          );
        default:
          throw new Error(`Unexpected request ${path}`);
      }
    });

    const result = await readDesktopRemoteTasks("all");
    expect(result.unavailable).toEqual([]);
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks).toEqual(
      expect.arrayContaining([
        {
          kind: "inference",
          taskId: "batch-1",
          nodeId: "registry-1",
          nodeLabel: "实验室推理",
          inputMode: "direct_url",
          status: "running",
        },
        {
          kind: "training",
          taskId: "attempt",
          nodeId: "training-1",
          nodeLabel: "lab.local",
          inputMode: "ssh_data_channel",
          status: "slot_occupied",
        },
      ]),
    );
    expect(requests).not.toContain("/api/v1/admin/remote-nodes");
  });

  it("keeps inaccessible sources distinct from no work and never counts input grants as jobs", async () => {
    vi.stubGlobal("fetch", async (path: string) => {
      if (path.includes("/inference-data-channels")) return Response.json({ items: [registry] });
      if (path.includes("/async-jobs")) return Response.json({ items: [], has_more: false });
      throw new TypeError("Network unavailable");
    });
    expect(await readDesktopRemoteTasks("all")).toEqual({ tasks: [], unavailable: ["training"] });
  });

  it("discards a late reply on account change and does not request administrator data as a manager", async () => {
    const fetch = vi.fn(async () => {
      useAuthStore.getState().setAuth("other", createTestUser({ role: "project_admin", id: "u2" }));
      return Response.json([node]);
    });
    vi.stubGlobal("fetch", fetch);
    expect((await readDesktopRemoteTasks("training")).tasks).toEqual([]);
    expect((await readDesktopRemoteTasks("all")).tasks).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
