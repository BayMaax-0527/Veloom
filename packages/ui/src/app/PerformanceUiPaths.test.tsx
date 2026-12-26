import { act, cleanup, render, screen } from "@testing-library/react";
import type { MessageRecord, StreamEvent } from "@veloom/shared";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { base64ToUint8Array } from "../components/PdfPreviewHelpers.js";
import { useChatStreamEvents } from "./UseChatStreamEvents.js";
import { useTranscriptWindow } from "./UseTranscriptWindow.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeMessages(count: number, sessionId = "s1"): MessageRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m-${i}`,
    sessionId,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `msg ${i}`,
    thought: "",
    toolCalls: [],
    providerId: "api:test",
    createdAt: new Date(2026, 11, 1, 0, 0, i).toISOString(),
  }));
}

function WindowHarness(props: {
  messages: MessageRecord[];
  session?: string;
  target?: string | null;
  targetToken?: unknown;
  editing?: string | null;
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const { from, to, before, after, requestJump } = useTranscriptWindow(
    props.messages,
    scrollerRef,
    props.session,
    props.target,
    props.editing ?? null,
    props.targetToken
  );
  return (
    <div ref={scrollerRef} data-testid="scroller" style={{ height: 400, overflowY: "auto" }}>
      <div className="chat-container">
        {before > 0 && <div data-testid="before" style={{ height: before }} />}
        {props.messages.slice(from, to).map((m) => (
          <div key={m.id} data-message-id={m.id}>
            {m.content}
          </div>
        ))}
        {after > 0 && <div data-testid="after" style={{ height: after }} />}
      </div>
      <button type="button" onClick={() => requestJump({ id: "m-5", align: "start" })}>
        jump-5
      </button>
    </div>
  );
}

describe("Performance UI paths", () => {
  it("mounts messageTarget on fresh mount, across loading empty->loaded, and on repeated target tokens", () => {
    const scrollToSpy = vi.fn();
    Element.prototype.scrollTo = scrollToSpy;
    const msgs = makeMessages(140, "s-target");

    // 1. Fresh mount with an early target (cross-session search / branch / trajectory jump)
    const { unmount } = render(
      <WindowHarness messages={msgs} session="s-target" target="m-10" targetToken={{ id: "m-10", n: 1 }} />
    );
    expect(screen.queryByText("msg 10")).toBeTruthy();
    expect(scrollToSpy).toHaveBeenCalled();
    unmount();

    // 2. Target arrives while session messages are still empty [], then loads 140 messages
    scrollToSpy.mockClear();
    const token2 = { id: "m-12", n: 2 };
    const view = render(<WindowHarness messages={[]} session="s-load" target="m-12" targetToken={token2} />);
    expect(screen.queryByText("msg 12")).toBeNull();
    view.rerender(<WindowHarness messages={msgs} session="s-load" target="m-12" targetToken={token2} />);
    expect(screen.queryByText("msg 12")).toBeTruthy();

    // 3. Re-jumping to the exact same message ID with a new target token object re-triggers jump
    scrollToSpy.mockClear();
    view.rerender(
      <WindowHarness messages={msgs} session="s-load" target="m-12" targetToken={{ id: "m-12", n: 3 }} />
    );
    expect(scrollToSpy).toHaveBeenCalled();
    view.unmount();

    // 4. Appending a new tail message while at tail keeps it mounted immediately without blank after spacer
    const tailView = render(<WindowHarness messages={msgs} session="s-tail" target={null} />);
    expect(screen.queryByText("msg 139")).toBeTruthy();
    const extended = [
      ...msgs,
      ...makeMessages(1, "s-tail").map((m) => ({ ...m, id: "m-140", content: "msg 140" })),
    ];
    tailView.rerender(<WindowHarness messages={extended} session="s-tail" target={null} />);
    expect(screen.queryByText("msg 140")).toBeTruthy();
    expect(tailView.queryByTestId("after")).toBeNull();
  });

  it("flushes buffered deltas of concurrent sessions when another session completes", () => {
    let listener: ((ev: StreamEvent) => void) | null = null;
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const origVeloom = window.veloom;
    Object.defineProperty(window, "veloom", {
      configurable: true,
      value: {
        chat: {
          onEvent: (fn: (ev: StreamEvent) => void) => {
            listener = fn;
            return () => {
              listener = null;
            };
          },
        },
        sessions: {
          list: vi.fn(async () => []),
        },
      },
    });

    function StreamHarness() {
      const activeProjectPathRef = useRef<string | undefined>(undefined);
      const activeSessionRef = useRef<string | null>("sess-a");
      const searchQueryRef = useRef("");
      const navigateRef = useRef(() => {});
      const messagesFetchSeqRef = useRef(0);
      const state = useChatStreamEvents({
        activeProjectId: null,
        activeSessionId: "sess-a",
        currentProviderId: "api:test",
        currentProviderConfig: null,
        activeProjectPathRef,
        activeSessionRef,
        searchQueryRef,
        navigateRef,
        refreshDrafts: vi.fn(async () => {}),
        refreshLoomOverview: vi.fn(async () => {}),
        reloadExtensions: vi.fn(async () => {}),
        setDrafts: vi.fn(),
        setShowRightPane: vi.fn(),
        setSystemTheme: vi.fn(),
        setProviderConfigs: vi.fn(),
        setSessions: vi.fn(),
        setMessages: vi.fn(),
        enqueueWebUrl: vi.fn(),
        setPluginAuthProbes: vi.fn(),
        setInlineAiTasksByFile: vi.fn(),
        setErrorText: vi.fn(),
        messagesFetchSeqRef,
      });
      const blockA = state.liveTurns["sess-a"]?.blocks[0];
      return <div data-testid="sess-a-text">{blockA?.type === "text" ? blockA.text : ""}</div>;
    }

    try {
      render(<StreamHarness />);
      expect(listener).toBeTypeOf("function");

      act(() => {
        listener!({
          type: "turn_started",
          sessionId: "sess-a",
          providerId: "api:test",
          startedAt: Date.now(),
        });
        listener!({
          type: "turn_started",
          sessionId: "sess-b",
          providerId: "api:test",
          startedAt: Date.now(),
        });
        // Buffer a delta for Session A (held inside rAF window)
        listener!({
          type: "text_delta",
          sessionId: "sess-a",
          text: "buffered-delta-a",
        });
        // Session B completes before rAF fires -> must flush Session A's buffered delta too
        listener!({
          type: "turn_completed",
          sessionId: "sess-b",
          stopReason: "end_turn",
          message: makeMessages(1, "sess-b")[0]!,
        });
      });

      expect(screen.getByTestId("sess-a-text").textContent).toBe("buffered-delta-a");
    } finally {
      Object.defineProperty(window, "veloom", { configurable: true, value: origVeloom });
    }
  });

  it("base64ToUint8Array isolates ArrayBuffer copies so detaching a copy never corrupts cached PDF bytes", () => {
    const source = new Uint8Array([37, 80, 68, 70]).buffer;
    const copy1 = base64ToUint8Array(source);
    expect(Array.from(copy1)).toEqual([37, 80, 68, 70]);
    expect(copy1.buffer).not.toBe(source);
    copy1[0] = 0;
    const copy2 = base64ToUint8Array(source);
    expect(Array.from(copy2)).toEqual([37, 80, 68, 70]);
  });
});
