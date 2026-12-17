import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import {
  clearLearningDrawerParams,
  LearningDetailDrawer,
  learningDrawerUrl,
  parseLearningDrawer,
  serializeLearningDrawer,
  type LearningDrawerTarget,
} from "./LearningDetailDrawer";
import { ActiveLearningCreatePage } from "./ActiveLearningCreate";
import { ActiveLearningPage } from "./ActiveLearningPage";
import { SampleEvaluationCreatePage } from "./SampleEvaluationCreate";
import { SampleEvaluationPage } from "./SampleEvaluationPage";

vi.mock("./TrainingModelPage", () => ({
  TrainingModelDetailBody: ({ modelId }: { modelId: string }) => (
    <div data-testid="mock-model-detail">model:{modelId}</div>
  ),
}));

vi.mock("./TrainingDatasetPage", () => ({
  TrainingDatasetDetailBody: ({ datasetId }: { datasetId: string }) => (
    <div data-testid="mock-dataset-detail">dataset:{datasetId}</div>
  ),
}));

vi.mock("./ModelLineagePage", () => ({
  LineageNodePanel: ({ kind, nodeId }: { kind: string; nodeId: string }) => (
    <div data-testid="mock-lineage-detail">
      {kind}:{nodeId}
    </div>
  ),
}));

vi.mock("@/api/activeLearning", () => ({
  activeLearningApi: {
    list: vi.fn().mockResolvedValue({ items: [], has_more: false, next_cursor: null, total: 0 }),
    pool: vi.fn().mockResolvedValue({ items: [], has_more: false, next_cursor: null, total: 0 }),
  },
}));

vi.mock("@/api/sampleEvaluations", () => ({
  sampleEvaluationsApi: {
    list: vi.fn().mockResolvedValue({ items: [], has_more: false, next_cursor: null, total: 0 }),
  },
}));

vi.mock("@/api/trainedModels", () => ({
  trainedModelsApi: {
    list: vi.fn().mockResolvedValue({ items: [], has_more: false, next_cursor: null, total: 0 }),
  },
}));

vi.mock("@/api/trainingDatasets", () => ({
  trainingDatasetsApi: {
    list: vi.fn().mockResolvedValue({ items: [], has_more: false, next_cursor: null, total: 0 }),
  },
}));

vi.mock("@/hooks/useMLBackends", () => ({
  useMLBackends: () => ({ data: [], isLoading: false, error: null }),
}));

