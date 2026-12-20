import { expect, type Page } from "@playwright/test";
import { closeContextToolbar, openContextToolbar } from "./context-toolbar";

export const imageTools = {
  bbox: { id: "box", label: "矩形框" },
  region: { id: "polygon", label: "多边形" },
  rotated_bbox: { id: "rotated-box", label: "旋转框" },
  polyline: { id: "polyline", label: "折线" },
  keypoint: { id: "keypoint", label: "关键点" },
};
type Unit = keyof typeof imageTools;

export async function geometrySettings(page: Page) {
  await openContextToolbar(page, "geometry");
  const panel = page.getByTestId("geometry-toolbar-content");
  await expect(panel).toBeVisible();
  return panel;
}

export async function chooseContinuousCreation(page: Page, unit: Unit = "bbox", cls = "car") {
  const { id, label } = imageTools[unit];
  const tool = page.getByTestId(`tool-btn-${id}`);
  await tool.click();
  await expect(tool).toHaveAttribute("aria-pressed", "true");
  const panel = await geometrySettings(page);
  const toggle = panel.getByTestId("continuous-creation-toggle");
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await panel.getByRole("combobox", { name: "连续创建类别", exact: true }).selectOption(cls);
  await closeContextToolbar(page, "geometry");
  await expect(page.getByTestId("continuous-creation-status")).toContainText(
    `连续创建 · ${cls} · ${label}`,
  );
}
