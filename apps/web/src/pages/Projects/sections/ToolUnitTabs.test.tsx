import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ToolUnitTabs } from "./ToolUnitTabs";

const bboxBindings = {
  bbox: {
    enabled: true,
    classRows: [],
    attributeFields: [],
  },
};

describe("ToolUnitTabs", () => {
  it("视频项目把 bbox 展示为矩形框 / 轨迹", () => {
    render(
      <ToolUnitTabs
        bindings={bboxBindings}
        activeUnit="bbox"
        onSelect={vi.fn()}
        dataType="video"
      />,
    );

    expect(screen.getByRole("tab", { name: /矩形框 \/ 轨迹/ })).toBeInTheDocument();
    expect(screen.queryByText("矩形框 (bbox)")).toBeNull();
  });

  it("图片项目保留 bbox 原有标签", () => {
    render(
      <ToolUnitTabs
        bindings={bboxBindings}
        activeUnit="bbox"
        onSelect={vi.fn()}
        dataType="image"
      />,
    );

    expect(screen.getByRole("tab", { name: /矩形框 \(bbox\)/ })).toBeInTheDocument();
  });

  it("点云项目优先排布 3D 单位并展示可选 2D 矢量单位", () => {
    render(
      <ToolUnitTabs
        bindings={{
          bbox: { enabled: false, classRows: [], attributeFields: [] },
          region: { enabled: true, classRows: [], attributeFields: [] },
          lidar_box_3d: { enabled: true, classRows: [], attributeFields: [] },
          point_mask_3d: { enabled: true, classRows: [], attributeFields: [] },
        }}
        activeUnit="lidar_box_3d"
        onSelect={vi.fn()}
        dataType="lidar"
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]).toHaveTextContent("3D 立体框");
    expect(tabs[1]).toHaveTextContent("点云分割");
    expect(screen.getByRole("tab", { name: /多边形 \(polygon\)/ })).toBeInTheDocument();
  });
});
