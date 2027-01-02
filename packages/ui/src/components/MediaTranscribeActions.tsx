import type { I18nKey } from "@veloom/shared/I18n.js";
import { isAudioMediaExt, isVideoMediaExt } from "@veloom/shared/MediaPortals.js";
import { FileText, Loader2, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import type { ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";

export function isTranscribableMediaExt(ext: string): boolean {
  const lower = ext.toLowerCase();
  return isAudioMediaExt(lower) || isVideoMediaExt(lower) || lower === ".caf";
}

export function canTranscribeWorkspaceMedia(): boolean {
  return Boolean(tryGetVeloomClient()?.speech?.transcribeWorkspaceMedia);
}

export function canIngestDocToLoomi(): boolean {
  return Boolean(tryGetVeloomClient()?.speech?.ingestDocToLoomi);
}

export interface UseMediaTranscribeRunnerOptions {
  projectId?: string | null;
  projectRoot?: string | null;
  onCreatedMarkdown?: (markdownPath: string) => void;
  onRefreshedFiles?: () => void | Promise<void>;
}

export interface MediaTranscribeRunner {
  available: boolean;
  busyMode: "doc" | "ingest" | null;
  progressPct: number | null;
  cancelPath?: string;
  cancel?: () => void;
  run: (filePath: string, ingestToLoomi: boolean) => Promise<void>;
}

interface SharedTranscribeJobState {
  jobId: string;
  projectRoot: string;
  filePath: string;
  busyMode: "doc" | "ingest";
  progressPct: number | null;
  cancellable: boolean;
}

interface MountedTranscribeSubscriber {
  projectRoot: string;
  notifyState: () => void;
  onRefreshedFiles?: () => void | Promise<void>;
  onCreatedMarkdown?: (markdownPath: string) => void;
  showSuccess: (
    ingestToLoomi: boolean,
    res: {
      markdownPath: string;
      relativeMarkdownPath?: string;
      ingestedToLoomi?: boolean;
      error?: string;
    }
  ) => void;
  showCancelled: () => void;
  showError: (message?: string) => void;
}

const sharedJobsByRoot = new Map<string, SharedTranscribeJobState>();
const mountedSubscribers = new Set<MountedTranscribeSubscriber>();
let globalProgressUnsub: (() => void) | null = null;
let globalProgressApiRef: unknown = null;

function notifyRootSubscribers(projectRoot: string): void {
  for (const sub of mountedSubscribers) {
    if (sub.projectRoot === projectRoot) sub.notifyState();
  }
}

function ensureGlobalTranscribeProgressSubscription(): void {
  const sub = tryGetVeloomClient()?.speech?.onFileTranscribeProgress;
  if (!sub) return;
  if (globalProgressUnsub && globalProgressApiRef === sub) return;
  globalProgressUnsub?.();
  globalProgressApiRef = sub;
  globalProgressUnsub = sub((evt) => {
    for (const [root, job] of sharedJobsByRoot.entries()) {
      if (job.jobId !== evt.jobId) continue;
      if (evt.phase !== "transcribing" && evt.phase !== "decoding") {
        job.cancellable = false;
      }
      if (evt.phase === "done" || evt.phase === "error" || evt.phase === "cancelled") {
        job.progressPct = null;
      } else {
        job.progressPct = Math.max(0, Math.min(99, Math.round(evt.percent)));
      }
      notifyRootSubscribers(root);
    }
  });
}

export function useMediaTranscribeRunner({
  projectId,
  projectRoot,
  onCreatedMarkdown,
  onRefreshedFiles,
}: UseMediaTranscribeRunnerOptions): MediaTranscribeRunner {
  const { t } = useT();
  const toast = useFloatingToast();
  const [, setVersion] = useState(0);
  const subscriberRef = useRef<MountedTranscribeSubscriber | null>(null);

  const callbacksRef = useRef({ onCreatedMarkdown, onRefreshedFiles, t, toast });
  callbacksRef.current = { onCreatedMarkdown, onRefreshedFiles, t, toast };

  useEffect(() => {
    if (!projectRoot) return;
    ensureGlobalTranscribeProgressSubscription();
    const entry: MountedTranscribeSubscriber = {
      projectRoot,
      notifyState: () => setVersion((v) => v + 1),
      onRefreshedFiles: () => callbacksRef.current.onRefreshedFiles?.(),
      onCreatedMarkdown: (mdPath) => callbacksRef.current.onCreatedMarkdown?.(mdPath),
      showSuccess: (ingestToLoomi, res) => {
        const { t: tr, toast: ts } = callbacksRef.current;
        const label = res.relativeMarkdownPath || res.markdownPath;
        if (ingestToLoomi && res.ingestedToLoomi) {
          ts.show(tr("sf.catalog.transcribedAndIngested", { path: label }), { durationMs: 3600 });
        } else {
          ts.show(tr("sf.catalog.transcribedDocCreated", { path: label }), { durationMs: 3200 });
          if (ingestToLoomi && res.error) {
            ts.error(tr("mr.dictation.ingestFailed", { message: res.error }));
          }
        }
      },
      showCancelled: () => {
        const { t: tr, toast: ts } = callbacksRef.current;
        ts.show(tr("sf.catalog.transcribeCancelled"));
      },
      showError: (message) => {
        const { t: tr, toast: ts } = callbacksRef.current;
        ts.error(tr("sf.catalog.transcribeFailed", { message: message || tr("error.actionFailed") }));
      },
    };
    subscriberRef.current = entry;
    mountedSubscribers.add(entry);
    setVersion((v) => v + 1);
    return () => {
      mountedSubscribers.delete(entry);
      if (subscriberRef.current === entry) subscriberRef.current = null;
      if (mountedSubscribers.size === 0 && sharedJobsByRoot.size === 0 && globalProgressUnsub) {
        globalProgressUnsub();
        globalProgressUnsub = null;
        globalProgressApiRef = null;
      }
    };
  }, [projectRoot]);

  const activeJob = projectRoot ? (sharedJobsByRoot.get(projectRoot) ?? null) : null;

  const run = useCallback(
    async (filePath: string, ingestToLoomi: boolean) => {
      const api = tryGetVeloomClient()?.speech?.transcribeWorkspaceMedia;
      if (!api || !projectRoot || sharedJobsByRoot.has(projectRoot)) return;
      ensureGlobalTranscribeProgressSubscription();
      const targetRoot = projectRoot;
      const initiator = subscriberRef.current;
      const jobId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `asr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const jobState: SharedTranscribeJobState = {
        jobId,
        projectRoot: targetRoot,
        filePath,
        busyMode: ingestToLoomi ? "ingest" : "doc",
        progressPct: 0,
        cancellable: true,
      };
      sharedJobsByRoot.set(targetRoot, jobState);
      notifyRootSubscribers(targetRoot);

      const pickRecipient = (): MountedTranscribeSubscriber | null => {
        if (initiator && mountedSubscribers.has(initiator) && initiator.projectRoot === targetRoot) {
          return initiator;
        }
        for (const sub of mountedSubscribers) {
          if (sub.projectRoot === targetRoot) return sub;
        }
        return null;
      };

      try {
        const res = await api({
          projectRoot: targetRoot,
          filePath,
          projectId: projectId ?? null,
          ingestToLoomi,
          jobId,
        });
        const recipient = pickRecipient();
        if (!recipient) return;
        if (res.cancelled) {
          recipient.showCancelled();
          return;
        }
        if (!res.ok || !res.markdownPath) {
          recipient.showError(res.error);
          return;
        }
        recipient.showSuccess(ingestToLoomi, {
          markdownPath: res.markdownPath,
          relativeMarkdownPath: res.relativeMarkdownPath,
          ingestedToLoomi: res.ingestedToLoomi,
          error: res.error,
        });
        for (const sub of mountedSubscribers) {
          if (sub.projectRoot === targetRoot) {
            await sub.onRefreshedFiles?.();
          }
        }
        const postRefreshRecipient = pickRecipient();
        if (postRefreshRecipient === initiator) {
          postRefreshRecipient?.onCreatedMarkdown?.(res.markdownPath);
        }
      } catch (err) {
        const recipient = pickRecipient();
        if (!recipient) return;
        const message = err instanceof Error ? err.message : String(err);
        recipient.showError(message);
      } finally {
        if (sharedJobsByRoot.get(targetRoot)?.jobId === jobId) {
          sharedJobsByRoot.delete(targetRoot);
          notifyRootSubscribers(targetRoot);
        }
        if (mountedSubscribers.size === 0 && sharedJobsByRoot.size === 0 && globalProgressUnsub) {
          globalProgressUnsub();
          globalProgressUnsub = null;
          globalProgressApiRef = null;
        }
      }
    },
    [projectId, projectRoot]
  );

  return {
    available: canTranscribeWorkspaceMedia() && Boolean(projectRoot),
    busyMode: activeJob?.busyMode ?? null,
    progressPct: activeJob?.progressPct ?? null,
    cancelPath: activeJob?.cancellable ? activeJob.filePath : undefined,
    cancel: () => {
      if (!activeJob?.cancellable) return;
      void tryGetVeloomClient()
        ?.speech.cancelFileTranscribe(activeJob.jobId)
        .catch(() => toast.error(t("error.actionFailed")));
    },
    run,
  };
}

type MediaActionParams = {
  runner: MediaTranscribeRunner;
  filePath: string;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
};

export function mediaTranscribeActions({ runner, filePath, t }: MediaActionParams) {
  if (!runner.available) return [];
  const pctLabel =
    runner.progressPct !== null
      ? t("sf.catalog.transcribingProgress", { percent: runner.progressPct })
      : t("sf.catalog.transcribing");
  return (["doc", "ingest"] as const).map((mode) => {
    const active = runner.busyMode === mode && (!runner.cancelPath || runner.cancelPath === filePath);
    const cancel = active && runner.cancelPath === filePath ? runner.cancel : undefined;
    return {
      label: cancel
        ? t("sf.catalog.transcribeCancel", { progress: pctLabel })
        : active
          ? pctLabel
          : t(mode === "doc" ? "sf.catalog.transcribeToDoc" : "sf.catalog.transcribeAndIngest"),
      icon: cancel ? (
        <X size={14} />
      ) : active ? (
        <Loader2 size={14} className="vl-speech-spin" />
      ) : mode === "doc" ? (
        <FileText size={14} />
      ) : (
        <Sparkles size={14} />
      ),
      disabled: runner.busyMode !== null && !cancel,
      run: cancel ?? (() => void runner.run(filePath, mode === "ingest")),
    };
  });
}

export function buildMediaTranscribeToolbarItems(params: MediaActionParams): ToolbarActionItem[] {
  return mediaTranscribeActions(params).map(({ run, ...item }, index) => ({
    ...item,
    id: index === 0 ? "media-transcribe-doc" : "media-transcribe-loomi",
    display: "pill",
    priority: 12 - index,
    onSelect: run,
  }));
}

export async function runIngestMarkdownToLoomi(params: {
  projectId?: string | null;
  projectRoot: string;
  filePath: string;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  toast: ReturnType<typeof useFloatingToast>;
}): Promise<boolean> {
  const api = tryGetVeloomClient()?.speech?.ingestDocToLoomi;
  if (!api) return false;
  try {
    const res = await api({
      projectRoot: params.projectRoot,
      filePath: params.filePath,
      projectId: params.projectId ?? null,
    });
    if (!res.ok) {
      params.toast.error(
        params.t("mr.dictation.ingestFailed", { message: res.error || params.t("error.actionFailed") })
      );
      return false;
    }
    params.toast.show(
      params.t(
        res.ingestMode === "workspace" ? "mr.dictation.ingestedWorkspace" : "mr.dictation.ingestedCapture"
      ),
      { durationMs: 3200 }
    );
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    params.toast.error(params.t("mr.dictation.ingestFailed", { message }));
    return false;
  }
}
