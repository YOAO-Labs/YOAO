import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DataManagerFrame } from "./DataManagerFrame";

describe("DataManagerFrame", () => {
  it("renders PageHeader title and project display id without a top segmented switcher", () => {
    render(
      <DataManagerFrame
        title="数据浏览"
        projectName="Inspection"
        projectDisplayId="P-1"
        headerAction={<button type="button">操作</button>}
      >
        <div>content</div>
      </DataManagerFrame>,
    );

    expect(screen.getByRole("heading", { level: 1, name: "数据浏览" })).toBeInTheDocument();
    expect(screen.getByText("P-1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "操作" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Data Manager 项目区域" })).toBeNull();
  });
});
