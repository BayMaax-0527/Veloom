import { useState } from "react";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { GlobalCapsuleGlide } from "./GlobalCapsuleGlide.js";

function stubButtonRect(el: HTMLElement, left: number, width: number, top = 4, height = 26) {
  Object.defineProperty(el, "offsetLeft", { configurable: true, value: left });
  Object.defineProperty(el, "offsetTop", { configurable: true, value: top });
  Object.defineProperty(el, "offsetWidth", { configurable: true, value: width });
  Object.defineProperty(el, "offsetHeight", { configurable: true, value: height });
  el.getBoundingClientRect = () =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
}

function GlideDemo() {
  const [theme, setTheme] = useState<"light" | "dark" | "system">("light");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  return (
    <div>
      <GlobalCapsuleGlide />
      <div className="vl-segmented" role="tablist" aria-label="界面外观" data-testid="seg">
        <button
          type="button"
          role="tab"
          aria-selected={theme === "light"}
          className="vl-segmented-tab"
          onClick={() => setTheme("light")}
        >
          浅色
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={theme === "dark"}
          className="vl-segmented-tab"
          onClick={() => setTheme("dark")}
        >
          深色
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={theme === "system"}
          className="vl-segmented-tab"
          onClick={() => setTheme("system")}
        >
          跟随系统
        </button>
      </div>
      <div className="vl-onboarding-steps" role="tablist" aria-label="引导步骤" data-testid="steps">
        <button
          type="button"
          role="tab"
          aria-selected={step === 1}
          className={`vl-onboarding-step-pill${step === 1 ? " is-active" : ""}`}
          onClick={() => setStep(1)}
        >
          AI 引擎
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={step === 2}
          className={`vl-onboarding-step-pill${step === 2 ? " is-active" : ""}`}
          onClick={() => setStep(2)}
        >
          工作区
        </button>
      </div>
    </div>
  );
}

describe("GlobalCapsuleGlide", () => {
  afterEach(() => {
    cleanup();
  });

  it("automatically equips .vl-segmented and .vl-onboarding-steps with ready-then-animate glide metrics", async () => {
    const { getByTestId, getByRole } = render(<GlideDemo />);
    const seg = getByTestId("seg");
    const steps = getByTestId("steps");
    const segBtns = Array.from(seg.querySelectorAll("button"));
    stubButtonRect(segBtns[0]!, 4, 58);
    stubButtonRect(segBtns[1]!, 64, 58);
    stubButtonRect(segBtns[2]!, 124, 82);

    const stepBtns = Array.from(steps.querySelectorAll("button"));
    stubButtonRect(stepBtns[0]!, 4, 78);
    stubButtonRect(stepBtns[1]!, 84, 74);

    // Trigger initial measurement via DOM attribute mutation when layout becomes non-zero
    segBtns[0]!.setAttribute("aria-selected", "true");
    stepBtns[0]!.setAttribute("aria-selected", "true");

    await waitFor(() => {
      expect(seg.getAttribute("data-vl-glide-ready")).toBe("true");
      expect(seg.getAttribute("data-vl-glide")).toBe("ready");
      expect(seg.style.getPropertyValue("--vl-glide-x")).toBe("4px");
      expect(seg.style.getPropertyValue("--vl-glide-w")).toBe("58px");
    });

    // Switch Settings segmented tab -> glides smoothly with data-vl-glide="animate"
    fireEvent.click(getByRole("tab", { name: "跟随系统" }));
    await waitFor(() => {
      expect(seg.getAttribute("data-vl-glide")).toBe("animate");
      expect(seg.style.getPropertyValue("--vl-glide-x")).toBe("124px");
      expect(seg.style.getPropertyValue("--vl-glide-w")).toBe("82px");
      expect(seg.style.getPropertyValue("--vl-glide-o")).toBe("1");
    });

    // Switch Onboarding top step -> glides smoothly too
    fireEvent.click(getByRole("tab", { name: "工作区" }));
    await waitFor(() => {
      expect(steps.getAttribute("data-vl-glide")).toBe("animate");
      expect(steps.style.getPropertyValue("--vl-glide-x")).toBe("84px");
      expect(steps.style.getPropertyValue("--vl-glide-w")).toBe("74px");
    });
  });

  it("ignores ViewFilterStrip tracks that already manage their own .vl-capsule-seg-thumb", async () => {
    const { getByTestId } = render(
      <div>
        <GlobalCapsuleGlide />
        <div className="vl-capsule-seg-track" data-testid="manual">
          <span className="vl-capsule-seg-thumb" />
          <button type="button" className="vl-capsule-seg-btn" aria-current="page">
            全部
          </button>
        </div>
      </div>
    );
    const manual = getByTestId("manual");
    await waitFor(() => {
      expect(manual.hasAttribute("data-vl-glide")).toBe(false);
    });
  });
});
