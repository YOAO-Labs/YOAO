import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Page } from "./Page";

describe("Page", () => {
  it("anchors standard and full pages flush left without horizontal auto-centering", () => {
    const { container, rerender } = render(<Page>内容</Page>);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).not.toContain("mx-auto");
    expect(root.className).toContain("max-w-none");

    rerender(<Page width="full">内容</Page>);
    expect(root.className).not.toContain("mx-auto");
    expect(root.className).toContain("max-w-none");
  });

  it("caps standalone form pages to 1040px while staying left-anchored", () => {
    const { container } = render(<Page width="form">表单</Page>);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).not.toContain("mx-auto");
    expect(root.className).toContain("max-w-[1040px]");
  });
});
