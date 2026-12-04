import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter, Link, useLocation } from "react-router-dom";
import { expect, it } from "vitest";
import { HistoryNavigation } from "./HistoryNavigation";

function CurrentPage() {
  const { pathname, search } = useLocation();
  return (
    <output>
      {pathname}
      {search}
    </output>
  );
}

function mount() {
  return render(
    <BrowserRouter>
      <HistoryNavigation />
      <CurrentPage />
      <Link to="/projects/p1/settings">打开项目</Link>
      <Link replace to="/projects/p1/settings?section=members">
        选择成员页签
      </Link>
      <Link to="/datasets">打开数据集</Link>
    </BrowserRouter>,
  );
}

it("traverses actual entries, preserves a replaced query and discards forward history on a new visit", async () => {
  const user = userEvent.setup();
  const initial = { state: window.history.state, href: window.location.href };
  window.history.replaceState(null, "", "/dashboard?q=mine");
  try {
    const view = mount();
    const back = () => screen.getByRole("button", { name: "后退" });
    const forward = () => screen.getByRole("button", { name: "前进" });
    expect(back()).toBeDisabled();
    expect(forward()).toBeDisabled();
    await user.click(screen.getByRole("link", { name: "打开项目" }));
    await user.click(screen.getByRole("link", { name: "选择成员页签" }));
    back().focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("/dashboard?q=mine"));
    expect(back()).toBeDisabled();
    view.unmount();
    mount();
    expect(forward()).toBeEnabled();
    forward().focus();
    await user.keyboard(" ");
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("/projects/p1/settings?section=members"),
    );
    expect(forward()).toBeDisabled();
    await user.click(back());
    await waitFor(() => expect(forward()).toBeEnabled());
    await user.click(screen.getByRole("link", { name: "打开数据集" }));
    expect(screen.getByRole("status")).toHaveTextContent("/datasets");
    expect(forward()).toBeDisabled();
  } finally {
    window.history.replaceState(initial.state, "", initial.href);
  }
});
