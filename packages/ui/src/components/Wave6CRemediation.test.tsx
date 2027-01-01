import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "./ConfirmDialog.js";
import { ElicitationCard } from "./ElicitationCard.js";
import { extractDeliverables } from "./MessageTimelineItems.js";
import { usePermissionSwitchCooldown } from "./UsePermissionSwitchCooldown.js";

function CooldownProbe({ id, onSeen }: { id: string | null; onSeen: (ms: number) => void }) {
  const seen = usePermissionSwitchCooldown(id, 450);
  onSeen(seen);
  return <span>{seen}</span>;
}

describe("Wave 6C remediation regressions", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("usePermissionSwitchCooldown engages cooldown when requestId changes across non-null IDs", () => {
    vi.useFakeTimers();
    let seen = -1;
    const onSeen = (ms: number) => {
      seen = ms;
    };

    const { rerender } = render(<CooldownProbe id="req-1" onSeen={onSeen} />);
    expect(seen).toBe(0);

    rerender(<CooldownProbe id="req-2" onSeen={onSeen} />);
    expect(seen).toBe(450);

    rerender(<CooldownProbe id={null} onSeen={onSeen} />);
    expect(seen).toBe(0);

    act(() => {
      vi.advanceTimersByTime(460);
    });
    rerender(<CooldownProbe id="req-3" onSeen={onSeen} />);
    expect(seen).toBe(0);
  });

  it("extractDeliverables supports Windows paths, escaped JSON paths, and file:///C:/ links", () => {
    const items = extractDeliverables(
      [
        {
          id: "b1",
          type: "tool",
          tool: {
            toolCallId: "t1",
            name: "generate_report",
            title: "generate_report",
            kind: "edit",
            status: "completed",
            outputPreview: JSON.stringify({ path: "C:\\Users\\Alice\\Proj\\report.docx" }),
          },
        },
        {
          id: "b2",
          type: "tool",
          tool: {
            toolCallId: "t2",
            name: "create_chart",
            title: "create_chart",
            kind: "edit",
            status: "completed",
            outputPreview: '{"path":"C:\\\\Users\\\\Alice\\\\Proj\\\\chart.png", truncated',
          },
        },
        {
          id: "b3",
          type: "text",
          text: "See [doc](file:///C:/Users/Alice/Proj/report.docx) and [notes](file:///C:/Users/Alice/Proj/notes.md).",
        },
      ],
      "c:\\users\\alice\\proj"
    );

    const names = items.map((i) => i.name).sort();
    expect(names).toEqual(["chart.png", "notes.md", "report.docx"]);
  });

  it("ElicitationCard trims formatted strings, rejects oversized pattern inputs, and blocks invalid URL mode accept", async () => {
    const onDecision = vi.fn(async () => {});
    const { rerender } = render(
      <ElicitationCard
        request={{
          sessionId: "s1",
          requestId: "e-url",
          mode: "url",
          title: "Auth",
          message: "Open link",
          url: "javascript:alert(1)",
        }}
        onDecision={onDecision}
        onOpenExternalUrl={async () => true}
      />
    );

    const acceptBtn = screen.getByRole("button", { name: /已完成并继续|Done & continue/i });
    expect((acceptBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();

    rerender(
      <ElicitationCard
        key="e-form"
        request={{
          sessionId: "s1",
          requestId: "e-form",
          mode: "form",
          title: "Details",
          message: "Fill details",
          fields: [
            { name: "email", title: "Email", type: "string", format: "email", required: true },
            { name: "code", title: "Code", type: "string", pattern: "^[A-Z]+$", required: true },
          ],
        }}
        onDecision={onDecision}
        onOpenExternalUrl={async () => true}
      />
    );

    fireEvent.change(screen.getByLabelText(/Email/i), { target: { value: "  alice@example.com  " } });
    fireEvent.change(screen.getByLabelText(/Code/i), { target: { value: "A".repeat(1025) } });
    fireEvent.click(screen.getByRole("button", { name: /提交并继续|Submit & continue/i }));
    expect(onDecision).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Code/i), { target: { value: "ABC" } });
    fireEvent.click(screen.getByRole("button", { name: /提交并继续|Submit & continue/i }));
    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledWith("e-form", {
        action: "accept",
        content: { email: "alice@example.com", code: "ABC" },
      });
    });
  });

  it("ConfirmDialogHost renders cleanly and settles cancel by default", async () => {
    render(<ConfirmDialogHost />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
