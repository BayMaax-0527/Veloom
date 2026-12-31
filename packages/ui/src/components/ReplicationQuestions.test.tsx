import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LoomiReplicationState } from "@veloom/shared/LoomLite.js";
import type { SessionGoalState, UserQuestionRequest } from "@veloom/shared/Types.js";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { renderAppComposer } from "../app/AppComposerAndChat.js";
import type { AppState } from "../app/UseAppState.js";
import { installMockVeloomClient, MOCK_DEFAULT_PREFERENCES } from "../services/VeloomClient.js";
import { LoomiDialog } from "./LoomiDialog.js";

const sessionId = "loomi:replication:monthly";
const question: UserQuestionRequest = {
  id: "question-2",
  sessionId,
  mode: "blocking",
  createdAt: 1,
  header: "确认两项业务口径",
  question: "1. **月份归属**：按入账月还是业务月？\n2. **内部抵销**：按金额还是比例？",
};
const goal: SessionGoalState = {
  id: "goal-1",
  sessionId,
  objective: "/replicate 按月汇总",
  replication: { mode: "replicate" },
  lastProgressSummary: "已核对来源与汇总表",
  status: "waiting_user",
  activation: "disarmed",
  roundCount: 1,
  maxRounds: 30,
  revision: 3,
  consecutiveBlockedChecks: 0,
  updatedAt: 1,
  question,
};
let restore: () => void;
afterEach(() => {
  cleanup();
  restore?.();
});
const answerQuestion = vi.fn().mockResolvedValue({ ok: true });
const steer = vi.fn().mockResolvedValue({ ok: true });
const queueFollowup = vi.fn();
function Chat({ state, live }: { state: SessionGoalState; live: boolean }) {
  const [input, setInput] = useState("");
  return renderAppComposer(
    {
      input,
      setInput,
      activeSessionId: sessionId,
      activeProjectId: "project",
      currentProviderId: "api:test",
      providers: [],
      sessions: [],
      attachments: [],
      setAttachments: vi.fn(),
      stream: { commandsBySession: {} },
      ext: { skills: [] },
      nav: {},
      actions: {},
      chatMemory: { activeQueuedItems: [] },
      prefs: { preferences: { ...MOCK_DEFAULT_PREFERENCES, agentRuntime: { busyEnterBehavior: "queue" } } },
      loom: { loomEnabled: false, loom2Snapshot: null },
      isStreaming: live,
      agentCollab: { goal: state },
      agentWorkflow: {
        queueFollowup,
        steer,
        answerQuestion,
        workflow: { pendingQuestion: live ? question : null },
        queue: { nextStep: [], nextTurn: [] },
      },
    } as unknown as AppState,
    false
  );
}

function verifyRound() {
  expect(screen.getAllByText("确认两项业务口径")).toHaveLength(1);
  const card = screen.getByRole("region", { name: "待回答的问题" });
  expect([...card.querySelectorAll("ol li strong")].map((el) => el.textContent)).toEqual([
    "月份归属",
    "内部抵销",
  ]);
  expect(card.textContent).not.toContain("**");
  expect(screen.getByText("已核对来源与汇总表")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "继续推进持续目标" })).toBeNull();
}
function send(text: string) {
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}
it("shows one Markdown question from workflow and goal, steers an interruption, and restores the original prompt after restart", async () => {
  restore = installMockVeloomClient().restore;
  const live = render(<Chat state={goal} live />);
  verifyRound();
  fireEvent.click(screen.getByRole("button", { name: "收起问题以自由输入" }));
  send("先别做，给我看差异");
  await waitFor(() => expect(steer).toHaveBeenCalledWith(sessionId, "先别做，给我看差异"));
  expect(queueFollowup).not.toHaveBeenCalled();
  expect(answerQuestion).not.toHaveBeenCalled();
  live.rerender(<Chat state={{ ...goal, status: "paused" }} live />);
  expect(screen.queryByText(question.header!)).toBeNull();
  live.unmount();
  render(<Chat state={goal} live={false} />);
  verifyRound();
  send("按入账月和内部交易金额");
  expect(answerQuestion).toHaveBeenCalledExactlyOnceWith(sessionId, {
    requestId: question.id,
    customText: "按入账月和内部交易金额",
  });
});

