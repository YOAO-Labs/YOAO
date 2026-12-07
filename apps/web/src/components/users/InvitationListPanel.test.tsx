import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useAuthStore } from "@/stores/authStore";
import { InvitationListPanel } from "./InvitationListPanel";
const api = vi.hoisted(() => ({ page: vi.fn(), stats: vi.fn(), exportInvitations: vi.fn() }));
vi.mock("@/api/invitations", () => ({ invitationsApi: api }));
vi.mock("@/hooks/useProjects", () => ({
  useProjects: () => ({ data: [{ id: "p1", name: "Project" }] }),
}));
beforeEach(() => {
  vi.resetAllMocks();
  useAuthStore.getState().setAuth("token", {
    id: "admin",
    name: "Admin",
    email: "admin@test.local",
    role: "super_admin",
    status: "active",
    group_name: null,
    created_at: "2026-09-09",
  });
  api.page.mockImplementation(async (params) => ({
    items: [
      {
        id: params.cursor ? "inv-2" : "inv-1",
        email: params.cursor ? "second@test.local" : "first@test.local",
        role: "employee",
        group_name: null,
        project_id: "p1",
        project_name: "Project",
        status: "pending",
        invited_by_name: "Admin",
        expires_at: "2026-12-31T00:00:00Z",
        created_at: "2026-09-09T00:00:00Z",
      },
    ],
    next_cursor: params.cursor ? null : "cur-2",
    has_more: !params.cursor,
    total: params.cursor ? null : 1000,
  }));
  api.stats.mockResolvedValue({ total: 1000, pending: 1000, accepted: 0, revoked: 0, expired: 0 });
});
function LocationProbe() {
  const { search } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location-search">{search}</output>
      <button onClick={() => navigate(-1)}>浏览器后退</button>
    </>
  );
}

it("resumes invitation search during navigation debounce and preserves member keys", async () => {
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={[
          "/users?tab=invitations&invite_q=restored&invite_page=3&invite_scope=all&invite_status=pending&q=member-search&keep=yes",
          "/users?tab=invitations&invite_q=old&invite_scope=all&invite_status=pending&q=member-search&keep=yes",
        ]}
      >
        <LocationProbe />
        <InvitationListPanel />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const params = () => new URLSearchParams(screen.getByTestId("location-search").textContent ?? "");
  try {
    fireEvent.click(screen.getByRole("button", { name: "浏览器后退" }));
    const input = screen.getByLabelText("搜索邀请");
    expect(input).toHaveValue("restored");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fireEvent.change(input, { target: { value: "fresh@example.test" } });
    expect(screen.getByRole("radio", { name: "待接受" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "已接受" }));
    expect(screen.getByRole("radio", { name: "已接受" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "待接受" })).not.toBeChecked();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(249);
    });
    expect(params().get("invite_q")).toBe("restored");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(params().get("invite_q")).toBe("fresh@example.test");
    expect(params().get("invite_page")).toBeNull();
    expect(params().get("q")).toBe("member-search");
    expect(params().get("keep")).toBe("yes");
    expect(api.page).toHaveBeenLastCalledWith(
      expect.objectContaining({
        search: "fresh@example.test",
        status: "accepted",
        scope: "all",
        limit: 50,
      }),
      expect.any(AbortSignal),
    );
    fireEvent.change(input, { target: { value: "later@example.test" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(params().get("invite_q")).toBe("later@example.test");
    expect(api.stats).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "later@example.test" }),
      expect.any(AbortSignal),
    );
  } finally {
    view.unmount();
    client.clear();
    vi.useRealTimers();
  }
});

it("loads cursor pages and shares selected filters with stats and export", async () => {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <InvitationListPanel />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const loadMore = await screen.findByRole("button", { name: "加载更多" });
  fireEvent.click(loadMore);
  await screen.findByText("second@test.local");
  expect(api.page).toHaveBeenLastCalledWith(
    expect.objectContaining({ limit: 50, cursor: "cur-2" }),
    expect.any(AbortSignal),
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^筛选/ }));
  await user.click(screen.getByRole("combobox", { name: "邀请项目筛选" }));
  await user.click(await screen.findByRole("option", { name: "Project" }));
  await user.click(screen.getByRole("combobox", { name: "邀请角色筛选" }));
  await user.click(await screen.findByRole("option", { name: "员工" }));
  fireEvent.click(screen.getByRole("radio", { name: "待接受" }));
  fireEvent.change(screen.getByLabelText("搜索邀请"), { target: { value: "test" } });
  const filters = {
    scope: "me",
    status: "pending",
    project_id: "p1",
    role: "employee",
    search: "test",
  };
  await waitFor(() =>
    expect(api.page).toHaveBeenLastCalledWith({ ...filters, limit: 50 }, expect.any(AbortSignal)),
  );
  expect(api.stats).toHaveBeenLastCalledWith(filters, expect.any(AbortSignal));
  fireEvent.click(screen.getByRole("button", { name: "导出筛选结果" }));
  expect(api.exportInvitations).toHaveBeenCalledWith(filters);
  await waitFor(() => expect(screen.getByRole("button", { name: "导出筛选结果" })).toBeEnabled());
});
