import { type BudgetStatusSnapshot, getActiveLocale, setActiveLocale } from "@veloom/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BudgetNotice, budgetSubtotal } from "./BudgetNotice.js";

const SAMPLE_EXCEEDED: BudgetStatusSnapshot = {
  todayUsd: 5.25,
  monthUsd: 42.5,
  dailyLimitUsd: 5,
  monthlyLimitUsd: 50,
  dailyExceeded: true,
  monthlyExceeded: false,
  pauseBackgroundOnLimit: true,
  todayUnverified: 2,
  monthUnverified: 3,
};

describe("BudgetNotice (@veloom/shared + I18n)", () => {
  const initialLocale = getActiveLocale();

  afterEach(() => {
    cleanup();
    setActiveLocale(initialLocale);
  });

  it("formats subtotals and limit alerts in zh-CN by default", () => {
    setActiveLocale("zh-CN");
    expect(budgetSubtotal(SAMPLE_EXCEEDED, "daily")).toBe("今日已报 $5.2500，另有 2 次未计入");
    render(<BudgetNotice status={SAMPLE_EXCEEDED} />);
    expect(screen.getByRole("alert").textContent).toContain("今日费用已达上限");
  });

  it("switches cleanly to en-US dictionary strings", () => {
    setActiveLocale("en-US");
    expect(budgetSubtotal(SAMPLE_EXCEEDED, "daily")).toBe("Today: reported $5.2500, plus 2 unpriced turns");
    render(<BudgetNotice status={SAMPLE_EXCEEDED} />);
    expect(screen.getByRole("alert").textContent).toContain("Daily budget limit reached");
  });
});
