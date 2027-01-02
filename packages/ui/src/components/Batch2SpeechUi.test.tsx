import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidechatThread, SpeechSessionEvent } from "@veloom/shared";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { RightWorkbenchTabBody } from "./RightWorkbenchTabBody.js";
import { SidechatTab } from "./SidechatTab.js";
import { useComposerAutocomplete } from "./UseComposerAutocomplete.js";
import { SPEECH_EVENT_CANCELLED_PREFIX, useSpeechRecorder } from "./UseSpeechRecorder.js";
import { useDocDictation } from "./markdown/UseDocDictation.js";
import { useMarkdownEditorDictation } from "./markdown/UseMarkdownEditorDictation.js";

interface FakeAudioHandle {
  trackStop: ReturnType<typeof vi.fn>;
  ctxClose: ReturnType<typeof vi.fn>;
  resumeSpy: ReturnType<typeof vi.fn>;
}

function installFakeAudioEnv(opts?: {
  initialCtxState?: "running" | "suspended";
  resumeImpl?: () => Promise<void>;
}) {
  const handles: FakeAudioHandle[] = [];
  const origMediaDevices = navigator.mediaDevices;
  const origAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
  const origRaf = window.requestAnimationFrame;
  const origCaf = window.cancelAnimationFrame;

  const trackStops: Array<ReturnType<typeof vi.fn>> = [];
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const trackStop = vi.fn();
        trackStops.push(trackStop);
        return { getTracks: () => [{ stop: trackStop }] };
      }),
    },
  });

  class FakeAudioContext {
    state = opts?.initialCtxState ?? "running";
    sampleRate = 16000;
    destination = {};
    ctxClose = vi.fn(async () => {
      this.state = "closed" as "running";
    });
    resumeSpy = vi.fn(async () => {
      if (opts?.resumeImpl) {
        await opts.resumeImpl();
      }
      this.state = "running";
    });
    constructor() {
      handles.push({
        trackStop: trackStops[trackStops.length - 1] ?? vi.fn(),
        ctxClose: this.ctxClose,
        resumeSpy: this.resumeSpy,
      });
    }
    resume() {
      return this.resumeSpy();
    }
    createMediaStreamSource() {
      return { connect: vi.fn() };
    }
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.72,
        connect: vi.fn(),
        getByteTimeDomainData: (arr: Uint8Array) => arr.fill(128),
      };
    }
    createScriptProcessor() {
      return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
    }
    createGain() {
      return { gain: { value: 0 }, connect: vi.fn() };
    }
    close() {
      return this.ctxClose();
    }
  }

  (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  window.requestAnimationFrame = vi.fn(() => 1);
  window.cancelAnimationFrame = vi.fn();

  return {
    handles,
    trackStops,
    restore: () => {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMediaDevices });
      (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
    },
  };
}

