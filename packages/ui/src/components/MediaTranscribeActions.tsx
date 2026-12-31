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

export function useMediaTranscribeRunner({
  projectId,
  projectRoot,
  onCreatedMarkdown,
  onRefreshedFiles,
}: UseMediaTranscribeRunnerOptions): MediaTranscribeRunner {
  const { t } = useT();
  const toast = useFloatingToast();
  const [busyMode, setBusyMode] = useState<"doc" | "ingest" | null>(null);
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [cancelPath, setCancelPath] = useState<string>();
  const activeJobIdRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const projectRootRef = useRef<string | null | undefined>(projectRoot);
  projectRootRef.current = projectRoot;
  const prevRootRef = useRef<string | null | undefined>(projectRoot);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevRootRef.current === projectRoot) return;
    prevRootRef.current = projectRoot;
    activeJobIdRef.current = null;
    busyRef.current = false;
    setBusyMode(null);
    setCancelPath(undefined);
    setProgressPct(null);
  }, [projectRoot]);

  useEffect(() => {
    const sub = tryGetVeloomClient()?.speech?.onFileTranscribeProgress;
    if (!sub) return;
    return sub((evt) => {
      if (!activeJobIdRef.current || evt.jobId !== activeJobIdRef.current) return;
      if (!mountedRef.current) return;
      if (evt.phase !== "transcribing" && evt.phase !== "decoding") setCancelPath(undefined);
      if (evt.phase === "done" || evt.phase === "error" || evt.phase === "cancelled") {
        setProgressPct(null);
      } else {
        setProgressPct(Math.max(0, Math.min(99, Math.round(evt.percent))));
      }
    });
  }, []);

  const run = useCallback(
    async (filePath: string, ingestToLoomi: boolean) => {
      const api = tryGetVeloomClient()?.speech?.transcribeWorkspaceMedia;
      if (!api || !projectRoot || busyRef.current) return;
      const targetRoot = projectRoot;
      const jobId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `asr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      activeJobIdRef.current = jobId;
      busyRef.current = true;
      setBusyMode(ingestToLoomi ? "ingest" : "doc");
      setProgressPct(0);
      setCancelPath(filePath);
      try {
        const res = await api({
          projectRoot: targetRoot,
          filePath,
          projectId: projectId ?? null,
          ingestToLoomi,
          jobId,
        });
        if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
        if (res.cancelled) {
          toast.show(t("sf.catalog.transcribeCancelled"));
          return;
        }
        if (!res.ok || !res.markdownPath) {
          toast.error(t("sf.catalog.transcribeFailed", { message: res.error || t("error.actionFailed") }));
          return;
        }
        const label = res.relativeMarkdownPath || res.markdownPath;
        if (ingestToLoomi && res.ingestedToLoomi) {
          toast.show(t("sf.catalog.transcribedAndIngested", { path: label }), { durationMs: 3600 });
        } else {
          toast.show(t("sf.catalog.transcribedDocCreated", { path: label }), { durationMs: 3200 });
          if (ingestToLoomi && res.error) {
            toast.error(t("mr.dictation.ingestFailed", { message: res.error }));
          }
        }
        await onRefreshedFiles?.();
        if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
        onCreatedMarkdown?.(res.markdownPath);
      } catch (err) {
        if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t("sf.catalog.transcribeFailed", { message }));
      } finally {
        if (activeJobIdRef.current === jobId) {
          activeJobIdRef.current = null;
          busyRef.current = false;
          if (mountedRef.current && projectRootRef.current === targetRoot) {
            setBusyMode(null);
            setCancelPath(undefined);
            setProgressPct(null);
          }
        }
      }
    },
    [onCreatedMarkdown, onRefreshedFiles, projectId, projectRoot, t, toast]
  );

  return {
    available: canTranscribeWorkspaceMedia() && Boolean(projectRoot),
    busyMode,
    progressPct,
    cancelPath,
    cancel: () => {
      const jobId = activeJobIdRef.current;
      if (!jobId || !cancelPath) return;
      void tryGetVeloomClient()
        ?.speech.cancelFileTranscribe(jobId)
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
