import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  MAX_GLOBS_PER_LIST,
  buildIncludeGlobsFromFormats,
  defaultSelectedFormatIds,
  resolveModalityCapability,
  toCaseInsensitiveGlob,
  validateGlobRules,
} from "./datasetSourcePresets";
import { ScanNodeSelector, validateManualScanNode } from "./ScanNodeSelector";
import { StorageLocationDirectoryBrowser } from "./StorageLocationDirectoryBrowser";
import { InlineCreateStorageLocationModal } from "@/components/connections/InlineCreateStorageLocationModal";
import { StorageConnectionForm } from "@/components/connections/StorageConnectionsPanel";
import { datasetSourcesApi } from "@/api/datasetSources";
import { storageConnectionsApi } from "@/api/storageConnections";
import { useAuthStore } from "@/stores/authStore";

function wrap(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

describe("Slice 3: datasetSourcePresets", () => {
  it("generates case-insensitive fnmatchcase character-class globs", () => {
    expect(toCaseInsensitiveGlob(".jpg")).toBe("*.[jJ][pP][gG]");
    expect(toCaseInsensitiveGlob("mp4")).toBe("*.[mM][pP]4");
    expect(toCaseInsensitiveGlob(".PCD")).toBe("*.[pP][cC][dD]");
  });

  it("excludes BMP/TIFF from image defaults and rejects wildcard bypass or other modality", () => {
    const imgCap = resolveModalityCapability(undefined, "image");
    const defaultIds = defaultSelectedFormatIds(imgCap);
    const globs = buildIncludeGlobsFromFormats(imgCap, defaultIds);
    expect(globs).toEqual([
      "*.[jJ][pP][gG]",
      "*.[jJ][pP][eE][gG]",
      "*.[pP][nN][gG]",
      "*.[wW][eE][bB][pP]",
    ]);
    expect(globs.join(",")).not.toMatch(/bmp|tif/i);

    const wildcardCheck = validateGlobRules(["*"], [], "image");
    expect(wildcardCheck.valid).toBe(false);

    const otherCheck = validateGlobRules(["*.txt"], [], "other");
    expect(otherCheck.valid).toBe(false);

    const tooMany = Array.from({ length: MAX_GLOBS_PER_LIST + 1 }, (_, i) => `*.ext${i}`);
    expect(validateGlobRules(tooMany, [], "image").valid).toBe(false);
    expect(validateGlobRules(["*.png"], tooMany, "image").valid).toBe(false);
  });

  it("builds explicit multimodal globs within the 20-glob cap without unconditional *", () => {
    const cap = resolveModalityCapability(undefined, "multimodal");
    const globs = buildIncludeGlobsFromFormats(cap, defaultSelectedFormatIds(cap));
    expect(globs.length).toBeGreaterThan(0);
    expect(globs.length).toBeLessThanOrEqual(MAX_GLOBS_PER_LIST);
    expect(globs).not.toContain("*");
  });
});

describe("Slice 3: ScanNodeSelector", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuthStore.setState({
      sessionId: "sess-1",
      user: { id: "u-1", name: "admin", email: "a@b.c", role: "project_admin" } as never,
    });
  });

  it("rejects api, worker:, and agent: prefixes in manual scan node validation", () => {
    expect(validateManualScanNode("api")).not.toBeNull();
    expect(validateManualScanNode("worker:celery@n1")).not.toBeNull();
    expect(validateManualScanNode("agent:123")).not.toBeNull();
    expect(validateManualScanNode("celery@scan-worker-1")).toBeNull();
  });

  it("silently auto-binds a single online usable worker and hides the dropdown", async () => {
    vi.spyOn(datasetSourcesApi, "scanNodes").mockResolvedValue({
      location_id: "loc-1",
      location_kind: "filesystem",
      discovery_status: "ok",
      status: "ready",
      default_node_id: "celery@worker-1",
      measured_at: "2026-12-21T00:00:00Z",
      nodes: [
        {
          node_id: "celery@worker-1",
          online: true,
          usable: true,
          verified: true,
          needs_probe: false,
          probe_ok: true,
          probe_status: "verified",
        },
      ],
    });

    const onChange = vi.fn();
    render(wrap(<ScanNodeSelector locationId="loc-1" value="" onChange={onChange} />));

    await waitFor(() => expect(onChange).toHaveBeenCalledWith("celery@worker-1"));
    expect(screen.getByTestId("scan-node-auto-bound")).toHaveTextContent("celery@worker-1");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("shows explicit select for multiple unverified candidates without guessing", async () => {
    vi.spyOn(datasetSourcesApi, "scanNodes").mockResolvedValue({
      location_id: "loc-2",
      location_kind: "s3",
      discovery_status: "ok",
      status: "multiple_unverified",
      default_node_id: null,
      measured_at: "2026-12-21T00:00:00Z",
      nodes: [
        {
          node_id: "celery@worker-a",
          online: true,
          usable: true,
          verified: false,
          needs_probe: true,
          probe_ok: false,
          probe_status: "unprobed",
        },
        {
          node_id: "celery@worker-b",
          online: true,
          usable: true,
          verified: false,
          needs_probe: true,
          probe_ok: false,
          probe_status: "unprobed",
        },
      ],
    });

    const onChange = vi.fn();
    render(wrap(<ScanNodeSelector locationId="loc-2" value="" onChange={onChange} />));

    const select = await screen.findByRole("combobox", { name: "扫描节点" });
    expect(select).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows Agent offline alert and clears node selection", async () => {
    vi.spyOn(datasetSourcesApi, "scanNodes").mockResolvedValue({
      location_id: "loc-agent",
      location_kind: "agent",
      discovery_status: "ok",
      status: "access_endpoint_offline",
      default_node_id: null,
      measured_at: "2026-12-21T00:00:00Z",
      access_endpoint: {
        kind: "agent",
        agent_name: "edge-01",
        online: false,
        root_qualified: true,
        state: "offline",
        reason_code: "agent_offline",
        measured_at: "2026-12-21T00:00:00Z",
      },
      nodes: [],
    });

    const onChange = vi.fn();
    render(
      wrap(<ScanNodeSelector locationId="loc-agent" value="celery@old-node" onChange={onChange} />),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("edge-01");
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(""));
  });
});