function createSpeechMock(opts?: {
  onStop?: (sessionId: string) => Promise<{ ok: boolean; text: string; recordedAudioPath?: string }>;
  onStart?: (input?: { recordAudioPath?: string }) => Promise<{
    ok: boolean;
    sessionId: string;
    engine: "local_sensevoice";
    recordedAudioPath?: string;
  }>;
}) {
  let seq = 0;
  const listeners = new Set<(evt: SpeechSessionEvent) => void>();
  const startSession = vi.fn(async (input?: { recordAudioPath?: string }) => {
    if (opts?.onStart) return opts.onStart(input);
    seq += 1;
    return {
      ok: true,
      sessionId: `sp-${seq}`,
      engine: "local_sensevoice" as const,
      recordedAudioPath: input?.recordAudioPath,
    };
  });
  const stopSession = vi.fn(async (sid: string) => {
    if (opts?.onStop) return opts.onStop(sid);
    return { ok: true, text: "finalized voice text" };
  });
  const cancelSession = vi.fn(async () => ({ ok: true }));
  const client = installMockVeloomClient({
    speech: {
      getStatus: vi.fn(async () => ({
        state: "ready",
        preferences: {
          engine: "local_sensevoice",
          downloadSource: "auto",
          language: "auto",
          inputDeviceId: null,
          cloudProfileId: null,
          cloudModel: "",
          injectLoomGlossary: true,
        },
        cloudProfiles: [],
      })),
      checkMicPermission: vi.fn(async () => ({ granted: true, status: "granted" })),
      startSession,
      pushAudioChunk: vi.fn(async () => ({ ok: true })),
      stopSession,
      cancelSession,
      onSessionEvent: (cb: (ev: SpeechSessionEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      onInstallProgress: () => () => {},
    } as never,
  });
  return {
    startSession,
    stopSession,
    cancelSession,
    emit: (evt: SpeechSessionEvent) => {
      for (const cb of [...listeners]) cb(evt);
    },
    restore: client.restore,
  };
}

const sampleThread: SidechatThread = {
  id: "sc-1",
  parentSessionId: "sess-1",
  title: "Sidechat",
  quoteText: "",
  providerId: "openai",
  running: false,
  createdAt: 1,
  updatedAt: 1,
  messages: [],
};

function AutocompleteSpeechHarness({
  showModal,
  wrapNonModalDialog,
}: {
  showModal: boolean;
  wrapNonModalDialog?: boolean;
}) {
  const [val, setVal] = useState("@read");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const speech = useSpeechRecorder({ value: val, onChange: setVal, textareaRef });
  const ac = useComposerAutocomplete({
    value: val,
    onChange: setVal,
    textareaRef,
    attachments: [],
    onChangeAttachments: vi.fn(),
    projectName: "demo",
    mentionCandidates: {
      files: [
        {
          id: "f1",
          kind: "file",
          name: "README.md",
          subtitle: "README.md",
          path: "/tmp/README.md",
          relativePath: "README.md",
        },
      ],
      loom: [],
      rules: [],
      plugins: [],
      conversations: [],
      sessionRefs: [],
    },
    providerPluginSkillNames: [],
    availableCommands: [],
    skills: [],
    promptTemplates: [],
    enterKeyMode: "enter",
    isStreaming: false,
    canSend: true,
    canQueue: false,
    isSpeechRecording: speech.phase === "recording",
    onCancelSpeech: () => void speech.cancel(),
    onSend: vi.fn(),
  });

  const body = (
    <div>
      <button type="button" onClick={() => void speech.start()}>
        StartVoice
      </button>
      <span data-testid="phase">{speech.phase}</span>
      <span data-testid="popover">{ac.activePopoverMode ?? "none"}</span>
      <textarea
        ref={textareaRef}
        value={val}
        onChange={(e) => {
          setVal(e.target.value);
          ac.setCaretPos(e.target.selectionStart ?? e.target.value.length);
          ac.setPopoverDismissed(false);
        }}
        onFocus={(e) => ac.setCaretPos(e.target.value.length)}
        onKeyDown={ac.handleKeyDown}
      />
      {showModal ? (
        <div role="dialog" aria-modal="true">
          Confirm modal
        </div>
      ) : null}
    </div>
  );

  return wrapNonModalDialog ? <div role="dialog">{body}</div> : body;
}

function DictationHarness({ hiddenPage, hiddenTab }: { hiddenPage: boolean; hiddenTab: boolean }) {
  const [draft, setDraft] = useState("# Meeting\n");
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const bodyHostRef = useRef<HTMLDivElement | null>(null);
  const richRef = useRef(null);
  const audioBarRef = useRef(null);

  const { dictation } = useMarkdownEditorDictation({
    isMarkdown: true,
    managed: false,
    mode: "edit",
    isRichMode: false,
    draft,
    documentFilePath: "/tmp/proj/notes/note.md",
    projectRoot: "/tmp/proj",
    currentDraftRef: draftRef,
    textareaRef,
    previewRef,
    bodyHostRef,
    richRef,
    audioBarRef,
    audioPlayerState: { playing: false, viewMode: "closed", currentTime: 0 },
    setLocalDraft: setDraft,
    flashToast: vi.fn(),
  });

  return (
    <div className="vl-preserved-page" hidden={hiddenPage}>
      <div className="dp-root" style={{ display: hiddenTab ? "none" : "flex" }}>
        <div ref={bodyHostRef}>
          <button type="button" onClick={() => void dictation.start()}>
            StartDoc
          </button>
          <button type="button" onClick={() => void dictation.cancel()}>
            CancelDoc
          </button>
          <button type="button" onClick={() => void dictation.stop()}>
            StopDoc
          </button>
          <span data-testid="doc-phase">{dictation.phase}</span>
          <pre data-testid="doc-draft">{draft}</pre>
        </div>
      </div>
    </div>
  );
}

function DualRecordersHarness() {
  const [draft1, setDraft1] = useState("");
  const [docDraft, setDocDraft] = useState("");
  const docDraftRef = useRef(docDraft);
  docDraftRef.current = docDraft;
  const rec1 = useSpeechRecorder({ value: draft1, onChange: setDraft1 });
  const rec2 = useDocDictation({
    enabled: true,
    documentFilePath: "/tmp/proj/doc.md",
    projectRoot: "/tmp/proj",
    getDraft: () => docDraftRef.current,
    applyDraftUpdate: setDocDraft,
    onNotice: vi.fn(),
  });
  return (
    <div>
      <button type="button" onClick={() => void rec1.start()}>
        StartRec1
      </button>
      <button type="button" onClick={() => void rec2.start()}>
        StartRec2
      </button>
      <span data-testid="p1">{rec1.phase}</span>
      <span data-testid="p2">{rec2.phase}</span>
      <span data-testid="e1">{rec1.error ?? ""}</span>
    </div>
  );
}

function UnmountGuardHarness({ applyDraft }: { applyDraft: (next: string) => void }) {
  const d = useDocDictation({
    enabled: true,
    documentFilePath: "/tmp/proj/unmount.md",
    projectRoot: "/tmp/proj",
    getDraft: () => "# Draft\n",
    applyDraftUpdate: applyDraft,
    onNotice: vi.fn(),
  });
  return (
    <button type="button" onClick={() => void d.start()}>
      StartSuspended
    </button>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Batch 2 Speech / Dictation / Sidechat / Preemption UI regressions", () => {
  it("R1-P1-18: SidechatTab stops active recording cleanly when tab becomes inactive or RightWorkbenchTabBody hides", async () => {
    const audio = installFakeAudioEnv();
    const speechMock = createSpeechMock({
      onStop: async () => ({ ok: true, text: "saved sidechat draft" }),
    });
    try {
      const { rerender, container } = render(
        <SidechatTab
          thread={sampleThread}
          active={true}
          onSendMessage={vi.fn(async () => ({ ok: true }))}
          onStop={vi.fn(async () => ({ ok: true, stopped: true }))}
          onInsertToComposer={vi.fn()}
        />
      );

      const micBtn = container.querySelector("button.vl-speech-mic-btn") as HTMLButtonElement;
      expect(micBtn).toBeTruthy();
      fireEvent.click(micBtn);

      await waitFor(() => expect(speechMock.startSession).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(container.querySelector(".vl-speech-capsule")).toBeTruthy());

      // Switching away to another right-pane tab flips active -> false
      rerender(
        <SidechatTab
          thread={sampleThread}
          active={false}
          onSendMessage={vi.fn(async () => ({ ok: true }))}
          onStop={vi.fn(async () => ({ ok: true, stopped: true }))}
          onInsertToComposer={vi.fn()}
        />
      );

      await waitFor(() => expect(speechMock.stopSession).toHaveBeenCalledWith("sp-1"));
      expect(audio.handles[0]?.trackStop).toHaveBeenCalled();
      expect(audio.handles[0]?.ctxClose).toHaveBeenCalled();
      const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
      await waitFor(() => expect(textarea.value).toContain("saved sidechat draft"));

      // Verify RightWorkbenchTabBody hidden prop also disables active state on keep-alive SidechatTab
      cleanup();
      const { rerender: rerenderBody, container: bodyContainer } = render(
        <RightWorkbenchTabBody
          tabs={[
            { id: "tab-sc", kind: "sidechat", title: "Sidechat", sidechatId: "sc-1", sessionId: "sess-1" },
          ]}
          activeTabId="tab-sc"
          visible={true}
          hidden={false}
          projectId="p1"
          projectRoot="/tmp/proj"
          pendingDrafts={[]}
          activePreviewPath={null}
          sidechats={[sampleThread]}
          onRefreshDrafts={vi.fn(async () => {})}
          onAskAiForSelection={vi.fn()}
          onOpenFiles={vi.fn()}
          onOpenBrowser={vi.fn()}
          onOpenChanges={vi.fn()}
          onOpenTerminal={vi.fn()}
          onOpenFile={vi.fn()}
          onFileRenamed={vi.fn()}
          onFileDeleted={vi.fn()}
          onSetTabDirty={vi.fn()}
          onUpdateTabTitle={vi.fn()}
          onUpdateBrowserUrl={vi.fn()}
          onApplyDraft={vi.fn(async () => {})}
          onRejectDraft={vi.fn(async () => {})}
          onRegisterActiveTabSendAction={vi.fn()}
        />
      );
      const mic2 = bodyContainer.querySelector("button.vl-speech-mic-btn") as HTMLButtonElement;
      fireEvent.click(mic2);
      await waitFor(() => expect(speechMock.startSession).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(bodyContainer.querySelector(".vl-speech-capsule")).toBeTruthy());

      rerenderBody(
        <RightWorkbenchTabBody
          tabs={[
            { id: "tab-sc", kind: "sidechat", title: "Sidechat", sidechatId: "sc-1", sessionId: "sess-1" },
          ]}
          activeTabId="tab-sc"
          visible={true}
          hidden={true}
          projectId="p1"
          projectRoot="/tmp/proj"
          pendingDrafts={[]}
          activePreviewPath={null}
          sidechats={[sampleThread]}
          onRefreshDrafts={vi.fn(async () => {})}
          onAskAiForSelection={vi.fn()}
          onOpenFiles={vi.fn()}
          onOpenBrowser={vi.fn()}
          onOpenChanges={vi.fn()}
          onOpenTerminal={vi.fn()}
          onOpenFile={vi.fn()}
          onFileRenamed={vi.fn()}
          onFileDeleted={vi.fn()}
          onSetTabDirty={vi.fn()}
          onUpdateTabTitle={vi.fn()}
          onUpdateBrowserUrl={vi.fn()}
          onApplyDraft={vi.fn(async () => {})}
          onRejectDraft={vi.fn(async () => {})}
          onRegisterActiveTabSendAction={vi.fn()}
        />
      );
      await waitFor(() => expect(speechMock.stopSession).toHaveBeenCalledWith("sp-2"));
    } finally {
      audio.restore();
      speechMock.restore();
    }
  });

  it("R1-P1-19: Escape dismisses @ autocomplete or respects open modal before cancelling speech", async () => {
    const audio = installFakeAudioEnv();
    const speechMock = createSpeechMock();

    try {
      const { rerender } = render(<AutocompleteSpeechHarness showModal={false} />);
      const ta = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.focus(ta);
      await waitFor(() => expect(screen.getByTestId("popover").textContent).toBe("at"));

      fireEvent.click(screen.getByRole("button", { name: "StartVoice" }));
      await waitFor(() => expect(screen.getByTestId("phase").textContent).toBe("recording"));

      // First Escape closes @ autocomplete popover WITHOUT cancelling speech
      fireEvent.keyDown(ta, { key: "Escape" });
      await waitFor(() => expect(screen.getByTestId("popover").textContent).toBe("none"));
      expect(screen.getByTestId("phase").textContent).toBe("recording");
      expect(speechMock.cancelSession).not.toHaveBeenCalled();

      // Open modal dialog -> window Escape must NOT cancel speech
      rerender(<AutocompleteSpeechHarness showModal={true} />);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("phase").textContent).toBe("recording");
      expect(speechMock.cancelSession).not.toHaveBeenCalled();

      // Close modal -> second Escape with no popover/modal DOES cancel speech
      rerender(<AutocompleteSpeechHarness showModal={false} />);
      fireEvent.keyDown(ta, { key: "Escape" });
      await waitFor(() => expect(screen.getByTestId("phase").textContent).toBe("idle"));
      expect(speechMock.cancelSession).toHaveBeenCalledWith("sp-1");

      // Non-modal shell dialog wrapping its own textarea (LoomiPopup pattern) still allows Escape cancel
      rerender(<AutocompleteSpeechHarness showModal={false} wrapNonModalDialog={true} />);
      fireEvent.click(screen.getByRole("button", { name: "StartVoice" }));
      await waitFor(() => expect(screen.getByTestId("phase").textContent).toBe("recording"));
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.getByTestId("phase").textContent).toBe("idle"));
      expect(speechMock.cancelSession).toHaveBeenCalledWith("sp-2");
    } finally {
      audio.restore();
      speechMock.restore();
    }
  });

  it("R1-P1-22: Markdown dictation defers audio comment until stop(), keeps cancel clean, and stops when hidden", async () => {
    const audio = installFakeAudioEnv();
    const speechMock = createSpeechMock({
      onStop: async () => ({
        ok: true,
        text: "Final line",
        recordedAudioPath: "/tmp/proj/notes/.assets/note_saved.wav",
      }),
    });

    try {
      const { rerender } = render(<DictationHarness hiddenPage={false} hiddenTab={false} />);

      // 1. Start -> no audio comment written yet; partial + cancel leaves zero broken audio comment
      fireEvent.click(screen.getByRole("button", { name: "StartDoc" }));
      await waitFor(() => expect(screen.getByTestId("doc-phase").textContent).toBe("recording"));
      expect(screen.getByTestId("doc-draft").textContent).not.toContain("veloom-audio:");

      act(() => {
        speechMock.emit({ type: "partial", sessionId: "sp-1", text: "draft partial" });
      });
      await waitFor(() => expect(screen.getByTestId("doc-draft").textContent).toContain("draft partial"));

      fireEvent.click(screen.getByRole("button", { name: "CancelDoc" }));
      await waitFor(() => expect(screen.getByTestId("doc-phase").textContent).toBe("idle"));
      expect(speechMock.cancelSession).toHaveBeenCalledWith("sp-1");
      expect(screen.getByTestId("doc-draft").textContent).not.toContain("veloom-audio:");
      expect(screen.getByTestId("doc-draft").textContent).not.toContain("draft partial");

      // 2. Start again -> switching away from Space (.vl-preserved-page[hidden]) stops dictation and writes audio comment
      fireEvent.click(screen.getByRole("button", { name: "StartDoc" }));
      await waitFor(() => expect(screen.getByTestId("doc-phase").textContent).toBe("recording"));

      rerender(<DictationHarness hiddenPage={true} hiddenTab={false} />);
      await waitFor(() => expect(speechMock.stopSession).toHaveBeenCalledWith("sp-2"));
      await waitFor(() => expect(screen.getByTestId("doc-phase").textContent).toBe("idle"));
      expect(screen.getByTestId("doc-draft").textContent).toContain(
        "<!-- veloom-audio: .assets/note_saved.wav -->"
      );

      // 3. Switching keep-alive tab (display: none) also stops active dictation
      rerender(<DictationHarness hiddenPage={false} hiddenTab={false} />);
      fireEvent.click(screen.getByRole("button", { name: "StartDoc" }));
      await waitFor(() => expect(screen.getByTestId("doc-phase").textContent).toBe("recording"));

      rerender(<DictationHarness hiddenPage={false} hiddenTab={true} />);
      await waitFor(() => expect(speechMock.stopSession).toHaveBeenCalledWith("sp-3"));
      await waitFor(() => expect(screen.getByTestId("doc-phase").textContent).toBe("idle"));
    } finally {
      audio.restore();
      speechMock.restore();
    }
  });

  it("R2-P1-15: Exclusive preemption and remote cancel/error events release Recorder #1 mic and AudioContext cleanly", async () => {
    const audio = installFakeAudioEnv();
    const speechMock = createSpeechMock();

    try {
      render(<DualRecordersHarness />);

      // Start Recorder #1
      fireEvent.click(screen.getByRole("button", { name: "StartRec1" }));
      await waitFor(() => expect(screen.getByTestId("p1").textContent).toBe("recording"));
      const h1 = audio.handles[0]!;
      expect(h1.trackStop).not.toHaveBeenCalled();

      // Starting Recorder #2 immediately preempts Recorder #1 and releases its mic + AudioContext
      fireEvent.click(screen.getByRole("button", { name: "StartRec2" }));
      await waitFor(() => expect(screen.getByTestId("p1").textContent).toBe("idle"));
      await waitFor(() => expect(screen.getByTestId("p2").textContent).toBe("recording"));
      expect(h1.trackStop).toHaveBeenCalled();
      expect(h1.ctxClose).toHaveBeenCalled();

      // Cross-window backend preemption status event stops Recorder #2 cleanly
      const h2 = audio.handles[1]!;
      act(() => {
        speechMock.emit({
          type: "status",
          sessionId: "sp-2",
          message: `${SPEECH_EVENT_CANCELLED_PREFIX}preempted`,
        });
      });
      await waitFor(() => expect(screen.getByTestId("p2").textContent).toBe("idle"));
      expect(h2.trackStop).toHaveBeenCalled();
      expect(h2.ctxClose).toHaveBeenCalled();

      // Worker crash error event aborts Recorder #1 cleanly and exposes error
      fireEvent.click(screen.getByRole("button", { name: "StartRec1" }));
      await waitFor(() => expect(screen.getByTestId("p1").textContent).toBe("recording"));
      const h3 = audio.handles[2]!;
      act(() => {
        speechMock.emit({ type: "error", sessionId: "sp-3", error: "worker crashed" });
      });
      await waitFor(() => expect(screen.getByTestId("p1").textContent).toBe("idle"));
      expect(h3.trackStop).toHaveBeenCalled();
      expect(h3.ctxClose).toHaveBeenCalled();
      expect(screen.getByTestId("e1").textContent).toBe("worker crashed");
    } finally {
      audio.restore();
      speechMock.restore();
    }
  });

  it("R2-P1-16: UseDocDictation cleans up mic tracks and AudioContext when unmounted during suspended audioCtx.resume()", async () => {
    let resolveResume!: () => void;
    const resumePending = new Promise<void>((resolve) => {
      resolveResume = resolve;
    });
    const audio = installFakeAudioEnv({
      initialCtxState: "suspended",
      resumeImpl: () => resumePending,
    });
    const speechMock = createSpeechMock();
    const applyDraft = vi.fn();

    try {
      const { unmount } = render(<UnmountGuardHarness applyDraft={applyDraft} />);
      fireEvent.click(screen.getByRole("button", { name: "StartSuspended" }));

      // Wait until suspended audioCtx.resume() has been invoked
      await waitFor(() => expect(audio.handles.length).toBe(1));
      await waitFor(() => expect(audio.handles[0]!.resumeSpy).toHaveBeenCalledTimes(1));

      // Unmount BEFORE resume() resolves
      unmount();
      resolveResume();

      await waitFor(() => expect(audio.handles[0]!.trackStop).toHaveBeenCalled());
      await waitFor(() => expect(audio.handles[0]!.ctxClose).toHaveBeenCalled());
      await waitFor(() => expect(speechMock.cancelSession).toHaveBeenCalledWith("sp-1"));
      expect(applyDraft).not.toHaveBeenCalled();
    } finally {
      audio.restore();
      speechMock.restore();
    }
  });

  it("AUD-15 & AUD-71: active dictation seals via stopSession on unmount with veloom-audio comment, and rich focus defers partial churn", async () => {
    const audio = installFakeAudioEnv();
    const speechMock = createSpeechMock({
      onStop: async () => ({
        ok: true,
        text: "Final sealed text",
        recordedAudioPath: "/tmp/proj/notes/.assets/note_unmount.wav",
      }),
    });

    function RichAndUnmountHarness({ isRich }: { isRich: boolean }) {
      const [draft, setDraft] = useState("# Notes\n");
      const draftRef = useRef(draft);
      draftRef.current = draft;
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const previewRef = useRef<HTMLDivElement | null>(null);
      const bodyHostRef = useRef<HTMLDivElement | null>(null);
      const richRef = useRef(null);
      const audioBarRef = useRef(null);
      const { dictation } = useMarkdownEditorDictation({
        isMarkdown: true,
        managed: false,
        mode: isRich ? "rich" : "edit",
        isRichMode: isRich,
        draft,
        documentFilePath: "/tmp/proj/notes/note.md",
        projectRoot: "/tmp/proj",
        currentDraftRef: draftRef,
        textareaRef,
        previewRef,
        bodyHostRef,
        richRef,
        audioBarRef,
        audioPlayerState: { playing: false, viewMode: "closed", currentTime: 0 },
        setLocalDraft: (next) => {
          draftRef.current = next;
          setDraft(next);
        },
        flashToast: vi.fn(),
      });
      return (
        <div ref={bodyHostRef}>
          <div className="vl-mdx-page">
            <input aria-label="RichFocusInput" />
          </div>
          <button type="button" onClick={() => void dictation.start()}>
            StartRichDoc
          </button>
          <span data-testid="rich-phase">{dictation.phase}</span>
          <pre data-testid="rich-draft">{draft}</pre>
        </div>
      );
    }

    let latestDraft = "# Notes\n";
    function TrackingUnmountHarness() {
      const [draft, setDraft] = useState(latestDraft);
      const draftRef = useRef(draft);
      draftRef.current = draft;
      const d = useDocDictation({
        enabled: true,
        documentFilePath: "/tmp/proj/notes/note.md",
        projectRoot: "/tmp/proj",
        getDraft: () => draftRef.current,
        applyDraftUpdate: (next) => {
          latestDraft = next;
          draftRef.current = next;
          setDraft(next);
        },
        onNotice: vi.fn(),
      });
      return (
        <div>
          <button type="button" onClick={() => void d.start()}>
            StartTrack
          </button>
          <span data-testid="track-phase">{d.phase}</span>
        </div>
      );
    }

    try {
      // 1) AUD-71: focused .vl-mdx-page skips partial draft churn until segment commits
      const richView = render(<RichAndUnmountHarness isRich={true} />);
      fireEvent.click(screen.getByRole("button", { name: "StartRichDoc" }));
      await waitFor(() => expect(screen.getByTestId("rich-phase").textContent).toBe("recording"));
      const richInput = screen.getByLabelText("RichFocusInput");
      richInput.focus();
      expect(document.activeElement).toBe(richInput);

      act(() => {
        speechMock.emit({ type: "partial", sessionId: "sp-1", text: "transient partial" });
      });
      expect(screen.getByTestId("rich-draft").textContent).toBe("# Notes\n");

      act(() => {
        speechMock.emit({ type: "segment", sessionId: "sp-1", text: "committed clause", offsetSec: 4 });
      });
      await waitFor(() => expect(screen.getByTestId("rich-draft").textContent).toContain("committed clause"));
      expect(screen.getByTestId("rich-draft").textContent).toContain("<!-- veloom-audio: .assets/");
      richView.unmount();

      // 2) AUD-15: unmounting active recording calls stopSession (NOT cancelSession) and binds veloom-audio
      speechMock.stopSession.mockClear();
      speechMock.cancelSession.mockClear();
      latestDraft = "# Notes\n";
      const trackView = render(<TrackingUnmountHarness />);
      fireEvent.click(screen.getByRole("button", { name: "StartTrack" }));
      await waitFor(() => expect(screen.getByTestId("track-phase").textContent).toBe("recording"));

      trackView.unmount();
      expect(speechMock.stopSession).toHaveBeenCalledWith("sp-2");
      expect(speechMock.cancelSession).not.toHaveBeenCalled();
      expect(latestDraft).toContain("<!-- veloom-audio: .assets/");
    } finally {
      audio.restore();
      speechMock.restore();
    }
  });
});
