import { useRef, useState } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionRecord, StreamEvent } from "@veloom/shared/Types.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { useChatActions, type UseChatActionsParams } from "../app/UseChatActions.js";
import { useChatSessionMemory } from "../app/UseChatSessionMemory.js";
import { useTaskAccess } from "./TaskAccessMenu.js";

const listeners = new Set<(event: StreamEvent) => void>();
const emit = (event: StreamEvent) => {
  for (const listener of listeners) listener(event);
};
const modelId = "model";
const providerId = "api:demo";
const session = { id: "created", providerId, modelId, projectId: "p" } as SessionRecord;
const noop = () => {};
let restore = noop;
afterEach(() => {
  cleanup();
  restore();
  listeners.clear();
});
function bridge() {
  const send = vi.fn(async (id: string, ..._rest: unknown[]) => {
    emit({ type: "turn_started", sessionId: id, providerId, startedAt: 1 });
    return { ok: true };
  });
  restore = installMockVeloomClient({
    sessions: { create: async () => session, updateConfig: async () => ({ session, config: null }) },
    chat: {
      send,
      onEvent: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  }).restore;
  return send;
}

for (const preset of ["ask", "assist", "full"] as const) {
  it("sends the same " + preset + " choice through draft, real session and quick chat", async () => {
    const send = bridge();
    const { result } = renderHook(() => {
      const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
      const taskMenu = useTaskAccess(activeSessionId ?? "draft", providerId, modelId, "p", "account");
      const actions = useChatActions({
        taskMenu,
        activeSessionId,
        setActiveSessionId,
        activeSession: activeSessionId ? session : null,
        activeProjectId: "p",
        activeSessionRef: useRef<string | null>(null),
        displayedProjectId: useRef("p"),
        input: "first",
        quickInput: "second",
        quickPrompt: () => "second",
        attachments: [],
        quickAttachments: [],
        quickSources: [],
        draftProviderId: providerId,
        currentProviderId: providerId,
        draftModelId: modelId,
        visibleModelId: modelId,
        setInput: noop,
        setQuickInput: noop,
        setAttachments: noop,
        setQuickAttachments: noop,
        setQuickSources: noop,
        setQuickShowTranscript: noop,
        setSessions: noop,
        setMessages: noop,
        setMessageTarget: noop,
        stickToBottomRef: { current: false },
        setShowJumpBottom: noop,
        setErrorText: noop,
        retainUnsent: noop,
        restoreText: noop,
        setSessionToast: noop,
      } as unknown as UseChatActionsParams);
      return { actions, taskMenu };
    });
    const choice = { providerId, modelId, preset, noDesktop: true };
    act(() => result.current.taskMenu.set(choice));
    await act(async () => result.current.actions.handleSend());
    expect(result.current.taskMenu.value).toEqual(choice);
    await act(async () => result.current.actions.handleSend(true));
    expect(send.mock.calls.map((call) => [call[0], call[1], call[5]])).toEqual([
      ["created", "first", choice],
      ["created", "second", choice],
    ]);
    act(() => emit({ type: "approvals_cleared" }));
    expect(result.current.taskMenu.value.preset).toBe("ask");
  });
}

it("keeps choices scoped to a chat, account and model and never restores revoked full access", () => {
  bridge();
  const first = { id: "a", project: "p", provider: providerId, model: modelId, account: "1" };
  const { result, rerender } = renderHook(
    ({ id, project, provider, model, account }) => useTaskAccess(id, provider, model, project, account),
    { initialProps: first }
  );
  const full = () => act(() => result.current.set({ providerId, modelId, preset: "full" }));
  full();
  rerender({ ...first, id: "b" });
  expect(result.current.value.preset).toBe("ask");
  act(() => result.current.set({ providerId, modelId, preset: "assist" }));
  rerender(first);
  expect(result.current.value.preset).toBe("full");
  for (const change of [{ model: "other" }, { provider: "codex" }, { account: "2" }, { project: "p2" }]) {
    full();
    rerender({ ...first, ...change });
    expect(result.current.value.preset).toBe("ask");
    rerender(first);
    expect(result.current.value.preset).toBe("ask");
  }
  full();
  act(() => emit({ type: "approvals_cleared", providerId: "api:unrelated" }));
  expect(result.current.value.preset).toBe("full");
  act(() => emit({ type: "approvals_cleared", providerId }));
  expect(result.current.value.preset).toBe("ask");
  full();
  act(() => emit({ type: "app_state_restored" }));
  expect(result.current.value.preset).toBe("ask");
});

for (const [initial, live, expected] of [
  ["full", "full", "full"],
  ["ask", "full", "ask"],
  ["assist", "full", "assist"],
  ["full", "assist", "assist"],
  ["full", "ask", "ask"],
  ["full", "other", "ask"],
  ["full", "clear", "ask"],
] as const) {
  it("queued " + initial + " with " + live + " at dispatch uses " + expected, async () => {
    const send = bridge();
    const { result, rerender } = renderHook(
      ({ preset, other }: { preset: TaskAccess["preset"]; other: boolean }) => {
        const active = other ? { ...session, id: "other" } : session;
        return useChatSessionMemory({
          task: { providerId, modelId, preset, noDesktop: true },
          activeSessionId: active.id,
          activeSession: active,
          activeProjectId: "p",
          sessions: [session],
          visibleModelId: modelId,
          access: { allows: () => true, instances: {}, grants: new Map(), signals: new Map() },
          input: "queued",
          attachments: [],
          setInput: noop,
          setAttachments: noop,
        });
      },
      { initialProps: { preset: initial, other: false } }
    );
    act(() => result.current.enqueueFollowUp());
    if (live === "clear") act(() => emit({ type: "approvals_cleared" }));
    else rerender({ preset: live === "other" ? "full" : live, other: live === "other" });
    act(() => emit({ type: "turn_released", sessionId: session.id, outcome: "completed" }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0][0]).toBe(session.id);
    expect(send.mock.calls[0][5]).toMatchObject({ providerId, modelId, preset: expected, noDesktop: true });
  });
}

it("local follow-up dispatch preserves the original replay selection with the session's access choice", async () => {
  const send = bridge();
  const replay = { name: "集团 月报", selectedSkillId: "monthly" };
  const { result } = renderHook(() =>
    useChatSessionMemory({
      activeSessionId: session.id,
      activeSession: session,
      activeProjectId: "p",
      sessions: [session],
      visibleModelId: modelId,
      task: { providerId, modelId, preset: "ask" },
      access: { allows: () => true, instances: {}, grants: new Map(), signals: new Map() },
      input: "/replay 集团 月报 追加环比",
      attachments: [],
      setInput: noop,
      setAttachments: noop,
    })
  );
  act(() => result.current.enqueueFollowUp(replay));
  act(() => emit({ type: "turn_released", sessionId: session.id, outcome: "completed" }));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0][5]).toMatchObject({ providerId, modelId, preset: "ask" });
  expect(send.mock.calls[0][6]).toEqual({ replay });
});
