import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentPreviewHeader } from "./DocumentPreviewHeader.js";
import { type MarkdownDocAudioBarHandle, MarkdownDocAudioOverlay } from "./markdown/MarkdownDocAudioBar.js";
import { MarkdownEditorHeader } from "./markdown/MarkdownEditorToolbar.js";
import { MediaPreviewStage } from "./MediaPreviewStage.js";
import { buildMediaTranscribeToolbarItems } from "./MediaTranscribeActions.js";
import { WorkSources } from "./RightAgentWorkEditors.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("VEL-DEEP-03: Media transcript triggers and paused audio citation jump UI", () => {
  it("seekInCardAt opens audio card at requested timestamp WITHOUT auto-playing", () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const barRef = createRef<MarkdownDocAudioBarHandle>();
    const { container } = render(
      <MarkdownDocAudioOverlay
        ref={barRef}
        linkedAudioPaths={["weekly sync.mp4"]}
        documentFilePath="/workspace/meetings/weekly sync.md"
        projectRoot="/workspace"
        isDictating={false}
      />
    );

    const audio = container.querySelector("audio") as HTMLAudioElement | null;
    expect(audio).toBeTruthy();
    Object.defineProperty(audio!, "readyState", { configurable: true, value: 4 });
    Object.defineProperty(audio!, "duration", { configurable: true, value: 300 });

    act(() => {
      barRef.current?.seekInCardAt(125);
    });

    expect(container.querySelector(".vl-doc-audio-card")).toBeTruthy();
    expect(audio!.currentTime).toBe(125);
    expect(pauseSpy).toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();
    expect(screen.getByText("02:05")).toBeTruthy();
  });

  it("MediaPreviewStage seeks audio/video element to seekToSeconds paused without auto-play", () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const { container } = render(
      <MediaPreviewStage
        kind="audio"
        projectRoot="/workspace"
        filePath="/workspace/meetings/standup.m4a"
        fileName="standup.m4a"
        statusLeft="M4A"
        statusRight="Read-only"
        seekToSeconds={95}
        seekSeq={1}
      />
    );

    const audio = container.querySelector("audio") as HTMLAudioElement | null;
    expect(audio).toBeTruthy();
    Object.defineProperty(audio!, "duration", { configurable: true, value: 240 });
    fireEvent.loadedMetadata(audio!);

    expect(audio!.currentTime).toBe(95);
    expect(pauseSpy).toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();
  });

  it("WorkSources renders audio citation jump button for matching project and passes SearchLocation kind=audio", () => {
    const onOpenFile = vi.fn();
    render(
      <WorkSources
        project={{ id: "proj-1", path: "/workspace" }}
        onOpenFile={onOpenFile}
        list={[
          {
            originalId: "orig-1",
            title: "weekly.md",
            locator: "meetings/weekly.md",
            projectId: "proj-1",
            sourceCategory: "workspace",
            audioSeconds: 125,
            quote: "Freeze code on Friday 3pm.",
            text: "- [02:05] Freeze code on Friday 3pm.",
          },
          {
            originalId: "orig-2",
            title: "other.md",
            locator: "other.md",
            projectId: "proj-other",
            sourceCategory: "workspace",
            audioSeconds: 45,
            quote: "Different project citation.",
            text: "- [00:45] Different project citation.",
          },
        ]}
      />
    );

    const audioJumpButtons = screen.getAllByRole("button", { name: /02:05/i });
    expect(audioJumpButtons.length).toBe(1);
    expect(screen.queryByRole("button", { name: /00:45/i })).toBeNull();

    fireEvent.click(audioJumpButtons[0]!);
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith("/workspace/meetings/weekly.md", {
      kind: "audio",
      seconds: 125,
    });
  });

  it("DocumentPreviewHeader and MarkdownEditorHeader expose transcribe and ingest-to-Loomi actions", () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const items = buildMediaTranscribeToolbarItems({
      runner: { available: true, busyMode: null, progressPct: null, run },
      filePath: "/workspace/demo.m4a",
      t: (key) => key,
    });

    render(
      <DocumentPreviewHeader
        entry={{
          name: "demo.m4a",
          path: "/workspace/demo.m4a",
          relativePath: "demo.m4a",
          isDirectory: false,
          size: 2048,
          ext: ".m4a",
        }}
        isSheet={false}
        isVideo={false}
        isAudio
        isImage={false}
        mediaMeta="M4A · 2.0 KB"
        extraToolbarItems={items}
        fileActions={null}
      />
    );

    const transcribeDocBtn = screen.getByRole("button", { name: "sf.catalog.transcribeToDoc" });
    const transcribeIngestBtn = screen.getByRole("button", { name: "sf.catalog.transcribeAndIngest" });
    fireEvent.click(transcribeDocBtn);
    fireEvent.click(transcribeIngestBtn);
    expect(run).toHaveBeenNthCalledWith(1, "/workspace/demo.m4a", false);
    expect(run).toHaveBeenNthCalledWith(2, "/workspace/demo.m4a", true);

    cleanup();
    const onIngest = vi.fn();
    render(
      <MarkdownEditorHeader
        documentTitle="demo.md"
        isMarkdown
        isRichMode={false}
        isSourceEditing={false}
        mode="preview"
        dirty={false}
        saving={false}
        copiedAll={false}
        exporting={false}
        recoveryPending={false}
        showOutline={false}
        showFind={false}
        revisionActive={false}
        canUndo={false}
        canRedo={false}
        backLabel="Back"
        effectiveAiStatus={null}
        browsedAi={false}
        setToolbarHost={vi.fn()}
        onSetMode={vi.fn()}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onApplyWrap={vi.fn()}
        onApplyLinePrefix={vi.fn()}
        onInsertSnippet={vi.fn()}
        onBrowseAiChanges={vi.fn()}
        onToggleOutline={vi.fn()}
        onToggleFind={vi.fn()}
        onToggleRevisionMode={vi.fn()}
        onCopyMarkdown={vi.fn()}
        onExport={vi.fn()}
        onSave={vi.fn()}
        hasLinkedAudio
        onToggleAudioCard={vi.fn()}
        onIngestToLoomi={onIngest}
      />
    );

    const ingestBtn = screen.getByRole("button", { name: /归入 Loomi|Add to Loomi/i });
    fireEvent.click(ingestBtn);
    expect(onIngest).toHaveBeenCalledTimes(1);
  });
});
