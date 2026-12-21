import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnotationFeedback } from "@/api/feedbacks";
import { DiscussionIssueDetail } from "./DiscussionIssueDetail";

const mockUseIssueThread = vi.fn();
const mockUseIssueSequence = vi.fn();

vi.mock("@/hooks/useIssueThread", () => ({
  useIssueThread: (...args: unknown[]) => mockUseIssueThread(...args),
}));

vi.mock("../state/useIssueSequence", () => ({
  useIssueSequence: (...args: unknown[]) => mockUseIssueSequence(...args),
}));

vi.mock("@/hooks/useFeedbacks", () => ({
  useDeleteFeedback: () => ({ mutateAsync: vi.fn(), isPending: false }),
  usePatchFeedback: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useReplyFeedback: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("../state/DiscussionDraftProvider", () => ({
  useDiscussionDraftStore: () => null,
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (s: { user: { id: string } | null }) => unknown) =>
    selector({ user: { id: "user-1" } }),
}));

vi.mock("./CommentInput", () => ({
  CommentInput: () => <div data-testid="comment-input-stub" />,
}));

function makeFeedback(overrides: Partial<AnnotationFeedback> = {}): AnnotationFeedback {
  return {
    id: "root-1",
    project_id: "proj-1",
    task_id: "task-1",
    annotation_id: null,
    kind: "issue",
    status: "open",
    severity: "warn",
    title: "测试问题",
    body: "根问题正文",
    thread_parent_id: null,
    anchor_type: "task",
    anchor_position: null,
    author_id: "user-1",
    author_name: "测试员",
    is_active: true,
    resolved_at: null,
    resolved_by_id: null,
    attachments: [],
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    actions: { edit: false, reply: true, change_status: true, delete: false },
    ...overrides,
  };
}

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  callback: IntersectionObserverCallback;
  observed: Element[] = [];
  disconnected = false;

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(element: Element) {
    this.observed.push(element);
  }

  unobserve() {}

  disconnect() {
    this.disconnected = true;
  }

  trigger(isIntersecting: boolean) {
    this.callback(
      this.observed.map(
        (target) => ({ isIntersecting, target }) as unknown as IntersectionObserverEntry,
      ),
      this as unknown as IntersectionObserver,
    );
  }
}

describe("DiscussionIssueDetail pagination sentinel", () => {
  const originalIO = globalThis.IntersectionObserver;

  beforeEach(() => {
    FakeIntersectionObserver.instances = [];
    globalThis.IntersectionObserver =
      FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    mockUseIssueSequence.mockReturnValue({
      loading: false,
      outsideScope: false,
      previousState: "unavailable",
      nextState: "unavailable",
      error: null,
      go: vi.fn(),
      cancel: vi.fn(),
    });
  });

  afterEach(() => {
    globalThis.IntersectionObserver = originalIO;
    vi.clearAllMocks();
  });

  it("does not eagerly load earlier replies when the top sentinel intersects on initial mount", () => {
    const loadEarlierReplies = vi.fn().mockResolvedValue(undefined);
    const root = makeFeedback();
    const reply = makeFeedback({
      id: "reply-1",
      kind: "comment",
      thread_parent_id: root.id,
      body: "已有回复",
    });

    mockUseIssueThread.mockReturnValue({
      state: "ready",
      root,
      replies: [reply],
      hasNextPage: true,
      isFetchingNextPage: false,
      paginationError: null,
      error: null,
      loadEarlierReplies,
      retryInitial: vi.fn(),
    });

    render(
      <DiscussionIssueDetail
        rootId={root.id}
        projectId={root.project_id}
        taskId={root.task_id!}
        onBack={vi.fn()}
        onOpenIssue={vi.fn()}
      />,
    );

    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    const observer = FakeIntersectionObserver.instances[0]!;

    observer.trigger(true);
    expect(loadEarlierReplies).not.toHaveBeenCalled();

    observer.trigger(false);
    observer.trigger(true);
    expect(loadEarlierReplies).toHaveBeenCalledTimes(1);
  });

  it("stops observing while paginationError is active and allows manual retry", () => {
    const loadEarlierReplies = vi.fn().mockResolvedValue(undefined);
    const root = makeFeedback();
    const reply = makeFeedback({
      id: "reply-1",
      kind: "comment",
      thread_parent_id: root.id,
      body: "已有回复",
    });

    mockUseIssueThread.mockReturnValue({
      state: "ready",
      root,
      replies: [reply],
      hasNextPage: true,
      isFetchingNextPage: false,
      paginationError: new Error("503 Service Unavailable"),
      error: null,
      loadEarlierReplies,
      retryInitial: vi.fn(),
    });

    render(
      <DiscussionIssueDetail
        rootId={root.id}
        projectId={root.project_id}
        taskId={root.task_id!}
        onBack={vi.fn()}
        onOpenIssue={vi.fn()}
      />,
    );

    expect(FakeIntersectionObserver.instances).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "加载更早回复" }));
    expect(loadEarlierReplies).toHaveBeenCalledTimes(1);
  });
});