function LocationEcho() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderWithQuery(ui: React.ReactElement, initialEntries: string[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={initialEntries}>
        <LocationEcho />
        {ui}
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("LearningDetailDrawer helpers", () => {
  it("parses and serializes model, dataset, and lineage drawer targets", () => {
    expect(parseLearningDrawer("model:m-42")).toEqual({ kind: "model", id: "m-42" });
    expect(parseLearningDrawer("dataset:d-7")).toEqual({ kind: "dataset", id: "d-7" });
    expect(parseLearningDrawer("lineage:run:r-9")).toEqual({
      kind: "lineage",
      lineageKind: "run",
      id: "r-9",
    });

    expect(serializeLearningDrawer({ kind: "model", id: "m-42" })).toBe("model:m-42");
    expect(serializeLearningDrawer({ kind: "dataset", id: "d-7" })).toBe("dataset:d-7");
    expect(serializeLearningDrawer({ kind: "lineage", lineageKind: "attempt", id: "a-1" })).toBe(
      "lineage:attempt:a-1",
    );
  });

  it("rejects empty or unrecognized drawer payloads", () => {
    expect(parseLearningDrawer(null)).toBeNull();
    expect(parseLearningDrawer("")).toBeNull();
    expect(parseLearningDrawer("model:")).toBeNull();
    expect(parseLearningDrawer("dataset:   ")).toBeNull();
    expect(parseLearningDrawer("lineage:unknown:123")).toBeNull();
    expect(parseLearningDrawer("lineage:run:")).toBeNull();
    expect(parseLearningDrawer("other:123")).toBeNull();
  });

  it("preserves list query parameters when adding and clearing drawer params", () => {
    const base = new URLSearchParams("model_task=detect&archive=include&model_view=records");
    const url = learningDrawerUrl("/projects/p1/learning/models", base, {
      kind: "model",
      id: "m-1",
    });
    expect(url).toContain("model_task=detect");
    expect(url).toContain("archive=include");
    expect(url).toContain("drawer=model%3Am-1");

    const cleared = clearLearningDrawerParams(
      new URLSearchParams(
        "model_task=detect&drawer=model:m-1&model_view=records&relation=inputs&cursor=abc",
      ),
    );
    expect(cleared.get("model_task")).toBe("detect");
    expect(cleared.has("drawer")).toBe(false);
    expect(cleared.has("model_view")).toBe(false);
    expect(cleared.has("relation")).toBe(false);
    expect(cleared.has("cursor")).toBe(false);
  });
});

describe("LearningDetailDrawer component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it.each<[LearningDrawerTarget, string, string, string]>([
    [
      { kind: "model", id: "m-1" },
      "模型详情与操作",
      "mock-model-detail",
      "/projects/p1/learning/models/m-1",
    ],
    [
      { kind: "dataset", id: "d-1" },
      "训练数据详情",
      "mock-dataset-detail",
      "/projects/p1/learning/data/d-1",
    ],
    [
      { kind: "lineage", lineageKind: "run", id: "r-1" },
      "血缘与关联记录",
      "mock-lineage-detail",
      "/projects/p1/learning/lineage/run/r-1",
    ],
  ])(
    "renders %o inside the sheet with standalone link",
    async (target, heading, bodyTestId, expectedHref) => {
      const onClose = vi.fn();
      renderWithQuery(<LearningDetailDrawer projectId="p1" target={target} onClose={onClose} />, [
        "/projects/p1/learning/models?drawer=model:m-1",
      ]);

      expect(await screen.findByText(heading)).toBeInTheDocument();
      expect(screen.getByTestId(bodyTestId)).toBeInTheDocument();
      const standalone = screen.getByRole("link", { name: /独立页查看/ });
      expect(standalone).toHaveAttribute("href", expectedHref);
    },
  );
});

describe("Learning create nested modal routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({
      user: {
        id: "user-1",
        username: "admin",
        email: "admin@example.com",
        role: "admin",
        is_active: true,
        is_superuser: true,
      } as ReturnType<typeof useAuthStore.getState>["user"],
      token: "test-token",
      sessionId: null,
    });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.setState({ user: null, token: null, sessionId: null });
  });

  it("mounts ActiveLearningCreate modal over ActiveLearningPage and closes back to list", async () => {
    renderWithQuery(
      <Routes>
        <Route path="/projects/:id/learning/active-learning" element={<ActiveLearningPage />}>
          <Route path="new" element={<ActiveLearningCreatePage />} />
        </Route>
      </Routes>,
      ["/projects/p1/learning/active-learning/new"],
    );

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "主动学习", hidden: true })).toBeInTheDocument();
    expect(screen.getByText("预算与核验预览")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/projects/p1/learning/active-learning",
      );
    });
    expect(await screen.findByRole("heading", { name: "主动学习" })).toBeInTheDocument();
  });

  it("mounts SampleEvaluationCreate modal over SampleEvaluationPage and closes back to list", async () => {
    renderWithQuery(
      <Routes>
        <Route path="/projects/:id/learning/evaluations" element={<SampleEvaluationPage />}>
          <Route path="new" element={<SampleEvaluationCreatePage />} />
        </Route>
      </Routes>,
      ["/projects/p1/learning/evaluations/new"],
    );

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "样本评估", hidden: true })).toBeInTheDocument();
    expect(screen.getByText("评估摘要")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("/projects/p1/learning/evaluations");
    });
    expect(await screen.findByRole("heading", { name: "样本评估" })).toBeInTheDocument();
  });
});
