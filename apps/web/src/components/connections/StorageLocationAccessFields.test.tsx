import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UserResponse } from "@/api/users";
import { StorageLocationAccessFields } from "./StorageLocationAccessFields";

const page = vi.hoisted(() => vi.fn());
vi.mock("@/api/users", () => ({
  usersApi: {
    page: (...args: unknown[]) => page(...args),
  },
}));

const FIRST_USER = {
  id: "u1",
  name: "Alice Admin",
  email: "alice@example.test",
  role: "project_admin",
  status: "online",
  created_at: "2026-01-01T00:00:00Z",
} as UserResponse;

const SECOND_USER = {
  id: "u2",
  name: "Bob Admin",
  email: "bob@example.test",
  role: "project_admin",
  status: "online",
  created_at: "2026-01-02T00:00:00Z",
} as UserResponse;

function Harness() {
  const [scope, setScope] = useState<"restricted" | "global">("restricted");
  const [userIds, setUserIds] = useState<string[]>([]);
  return (
    <StorageLocationAccessFields
      session="s1"
      scope={scope}
      userIds={userIds}
      disabled={false}
      onScope={setScope}
      onUsers={setUserIds}
    />
  );
}

beforeEach(() => {
  page.mockReset();
});

describe("StorageLocationAccessFields", () => {
  it("loads cursor pages and preserves checked userIds across load-more and search", async () => {
    page.mockImplementation(async (params: { cursor?: string; search?: string }) => {
      if (params.search === "Bob") {
        return { items: [SECOND_USER], next_cursor: null, has_more: false, total: 1 };
      }
      if (params.cursor === "cur-2") {
        return { items: [SECOND_USER], next_cursor: null, has_more: false, total: null };
      }
      return { items: [FIRST_USER], next_cursor: "cur-2", has_more: true, total: 2 };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );

    const aliceCheckbox = await screen.findByLabelText(/Alice Admin/);
    fireEvent.click(aliceCheckbox);
    expect(screen.getByText(/已授权 1 人/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "加载更多人员" }));
    const bobCheckbox = await screen.findByLabelText(/Bob Admin/);
    expect(page).toHaveBeenLastCalledWith(
      expect.objectContaining({
        role: "project_admin",
        status: "active",
        limit: 20,
        cursor: "cur-2",
      }),
      expect.any(AbortSignal),
    );
    fireEvent.click(bobCheckbox);
    expect(screen.getByText(/已授权 2 人/)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("姓名或邮箱"), { target: { value: "Bob" } });
    await waitFor(() =>
      expect(page).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: "Bob", limit: 20 }),
        expect.any(AbortSignal),
      ),
    );
    expect(screen.getByText(/已授权 2 人/)).toBeInTheDocument();
  });
});
