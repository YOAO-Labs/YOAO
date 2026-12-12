import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { ClientTiffDisplay } from "../clientTileFallback.protocol";
import { ScientificRasterControls } from "./ScientificRasterControls";

function Harness({ initial, bandCount }: { initial: ClientTiffDisplay; bandCount: number }) {
  const [display, setDisplay] = useState(initial);
  return (
    <ScientificRasterControls
      display={display}
      bandCount={bandCount}
      onChange={setDisplay}
      onReset={() => setDisplay(initial)}
    />
  );
}

it("opens TIFF controls, commits a narrow 16-bit window, and resets it", () => {
  render(
    <Harness
      initial={{ kind: "scalar16", windowCenter: 1025, windowWidth: 65535 }}
      bandCount={1}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "TIFF 显示" }));
  const width = screen.getByRole("spinbutton", { name: "窗宽" });
  width.focus();
  fireEvent.change(width, { target: { value: "2" } });
  fireEvent.keyDown(width, { key: "Enter" });
  expect(width).toHaveValue(2);
  expect(screen.getByRole("spinbutton", { name: "窗位" })).toHaveValue(1025);
  fireEvent.click(screen.getByRole("button", { name: "重置" }));
  expect(width).toHaveValue(65535);
});

it("selects a band beyond RGB without changing the other channel mappings", () => {
  render(
    <Harness
      initial={{ kind: "multiband", rgbIndices: [0, 1, 2], min: 0, max: 65535 }}
      bandCount={5}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "TIFF 显示" }));
  const red = screen.getByRole("combobox", { name: "红色波段" });
  fireEvent.change(red, { target: { value: "4" } });
  expect(red).toHaveDisplayValue("5");
  expect(screen.getByRole("combobox", { name: "绿色波段" })).toHaveDisplayValue("2");
  expect(screen.getByRole("combobox", { name: "蓝色波段" })).toHaveDisplayValue("3");
});
