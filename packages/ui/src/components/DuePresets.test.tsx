import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DuePresetButtons, duePresets } from "./RightAgentWorkEditors.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
it("an open deadline picker changes its labels and writes the displayed date at 18:00 and midnight", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 18, 17, 59, 59, 900));
  const onSelect = vi.fn();
  render(<DuePresetButtons onSelect={onSelect} />);
  fireEvent.click(screen.getByText("今天 18:00"));
  expect(onSelect).toHaveBeenLastCalledWith(+new Date(2026, 11, 18, 18));
  act(() => vi.advanceTimersByTime(110));
  expect(screen.queryByText("今天 18:00")).toBeNull();
  fireEvent.click(screen.getByText("明天 18:00"));
  expect(onSelect).toHaveBeenLastCalledWith(+new Date(2026, 11, 19, 18));
  fireEvent.click(screen.getByText("周五 12/25 18:00"));
  expect(onSelect).toHaveBeenLastCalledWith(+new Date(2026, 11, 25, 18));
  act(() => vi.advanceTimersByTime(6 * 3600000));
  fireEvent.click(screen.getByText("今天 18:00"));
  expect(onSelect).toHaveBeenLastCalledWith(+new Date(2026, 11, 19, 18));
});
it("shows each due instant once even when Friday and today coincide", () => {
  const entries = duePresets(+new Date(2026, 11, 18, 16));
  expect(new Set(entries.map((e) => e.at)).size).toBe(entries.length);
  expect(entries.find((e) => e.id === "next_monday")?.label).toBe("周一 12/21 09:30");
});
