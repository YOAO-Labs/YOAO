import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { InteractivePresetIcon } from "./WorkbenchToolIcon";

const VALID_URL_A = `/api/v1/plugins/icons/${"a".repeat(64)}.svg`;
const VALID_URL_B = `/api/v1/plugins/icons/${"b".repeat(64)}.svg`;

describe("InteractivePresetIcon", () => {
  it("renders host WorkbenchToolIcon when icon kind is host", () => {
    const { container } = render(
      <InteractivePresetIcon
        icon={{ kind: "host", id: "smart-box" }}
        fallbackToolId="smart-point"
      />,
    );
    expect(container.querySelector('[data-tool-icon="smart-box"]')).not.toBeNull();
    expect(container.querySelector("[data-preset-icon-probe]")).toBeNull();
  });

  it("renders monochrome CSS mask span with probe image for valid hosted plugin_svg URLs", () => {
    const { container } = render(
      <InteractivePresetIcon
        icon={{ kind: "plugin_svg", path: "icon.svg", icon_url: VALID_URL_A }}
        fallbackToolId="smart-box"
        size={16}
      />,
    );
    const host = container.querySelector('[data-preset-icon-kind="plugin_svg"]') as HTMLElement;
    expect(host).not.toBeNull();
    expect(host.style.getPropertyValue("--preset-icon-url")).toBe(`url("${VALID_URL_A}")`);
    expect(host.style.getPropertyValue("--preset-icon-size")).toBe("16px");
    expect(container.querySelector("[data-preset-icon-mask]")).not.toBeNull();
    const probe = container.querySelector("[data-preset-icon-probe]") as HTMLImageElement;
    expect(probe).not.toBeNull();
    expect(probe.getAttribute("src")).toBe(VALID_URL_A);
  });

  it("falls back to host tool icon when plugin_svg probe fails and recovers when icon_url changes", () => {
    const { container, rerender } = render(
      <InteractivePresetIcon
        icon={{ kind: "plugin_svg", path: "icon.svg", icon_url: VALID_URL_A }}
        fallbackToolId="smart-box"
      />,
    );
    const probe = container.querySelector("[data-preset-icon-probe]") as HTMLImageElement;
    expect(probe).not.toBeNull();

    fireEvent.error(probe);
    expect(container.querySelector('[data-preset-icon-kind="plugin_svg"]')).toBeNull();
    expect(container.querySelector('[data-tool-icon="smart-box"]')).not.toBeNull();

    rerender(
      <InteractivePresetIcon
        icon={{ kind: "plugin_svg", path: "icon-b.svg", icon_url: VALID_URL_B }}
        fallbackToolId="smart-box"
      />,
    );
    const nextProbe = container.querySelector("[data-preset-icon-probe]") as HTMLImageElement;
    expect(nextProbe).not.toBeNull();
    expect(nextProbe.getAttribute("src")).toBe(VALID_URL_B);
    expect(container.querySelector('[data-preset-icon-kind="plugin_svg"]')).not.toBeNull();
  });

  it("falls back immediately to host tool icon when plugin_svg icon_url is invalid", () => {
    const { container } = render(
      <InteractivePresetIcon
        icon={{
          kind: "plugin_svg",
          path: "icon.svg",
          icon_url: "https://evil.example/icon.svg",
        }}
        fallbackToolId="smart-point"
      />,
    );
    expect(container.querySelector('[data-preset-icon-kind="plugin_svg"]')).toBeNull();
    expect(container.querySelector("[data-preset-icon-probe]")).toBeNull();
    expect(container.querySelector('[data-tool-icon="smart-point"]')).not.toBeNull();
  });
});
