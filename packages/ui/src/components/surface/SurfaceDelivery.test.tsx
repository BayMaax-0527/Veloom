import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  SurfaceActionResult,
  SurfaceRecord,
  SurfaceRequest,
} from "@veloom/shared/surface/SurfaceStorage.js";
import { afterEach, expect, it, vi } from "vitest";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../../services/VeloomClient.js";
import { MarkdownView } from "../MarkdownView.js";

const owner = { kind: "chat" as const, sessionId: "s", messageId: "m", blockId: "b" };
const start = new Date(2026, 10, 2, 14).toISOString();
const end = new Date(2026, 10, 2, 15).toISOString();
const panel = {
  root: "card",
  state: {},
  elements: {
    card: { type: "Card", props: { title: "复核" }, children: ["draft", "event"] },
    draft: {
      type: "LoomiDraft",
      props: {
        title: "季度报告",
        body: "原文",
        account: "a",
        to: "first@example.org",
        followUpExpectation: { expectsReply: true, expectedByMs: Date.parse(end) },
      },
    },
    event: {
      type: "LoomiEvent",
      props: {
        title: "开会",
        time: "错误时间 09:00",
        startIso: start,
        endIso: end,
        calendarId: "work",
        location: "小会议室",
      },
    },
  },
};
const view = (
  <MarkdownView
    surface={{ owner }}
    content={"\u0060\u0060\u0060veloom-ui\n" + JSON.stringify(panel) + "\n\u0060\u0060\u0060"}
  />
);
afterEach(() => {
  cleanup();
  resetVeloomClient();
});
function setup(enabled = true) {
  const state: SurfaceRecord = {
    revision: 0,
    changes: {},
    canShare: true,
    targets: {
      accounts: enabled
        ? [
            { id: "a", name: "A", email: "a@example.org" },
            { id: "b", name: "B", email: "b@example.org" },
          ]
        : [],
      calendars: enabled ? [{ id: "work", name: "工作日历" }] : [],
    },
  };
  const sendMail = vi.fn(
    async (): Promise<SurfaceActionResult> => ({ ok: true, status: "accepted", detail: "b@example.org" })
  );
  const createCalendarEvent = vi.fn(
    async (): Promise<SurfaceActionResult> => ({ ok: true, status: "verified", conflictTitle: "定期例会" })
  );
  const exportCalendarIcs = vi.fn(async () => ({ ok: true, fileName: "demo.ics" }));
  const read = vi.fn(async (_input: SurfaceRequest) => state);
  setVeloomClient(
    createMockVeloomClient({ surface: { state: read, sendMail, createCalendarEvent, exportCalendarIcs } })
  );
  return { sendMail, createCalendarEvent, exportCalendarIcs, read, state };
}
it("edits the actual recipients and sender, distinguishes SMTP acceptance and restores a verified receipt", async () => {
  const { sendMail, read, state } = setup();
  const page = render(view);
  const choose = await screen.findByLabelText("发件人");
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ targets: "both" }));
  expect((choose as HTMLSelectElement).value).toBe("a");
  expect(sendMail).not.toHaveBeenCalled();
  fireEvent.change(choose, { target: { value: "b" } });
  fireEvent.change(screen.getByLabelText("收件人"), { target: { value: "other@example.org" } });
  fireEvent.change(screen.getByLabelText("邮件正文"), { target: { value: "用户确认的正文" } });
  fireEvent.change(screen.getByLabelText("抄送"), { target: { value: "cc@example.org" } });
  fireEvent.click(screen.getByRole("button", { name: "确认发送邮件" }));
  await screen.findByText(/发件服务器已接收/);
  expect(sendMail).toHaveBeenCalledWith(
    expect.objectContaining({
      owner,
      elementId: "draft",
      accountId: "b",
      from: "b@example.org",
      to: "other@example.org",
      body: "用户确认的正文",
      cc: ["cc@example.org"],
      followUpExpectation: expect.objectContaining({ expectsReply: true, expectedByMs: Date.parse(end) }),
    })
  );
  page.unmount();
  state.receipts = {
    "mail:draft": {
      ok: true,
      status: "verified",
      mail: { to: "other@example.org", subject: "新主题", body: "已确认的正文" },
    },
  };
  render(view);
  await screen.findByText("已发送");
  expect(screen.getByText("已确认的正文")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "确认发送邮件" })).toBeNull();
  expect(sendMail).toHaveBeenCalledOnce();
});
it("uses editable ISO-derived local times instead of the independent suggestion caption", async () => {
  const { createCalendarEvent } = setup();
  render(view);
  const field = (await screen.findByLabelText("开始")) as HTMLInputElement;
  expect(Date.parse(field.value)).toBe(Date.parse(start));
  expect(screen.queryByText(/错误时间/)).toBeNull();
  expect((screen.getByLabelText("目标日历") as HTMLSelectElement).value).toBe("work");
  fireEvent.change(field, { target: { value: "2026-11-02T13:00" } });
  fireEvent.change(screen.getByLabelText("地点"), { target: { value: "线上" } });
  fireEvent.click(screen.getByRole("button", { name: "确认创建日程" }));
  await screen.findByText(/定期例会/);
  expect(createCalendarEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      elementId: "event",
      calendarId: "work",
      startIso: new Date(2026, 10, 2, 13).toISOString(),
      endIso: end,
      location: "线上",
    })
  );
});
it("degrades to copy and ICS when delivery is unavailable", async () => {
  const { sendMail, createCalendarEvent, exportCalendarIcs } = setup(false);
  render(view);
  await screen.findByText(/暂无可用发件邮箱/);
  expect(screen.queryByRole("button", { name: /确认发送邮件|确认创建日程/ })).toBeNull();
  expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /\.ics/i }));
  await waitFor(() =>
    expect(exportCalendarIcs).toHaveBeenCalledWith(
      expect.objectContaining({ startIso: start, endIso: end, title: "开会" })
    )
  );
  expect(sendMail).not.toHaveBeenCalled();
  expect(createCalendarEvent).not.toHaveBeenCalled();
});

it("shares unconfirmed edits between views of this card and preserves them through source view", async () => {
  const { sendMail, createCalendarEvent, read } = setup();
  const first = render(view);
  fireEvent.change(await screen.findByLabelText("发件人"), { target: { value: "b" } });
  fireEvent.change(screen.getByLabelText("收件人"), { target: { value: "review@example.org" } });
  fireEvent.change(screen.getByLabelText("邮件正文"), { target: { value: "修订正文" } });
  fireEvent.change(screen.getByLabelText("地点"), { target: { value: "视频会议" } });
  const other = render(view);
  expect(screen.getAllByDisplayValue("修订正文")).toHaveLength(2);
  expect(screen.getAllByDisplayValue("视频会议")).toHaveLength(2);
  other.unmount();
  const source = first.container.querySelector("button[aria-pressed]")!;
  fireEvent.click(source);
  expect(screen.queryByDisplayValue("修订正文")).toBeNull();
  fireEvent.click(source);
  expect((screen.getByLabelText("发件人") as HTMLSelectElement).value).toBe("b");
  for (const text of ["review@example.org", "修订正文", "视频会议"])
    expect(screen.getByDisplayValue(text)).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  expect(sendMail).not.toHaveBeenCalled();
  expect(createCalendarEvent).not.toHaveBeenCalled();
});
