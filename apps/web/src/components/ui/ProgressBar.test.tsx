import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ProgressBar } from "./ProgressBar";

describe("ProgressBar", () => {
  it("renders stacked progress segments using compositor transforms without inline width", () => {
    const { container } = render(<ProgressBar value={66} aiValue={24} inProgressValue={82} />);
    const segments = Array.from(container.querySelectorAll("i"));
    expect(segments).toHaveLength(3);

    expect(segments[0].style.transform).toBe("scaleX(0.82)");
    expect(segments[1].style.transform).toBe("scaleX(0.24)");
    expect(segments[2].style.transform).toBe("translateX(24%) scaleX(0.42)");
    for (const seg of segments) {
      expect(seg.style.width).toBe("");
    }
  });

  it("clamps out-of-range values and disables transition when neutral", () => {
    const { container, rerender } = render(<ProgressBar value={140} neutral />);
    const segment = container.querySelector("i")!;
    expect(segment.style.transform).toBe("scaleX(1)");
    expect(segment.className).toContain("transition-none");

    rerender(<ProgressBar value={-20} />);
    expect(container.querySelector("i")!.style.transform).toBe("scaleX(0)");
  });
});
