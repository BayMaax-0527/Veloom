import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { setActiveLocale } from "@veloom/shared/I18n.js";
import type { LiteRequest, LiteView } from "@veloom/shared/LoomLite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProactiveAgent } from "../app/UseProactiveAgent.js";
import { createEmptyCoreState, installMockVeloomClient } from "../services/VeloomClient.js";
import { ProactiveAgentView } from "./ProactiveAgentView.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ProactiveAgentTestHarness({
  active,
  permissions,
  snapshot,
  respondPermission,
  respond,
  onCapture,
}: {
  active: boolean;
  permissions?: React.ComponentProps<typeof ProactiveAgentView>["permissions"];
  snapshot: React.ComponentProps<typeof ProactiveAgentView>["snapshot"];
  respondPermission: React.ComponentProps<typeof ProactiveAgentView>["respondPermission"];
  respond: React.ComponentProps<typeof ProactiveAgentView>["respond"];
  onCapture: (agent: ReturnType<typeof useProactiveAgent>) => void;
}) {
  const agent = useProactiveAgent(active, 0, "p1");
  onCapture(agent);
  return active ? (
    <ProactiveAgentView
      agent={agent}
      snapshot={snapshot}
      defaultDomain="work"
      enterKeyMode="enter"
      running={false}
      permissions={permissions}
      respondPermission={respondPermission}
      respond={respond}
      onSettings={vi.fn()}
      onRefresh={vi.fn(async () => {})}
      onRun={vi.fn(async () => {})}
    />
  ) : null;
}

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  setActiveLocale("zh-CN");
});

describe("R5-P1-14 & R5-P1-15: Decoupled Loomi send lock, background error persistence, shared draft hide & fallback approvals", () => {
  it("allows todo/card actions during in-flight chat, keeps error & hides sent draft across tab switches, and renders fallback approvals on empty timeline", async () => {
    const baseView: LiteView = {
      turns: [],
      cards: [],
      work: [
        {
          id: "w-1",
          revision: 1,
          title: "整理会议纪要",
          kind: "owner_todo",
          progress: "open",
          domain: "work",
          note: "",
          muted: false,
          paths: [],
          citations: [],
          updatedAt: 1,
        },
      ],
      gaps: [],
    };
    const chatDeferred = createDeferred<LiteView>();
    const lite = vi.fn(async (req: LiteRequest) => {
      if (req.op === "chat") return chatDeferred.promise;
      return baseView;
    });
    restore = installMockVeloomClient({ loom2: { core: { lite } } }).restore;

    const snapshot = createEmptyCoreState();
    snapshot.options.enabled = true;
    const respondPermission = vi.fn(async () => {});
    const respond = vi.fn(async () => {});
    let latestAgent!: ReturnType<typeof useProactiveAgent>;
    const perms = [
      {
        requestId: "perm-empty-1",
        sessionId: "loomi:lagging-1",
        title: "读取本地文档",
        kind: "read" as const,
        summary: "notes.md",
        options: [{ optionId: "allow", name: "允许", kind: "allow_once" as const }],
      },
    ];
    const renderHarness = (active: boolean, permissions?: typeof perms) => (
      <ProactiveAgentTestHarness
        active={active}
        permissions={permissions}
        snapshot={snapshot}
        respondPermission={respondPermission}
        respond={respond}
        onCapture={(agent) => {
          latestAgent = agent;
        }}
      />
    );

    const view = render(renderHarness(true, perms));

    expect(await screen.findByText("读取本地文档")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith("loomi:lagging-1", "perm-empty-1", "allow")
    );

    const input = screen.getByLabelText("给 Loomi 发消息") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "帮我生成季度总结" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("");

    let todoOk = false;
    await act(async () => {
      todoOk = await latestAgent.run({ op: "update", workId: "w-1", revision: 1, progress: "done" });
    });
    expect(todoOk).toBe(true);
    expect(lite).toHaveBeenCalledWith(expect.objectContaining({ op: "update", workId: "w-1" }));

    view.rerender(renderHarness(false));
    view.rerender(renderHarness(true));
    const remountedInput = (await screen.findByLabelText("给 Loomi 发消息")) as HTMLTextAreaElement;
    expect(remountedInput.value).toBe("");

    view.rerender(renderHarness(false));
    await act(async () => {
      chatDeferred.reject(new Error("后台连接中断"));
      await Promise.resolve();
    });
    view.rerender(renderHarness(true));
    expect(await screen.findByText(/后台连接中断/)).toBeTruthy();
    expect((screen.getByLabelText("给 Loomi 发消息") as HTMLTextAreaElement).value).toBe("帮我生成季度总结");
  });
});
