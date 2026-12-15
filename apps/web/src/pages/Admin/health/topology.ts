import { WINDOW_SAMPLES, type Frame, type Gpu, type Report } from "./statsFrame";

export const serviceKey = (r: Report) => r.physical_key || r.backend_id;

export interface Service {
  report: Report;
  uncertainDevice: boolean;
  samples: (NonNullable<Report["host"]> | null)[];
}

export interface Reading {
  latest: Gpu | null;
  samples: (Gpu | null)[];
  source: string | null;
}
interface Board {
  uuid: string;
  name: string;
  capacityMb: number | null;
  whole: Reading;
  slices: Map<string, Reading>;
}
export interface Machine {
  id: string | null;
  boards: Board[];
  unparentedSlices: Map<string, Reading>;
  conflict: boolean;
  services: Service[];
}

function gpuCapacityMb(gpu?: Gpu | null) {
  return gpu?.memory_total_mb ?? gpu?.total_memory_mb ?? null;
}

function hardwareId(value?: string | null) {
  if (!value) return null;
  const prefix = value.startsWith("MIG-GPU-")
    ? "MIG-GPU-"
    : value.startsWith("MIG-")
      ? "MIG-"
      : value.startsWith("GPU-")
        ? "GPU-"
        : null;
  return prefix ? prefix + value.slice(prefix.length).toLowerCase() : null;
}

function observed({ gpu_info: gpu, node_id }: Report) {
  const selector =
    node_id === undefined && gpu?.uuid_source !== "observed"
      ? hardwareId(gpu?.physical_device_token)
      : null;
  const rawDevice = hardwareId(gpu?.device_uuid);
  const device = rawDevice !== selector ? rawDevice : null;
  const board = device?.startsWith("GPU-") ? device : null;
  const rawMig = hardwareId(gpu?.mig_uuid);
  const mig = rawMig !== selector ? rawMig : null;
  const slice = mig?.startsWith("MIG-") ? mig : device?.startsWith("MIG-") ? device : null;
  return { board, slice };
}

function claims(reports: readonly Report[]) {
  const nodes = new Map<string, string>();
  const parents = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const r of reports) {
    const { board, slice } = observed(r);
    for (const id of [board, slice]) {
      if (!id) continue;
      if (r.node_identity_conflict || (r.node_id && nodes.has(id) && nodes.get(id) !== r.node_id))
        conflicts.add(id);
      else if (r.node_id) nodes.set(id, r.node_id);
    }
    if (slice && board) {
      if (parents.has(slice) && parents.get(slice) !== board) conflicts.add(slice);
      else parents.set(slice, board);
    }
  }
  return { nodes, parents, conflicts };
}

export function summarize(frames: readonly Frame[]) {
  const current = frames[frames.length - 1]?.backends ?? [];
  const latest = claims(current);
  const machines = new Map<string | null, Machine>();
  const boards = new Map<string, Board>();
  const tracks = new Map<string, Reading>();
  const services = new Map<string, Service>();
  const size = Math.min(frames.length, WINDOW_SAMPLES);
  const start = frames.length - size;
  function machine(id: string | null) {
    let m = machines.get(id);
    if (!m) {
      m = { id, services: [], boards: [], unparentedSlices: new Map(), conflict: false };
      machines.set(id, m);
    }
    return m;
  }
  function track(id: string) {
    let t = tracks.get(id);
    if (!t) {
      t = { latest: null, samples: Array(size).fill(null), source: null };
      tracks.set(id, t);
    }
    return t;
  }
  for (const r of current) {
    const { board: observedBoard, slice } = observed(r);
    const board = observedBoard ?? (slice ? latest.parents.get(slice) : null);
    const conflict =
      !!r.node_identity_conflict ||
      !!(board && latest.conflicts.has(board)) ||
      !!(slice && latest.conflicts.has(slice));
    const m = machine(conflict ? null : (r.node_id ?? null));
    m.conflict ||= conflict;
    const service: Service = {
      report: r,
      samples: Array(size).fill(null),
      uncertainDevice: !!r.gpu_info && (conflict || (!board && !slice)),
    };
    m.services.push(service);
    services.set(serviceKey(r), service);
    if (conflict) continue;
    if (board) {
      let b = boards.get(board);
      const boardName = r.gpu_info?.device_name || null;
      const capacityMb = gpuCapacityMb(r.gpu_info);
      if (!b) {
        b = {
          uuid: board,
          name: boardName ?? "GPU",
          capacityMb,
          whole: track(board),
          slices: new Map(),
        };
        boards.set(board, b);
        machine(latest.nodes.get(board) ?? m.id).boards.push(b);
      } else {
        if (b.name === "GPU" && boardName) b.name = boardName;
        if (b.capacityMb == null && capacityMb != null) b.capacityMb = capacityMb;
      }
      if (slice) b.slices.set(slice, track(slice));
    } else if (slice) {
      machine(latest.nodes.get(slice) ?? m.id).unparentedSlices.set(slice, track(slice));
    }
  }
  for (let i = start; i < frames.length; i++) {
    const frame = frames[i];
    const evidence = i === frames.length - 1 ? latest : claims(frame.backends);
    const winners = new Map<string, { at: number; id: string; source: string; gpu: Gpu }>();
    for (const r of frame.backends) {
      if (r.state !== "ok") continue;
      const s = services.get(serviceKey(r));
      if (s && r.host) s.samples[i - start] = r.host;
      const gpu = r.gpu_info;
      const { board, slice } = observed(r);
      const id = slice ?? board;
      if (
        !gpu ||
        !id ||
        !tracks.has(id) ||
        r.node_identity_conflict ||
        evidence.conflicts.has(id) ||
        (board && evidence.conflicts.has(board)) ||
        (latest.nodes.has(id) && r.node_id && latest.nodes.get(id) !== r.node_id) ||
        (slice && board && latest.parents.has(slice) && latest.parents.get(slice) !== board)
      )
        continue;
      if (
        gpu.gpu_utilization_percent == null &&
        gpu.memory_used_mb == null &&
        (slice || (gpu.gpu_temperature_celsius == null && gpu.gpu_power_watts == null))
      )
        continue;
      const at = r.timestamp == null ? Date.parse(frame.timestamp) : Date.parse(r.timestamp);
      if (!Number.isFinite(at)) continue;
      const prior = winners.get(id);
      if (!prior || at > prior.at || (at === prior.at && r.backend_id < prior.id)) {
        winners.set(id, { at, id: r.backend_id, source: r.backend_name ?? r.backend_id, gpu });
      }
    }
    for (const [id, winner] of winners) {
      const t = tracks.get(id)!;
      t.samples[i - start] = winner.gpu;
      if (i === frames.length - 1) {
        t.latest = winner.gpu;
        t.source = winner.source;
      }
    }
  }
  const ordered = [...machines.values()].sort((a, b) =>
    a.id === null ? 1 : b.id === null ? -1 : a.id.localeCompare(b.id),
  );
  for (const m of ordered) {
    m.services.sort((a, b) => serviceKey(a.report).localeCompare(serviceKey(b.report)));
    m.boards.sort((a, b) => a.uuid.localeCompare(b.uuid));
  }
  return {
    machines: ordered,
    nodes: machines.size - Number(machines.has(null)),
    boards,
    serviceCount: services.size,
  };
}