async function popup(live: boolean) {
  const controlReplication = vi.fn().mockResolvedValue({ ok: true });
  const chat = vi.fn();
  const hide = vi.fn();
  const state: LoomiReplicationState = {
    sessionId,
    goal: { ...goal, replication: { mode: "replay", skillId: "monthly" } },
    pendingQuestion: question,
  };
  const getReplication = vi.fn(async () => state);
  let notify!: (sid: string) => void;
  restore = installMockVeloomClient({
    loomiPopup: {
      context: async () => ({
        theme: "light",
        enabled: true,
        domain: "work",
        project: { name: "项目", path: "/folder", id: "project" },
        appearance: undefined,
        enterKeyMode: "enter",
        models: [],
        executions: live
          ? [
              {
                origin: "popup",
                requestId: "run-id",
                sessionId,
                label: "等待补充",
                sequence: 2,
                startedAt: 2,
                waitingForInput: true,
              },
            ]
          : [],
      }),
      chat,
      hide,
      controlReplication,
      getReplication,
      onReplicationChanged: (fn) => {
        notify = fn;
        return () => {};
      },
    },
    quickInbox: { getDroppedFilePaths: () => ["/folder/明细.xlsx"] },
  }).restore;
  render(<LoomiDialog />);
  await screen.findByText(question.header!);
  expect(getReplication).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: "project", domain: "work" })
  );
  return {
    chat,
    hide,
    controlReplication,
    update: (next: SessionGoalState | null) =>
      act(async () => {
        state.goal = next;
        state.pendingQuestion = next?.question ?? null;
        notify(sessionId);
      }),
  };
}
it("routes an actual drop and free-form interjection to the waiting popup run, keeping the question available", async () => {
  const { chat, controlReplication, hide } = await popup(true);
  verifyRound();
  fireEvent.drop(screen.getByRole("dialog"), {
    dataTransfer: { types: ["Files"], files: [new File(["data"], "明细.xlsx")] },
  });
  await screen.findByText("明细.xlsx");
  send("先核对补充的明细");
  await waitFor(() =>
    expect(controlReplication).toHaveBeenCalledExactlyOnceWith(sessionId, {
      text: "先核对补充的明细",
      attachments: [expect.objectContaining({ path: "/folder/明细.xlsx" })],
    })
  );
  expect(chat).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重新打开待回答的问题" }));
  verifyRound();
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
  expect(hide).not.toHaveBeenCalled();
});

it("answers a restored Loomi question once and keeps pause, resume and cancellation scoped to that goal", async () => {
  const { chat, controlReplication, update } = await popup(false);
  fireEvent.click(screen.getByRole("button", { name: "暂停持续目标" }));
  expect(controlReplication).toHaveBeenCalledWith(sessionId, "pause");
  await update({ ...goal, status: "paused" });
  expect(screen.queryByText(question.header!)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "继续推进持续目标" }));
  expect(controlReplication).toHaveBeenCalledWith(sessionId, "resume");
  await update(goal);
  send("按业务月汇总");
  expect(controlReplication).toHaveBeenLastCalledWith(sessionId, {
    requestId: question.id,
    customText: "按业务月汇总",
  });
  expect(chat).not.toHaveBeenCalled();
  await update({ ...goal, status: "active", activation: "armed", question: undefined });
  expect(screen.queryByText(question.header!)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "清除持续目标" }));
  expect(controlReplication).toHaveBeenCalledWith(sessionId, "clear");
  expect(controlReplication).toHaveBeenCalledTimes(4);
  await update(null);
  expect(document.querySelector("[data-goal-status]")).toBeNull();
});

it("shows the reply to a restored question in the originating popup", async () => {
  const { controlReplication } = await popup(false);
  controlReplication.mockResolvedValueOnce({ ok: true, reply: { text: "本期已按业务月重算并完成核对" } });
  send("按业务月汇总");
  expect(await screen.findByText("本期已按业务月重算并完成核对")).toBeTruthy();
});