describe("Slice 3: StorageLocationDirectoryBrowser", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuthStore.setState({
      sessionId: "sess-1",
      user: { id: "u-1", name: "admin", email: "a@b.c", role: "project_admin" } as never,
    });
  });

  it("syncs manual input and directory clicks and ignores stale responses on location switch", async () => {
    const slowResolver: {
      fn:
        | ((v: { entries: { name: string; relative_path: string }[]; next_cursor: null }) => void)
        | null;
    } = { fn: null };
    vi.spyOn(datasetSourcesApi, "browse").mockImplementation((locId) => {
      if (locId === "loc-1") {
        return new Promise((resolve) => {
          slowResolver.fn = resolve;
        });
      }
      return Promise.resolve({
        entries: [{ name: "cam_front", relative_path: "cam_front" }],
        next_cursor: null,
      });
    });

    const onChange = vi.fn();
    const { rerender } = render(
      wrap(
        <StorageLocationDirectoryBrowser
          locationId="loc-1"
          locationKind="s3"
          relativePath=""
          onRelativePathChange={onChange}
        />,
      ),
    );

    rerender(
      wrap(
        <StorageLocationDirectoryBrowser
          locationId="loc-2"
          locationKind="filesystem"
          relativePath=""
          onRelativePathChange={onChange}
        />,
      ),
    );

    slowResolver.fn?.({
      entries: [{ name: "stale_dir", relative_path: "stale_dir" }],
      next_cursor: null,
    });

    const dirBtn = await screen.findByRole("button", { name: "cam_front" });
    expect(screen.queryByRole("button", { name: "stale_dir" })).toBeNull();
    fireEvent.click(dirBtn);
    expect(onChange).toHaveBeenCalledWith("cam_front");
  });
});

describe("Slice 3: InlineCreateStorageLocationModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAuthStore.setState({
      sessionId: "sess-1",
      user: { id: "u-1", name: "pm", email: "pm@b.c", role: "project_admin" } as never,
    });
  });

  function renderSftpForm() {
    const onLocationReady = vi.fn();
    render(
      wrap(
        <InlineCreateStorageLocationModal
          open
          onClose={vi.fn()}
          onLocationReady={onLocationReady}
        />,
      ),
    );
    fireEvent.change(screen.getByPlaceholderText("external-data"), {
      target: { value: "unqualified-sftp" },
    });
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "sftp" } });
    fireEvent.change(screen.getByPlaceholderText("sftp.example.local"), {
      target: { value: "sftp.example.local" },
    });
    fireEvent.change(screen.getByPlaceholderText("annotator"), {
      target: { value: "u" },
    });
    fireEvent.change(screen.getByPlaceholderText("password"), { target: { value: "secret-pass" } });
    return onLocationReady;
  }

  it("keeps custom SFTP paths editable outside the mount wizard", () => {
    const onSubmit = vi.fn();
    render(
      <StorageConnectionForm
        isSuper
        initialValues={{
          name: "external-data",
          kind: "sftp",
          scope: "owner",
          config: { host: "sftp.example.local", username: "u" },
        }}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.change(screen.getByLabelText("Base path"), { target: { value: "/incoming" } });
    fireEvent.change(screen.getByPlaceholderText("password"), { target: { value: "secret-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "新建连接器" }));
    expect(onSubmit.mock.calls[0][0].config.base_path).toBe("/incoming");
  });

  it("reuses a UUID on SFTP retry without randomUUID", async ({ onTestFinished }) => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error("连接中断"));
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    vi.stubGlobal("fetch", request);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    renderSftpForm();
    const submit = screen.getByRole("button", { name: "创建并选中" });
    fireEvent.click(submit);
    await screen.findByText("连接中断");
    fireEvent.click(submit);
    await screen.findByText("连接中断");

    const keys = request.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get("Idempotency-Key"),
    );
    expect(keys[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(keys).toEqual([keys[0], keys[0]]);
  });

  it("hides filesystem directory registration tab for project_admin and preserves unqualified SFTP without selecting it", async () => {
    const createSpy = vi.spyOn(storageConnectionsApi, "create").mockResolvedValue({
      id: "conn-1",
      name: "unqualified-sftp",
      kind: "sftp",
      scope: "owner",
      config: { host: "sftp.example.com", username: "u", auth_type: "password" },
      revision: 1,
      secret_set: true,
      created_at: "2026-12-21T00:00:00Z",
      updated_at: "2026-12-21T00:00:00Z",
      project_id: null,
      created_by: "u-1",
      location_id: "loc-sftp-1",
    });
    vi.spyOn(datasetSourcesApi, "location").mockResolvedValue({
      id: "loc-sftp-1",
      name: "unqualified-sftp",
      kind: "sftp",
      config_revision: 1,
      enabled: true,
      connection_id: "conn-1",
      declared_capabilities: { reference: false },
      reference_denial_code: "sftp_root_not_qualified",
    });

    const onLocationReady = renderSftpForm();
    expect(screen.queryByRole("tab", { name: "受控服务器目录" })).toBeNull();
    expect(screen.queryByLabelText("Base path")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "创建并选中" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("STORAGE_SFTP_ROOTS");
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0][0].config.base_path).toBe("/");
    expect(onLocationReady).not.toHaveBeenCalled();
  });
});
