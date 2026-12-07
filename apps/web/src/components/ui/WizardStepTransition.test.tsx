import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AppMotionProvider } from "@/components/motion/AppMotionProvider";
import { WizardActionTransition, WizardStepTransition } from "./WizardStepTransition";

function StepHarness() {
  const [step, setStep] = useState(1);
  const [direction, setDirection] = useState<1 | -1>(1);
  const [version, setVersion] = useState(0);
  const [navigated, setNavigated] = useState(false);

  const go = (next: number) => {
    setDirection(next > step ? 1 : -1);
    setVersion((v) => v + 1);
    setNavigated(true);
    setStep(next);
  };

  return (
    <div>
      <WizardStepTransition
        stepKey={step}
        direction={direction}
        stepVersion={version}
        focusHeading={navigated}
        headingText={`第 ${step} 步`}
      >
        <div>步骤内容 {step}</div>
      </WizardStepTransition>
      <WizardActionTransition present={step > 1} actionKey="prev">
        <button type="button" onClick={() => go(step - 1)}>
          上一步
        </button>
      </WizardActionTransition>
      <button type="button" onClick={() => go(step + 1)}>
        下一步
      </button>
    </div>
  );
}

describe("WizardStepTransition", () => {
  afterEach(() => {
    cleanup();
  });

  it("focuses step heading only after navigation when rendered without AppMotionProvider", () => {
    render(<StepHarness />);

    expect(screen.getByText("步骤内容 1")).toBeInTheDocument();
    expect(document.activeElement).toBe(document.body);
    expect(screen.queryByRole("button", { name: "上一步" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    expect(screen.getByText("步骤内容 2")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "第 2 步" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "上一步" })).toBeInTheDocument();
  });

  it("marks leaving step inert and focuses incoming step heading under AppMotionProvider", () => {
    render(
      <AppMotionProvider>
        <StepHarness />
      </AppMotionProvider>,
    );

    expect(document.activeElement).toBe(document.body);

    fireEvent.click(screen.getByRole("button", { name: "下一步" }));

    expect(screen.getByRole("heading", { level: 3, name: "第 2 步" })).toHaveFocus();
    const exiting = document.querySelector('[data-slot="wizard-step-pane"][data-exiting]');
    if (exiting) {
      expect(exiting).toHaveAttribute("inert");
    }
  });
});
