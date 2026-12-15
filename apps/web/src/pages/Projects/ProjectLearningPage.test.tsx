import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectLearningAutomationPage } from "./ProjectLearningAutomationPage";
import { ProjectLearningDataPage } from "./ProjectLearningDataPage";
import { ProjectLearningExperimentsPage } from "./ProjectLearningExperimentsPage";
import { ProjectLearningModelsPage } from "./ProjectLearningModelsPage";
import { ProjectLearningPage } from "./ProjectLearningRoute";

vi.mock("@/hooks/useProjects", () => ({
  useProject: () => ({
    data: {
      id: "proj-1",
      name: "COCO8 在线训练",
      display_id: "P-COCO8",
      data_type: "image",
      tool_bindings: {
        bbox: { enabled: true, classes: [{ name: "person" }] },
        region: { enabled: false, classes: [] },
      },
    },
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/useDatasets", () => ({
  useProjectDatasets: () => ({ data: [], isPending: false }),
}));

vi.mock("./ProjectTrainingPanel", () => ({
  ProjectTrainingPanel: () => (
    <section>
      <h1>训练实验</h1>
    </section>
  ),
}));

vi.mock("./ProjectModelsPanel", () => ({
  ProjectModelsPanel: () => (
    <section>
      <h1>模型与发布</h1>
    </section>
  ),
}));

vi.mock("./ProjectLearningPolicyPanel", () => ({
  ProjectLearningPolicyPanel: () => (
    <section>
      <h1>自动训练</h1>
    </section>
  ),
}));

vi.mock("@/api/trainingDatasets", () => ({
  trainingDatasetsApi: {
    list: vi.fn().mockResolvedValue({ items: [], has_more: false, next_cursor: null, total: 0 }),
    taskDatasets: vi.fn().mockResolvedValue({ items: [], unrecognized_version_count: 0 }),
    unrecognizedVersions: vi
      .fn()
      .mockResolvedValue({ items: [], has_more: false, next_cursor: null, total: 0 }),
  },
}));

vi.mock("@/api/batches", () => ({
  batchesApi: {
    list: vi.fn().mockResolvedValue([]),
  },
}));

function LocationEcho() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderRoute(initialEntry: string) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationEcho />
        <Routes>
          <Route
            path="/projects/:id/learning/experiments"
            element={<ProjectLearningExperimentsPage />}
          />
          <Route path="/projects/:id/learning/data" element={<ProjectLearningDataPage />} />
          <Route path="/projects/:id/learning/models" element={<ProjectLearningModelsPage />} />
          <Route
            path="/projects/:id/learning/automation"
            element={<ProjectLearningAutomationPage />}
          />
          <Route path="/projects/:id/learning" element={<ProjectLearningPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ProjectLearning independent pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it.each([
    ["/projects/proj-1/learning/experiments", "训练实验"],
    ["/projects/proj-1/learning/data", "训练数据"],
    ["/projects/proj-1/learning/models", "模型与发布"],
    ["/projects/proj-1/learning/automation", "自动训练"],
  ])("renders %s as an independent page without the tab bar", async (path, heading) => {
    renderRoute(path);
    expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeVisible();
    expect(screen.queryByRole("tablist", { name: "项目训练功能" })).toBeNull();
  });

  it.each([
    ["/projects/proj-1/learning", "/projects/proj-1/learning/experiments", "训练实验"],
    [
      "/projects/proj-1/learning?tab=training&study=s1",
      "/projects/proj-1/learning/experiments?study=s1",
      "训练实验",
    ],
    [
      "/projects/proj-1/learning?tab=data&data_task=detect",
      "/projects/proj-1/learning/data?data_task=detect",
      "训练数据",
    ],
    [
      "/projects/proj-1/learning?tab=models&model_task=detect",
      "/projects/proj-1/learning/models?model_task=detect",
      "模型与发布",
    ],
    [
      "/projects/proj-1/learning?tab=automation",
      "/projects/proj-1/learning/automation",
      "自动训练",
    ],
  ])("redirects legacy %s to %s", async (legacyPath, expectedPath, heading) => {
    renderRoute(legacyPath);
    expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(expectedPath);
    expect(screen.queryByRole("tablist", { name: "项目训练功能" })).toBeNull();
  });
});
