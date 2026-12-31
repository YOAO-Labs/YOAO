import { createRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  authApi,
  DEFAULT_WORKBENCH_PREFERENCES,
  type MeResponse,
  type UserPreferences,
} from "@/api/auth";
import { useAuthStore } from "@/stores/authStore";
import { userPreferencesQueryKey } from "../state/useUserPreferences";
import { workspaceStorageKey } from "../state/useWorkbenchWorkspaceLayout";
import { WorkbenchDockWorkspace } from "./WorkbenchDockWorkspace";
import { createWorkspacePreset } from "./workbenchLayoutPresets";
import { PANEL_IDS, WORKSPACE_SCHEMA_VERSION } from "./workbenchLayoutSnapshot";
import type {
  WorkbenchPanelSlots,
  WorkbenchWorkspaceCommands,
  WorkbenchWorkspaceState,
} from "./workbenchPanelRegistry";

const A = "11111111-1111-1111-1111-111111111111:qc_summary";
const B = "22222222-2222-2222-2222-222222222222:qc_summary";
const context = "annotate:image";
const userId = "layout-owner";

it("hydrates shared plugin tabs, saves explicit selection, and publishes applied or reset presets", async () => {
  const client = new QueryClient();
  const originalAuth = useAuthStore.getState();
  useAuthStore.getState().setAuth("layout-token", { id: userId } as MeResponse);
  const original = { activePanelKey: B, tabOrder: [B, A] };
  const selected = { activePanelKey: A, tabOrder: [A, B] };
  const preferences: UserPreferences = {
    ai: {},
    ui: {},
    namedPresetsRevision: "14",
    workbench: {
      ...DEFAULT_WORKBENCH_PREFERENCES,
      layout: {
        ...DEFAULT_WORKBENCH_PREFERENCES.layout,
        workspace: {
          engine: "dockview@8",
          contexts: {
            [context]: {
              schemaVersion: WORKSPACE_SCHEMA_VERSION,
              snapshot: { ...createWorkspacePreset("standard"), pluginHost: original },
            },
          },
        },
      },
    },
  };
  client.setQueryData(userPreferencesQueryKey(userId), preferences);
  const save = vi.spyOn(authApi, "updatePreferences").mockResolvedValue(preferences);
  const saveNamed = vi.spyOn(authApi, "updateNamedPresets").mockResolvedValue(preferences);
  const commands = createRef<WorkbenchWorkspaceCommands>();
  let current: WorkbenchWorkspaceState | undefined;
  const slots = Object.fromEntries(PANEL_IDS.map((id) => [id, null])) as WorkbenchPanelSlots;
  const view = render(
    <QueryClientProvider client={client}>
      <WorkbenchDockWorkspace
        context={context}
        legacy={{}}
        commandsRef={commands}
        trackWorkbenchAvailable
        pluginPanelAvailable
        availablePluginPanelKeys={[A, B]}
        slots={slots}
        onStateChange={(state) => {
          current = state;
        }}
        renderTopbar={(_menu, _view, settings) => settings}
      />
    </QueryClientProvider>,
  );
  try {
    await waitFor(() => expect(current?.disabled).toBe(false));
    expect(current?.pluginLayout?.pluginHost).toEqual(original);
    act(() => commands.current!.setPluginHostState(selected));
    expect(current?.pluginLayout?.pluginHost).toEqual(selected);
    expect(JSON.parse(localStorage.getItem(workspaceStorageKey(userId, context))!)).toMatchObject({
      snapshot: { pluginHost: selected },
    });
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0].workbench?.layout?.workspace?.contexts?.[context]).toMatchObject({
      snapshot: { pluginHost: selected },
    });

    fireEvent.change(view.getByLabelText("预设名称"), { target: { value: "检查" } });
    fireEvent.click(view.getByRole("button", { name: "保存当前布局" }));
    const apply = await view.findByRole("button", { name: "应用" });
    const written = saveNamed.mock.calls[0][0];
    expect(written.namedPresetsRevision).toBe("14");
    expect(Object.values(written.workbench.layout.workspace.namedPresets)).toMatchObject([
      { name: "检查", context, snapshot: { pluginHost: selected } },
    ]);
    fireEvent.click(view.getByRole("button", { name: "重置为标准布局" }));
    expect(current?.pluginLayout?.pluginHost).toBeUndefined();
    fireEvent.click(apply);
    expect(current?.pluginLayout?.pluginHost).toEqual(selected);
    expect(current?.disabled).toBe(false);
  } finally {
    await act(async () => view.unmount());
    save.mockRestore();
    saveNamed.mockRestore();
    client.clear();
    useAuthStore.setState(originalAuth);
  }
});
