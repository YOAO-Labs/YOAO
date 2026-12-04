import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { DataManagerFrame } from "./DataManagerFrame";

describe("DataManagerFrame", () => {
  it("exposes the three project sections and keeps the active section accessible", async () => {
    const user = userEvent.setup();
    const onSectionChange = vi.fn();

    render(
      <DataManagerFrame
        projectName="Inspection"
        projectDisplayId="P-1"
        section="data"
        canViewMembers
        onSectionChange={onSectionChange}
      >
        <div>content</div>
      </DataManagerFrame>,
    );

    expect(screen.getByRole("heading", { name: "Inspection" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /项目概览/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /数据浏览/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("button", { name: /成员绩效/ })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /成员绩效/ }));
    expect(onSectionChange).toHaveBeenCalledWith("members");
  });

  it("hides the team section when the caller cannot view project members", () => {
    render(
      <DataManagerFrame
        projectName="Inspection"
        projectDisplayId="P-1"
        section="data"
        onSectionChange={vi.fn()}
      >
        <div>content</div>
      </DataManagerFrame>,
    );

    expect(screen.queryByRole("button", { name: /成员绩效/ })).not.toBeInTheDocument();
  });
});
