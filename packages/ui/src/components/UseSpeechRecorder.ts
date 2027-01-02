import type { SpeechInstallProgress, SpeechRuntimeStatus, SpeechSessionEvent } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import {
  claimActiveSpeechRecorder,
  computeMicFillRatio,
  computeSpeechRms,
  connectSpeechAudioGraph,
  downsampleToInt16,
  hasBlockingDialogOrOverlay,
  int16ToBase64,
  joinSpeechSegments,
  openSpeechMicrophone,
  releaseActiveSpeechRecorder,
  SPEECH_CHUNK_SAMPLES,
  SPEECH_EVENT_CANCELLED_PREFIX,
  SPEECH_MIC_FILL_NOISE_FLOOR,
  SPEECH_SILENCE_AUTO_STOP_MS,
  SPEECH_SILENCE_RMS_THRESHOLD,
  SPEECH_WAVE_BAR_COUNT,
  shouldAutoStopForSilence,
  spliceTranscript,
  startSpeechWaveformLoop,
  stopMediaStreamTracks,
} from "./SpeechAudioHelpers.js";

export {
  claimActiveSpeechRecorder,
  computeMicFillRatio,
  computeSpeechRms,
  releaseActiveSpeechRecorder,
  SPEECH_EVENT_CANCELLED_PREFIX,
  SPEECH_MIC_FILL_NOISE_FLOOR,
  SPEECH_SILENCE_AUTO_STOP_MS,
  SPEECH_SILENCE_RMS_THRESHOLD,
  SPEECH_WAVE_BAR_COUNT,
  shouldAutoStopForSilence,
};

export type SpeechRecorderPhase = "idle" | "starting" | "recording" | "finalizing";

interface DraftAnchor {
  ownerScopeKey?: string;
  prefix: string;
  suffix: string;
  lastApplied: string;
  userDetached: boolean;
}

export interface UseSpeechRecorderOptions {
  value: string;
  onChange: (next: string) => void;
  scopeKey?: string;
  projectId?: string | null;
  projectRoot?: string | null;
  privacyProtected?: boolean;
  domain?: "work" | "personal";
  readScopedValue?: (scopeKey: string) => string;
  onChangeScopedValue?: (scopeKey: string, next: string) => void;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  disabled?: boolean;
  active?: boolean;
  onBeforeApplyText?: () => void;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

export interface SpeechRecorderController {
  available: boolean;
  phase: SpeechRecorderPhase;
  active: boolean;
  elapsedSec: number;
  statusMessage: string | null;
  error: string | null;
  status: SpeechRuntimeStatus | null;
  installProgress: SpeechInstallProgress | null;
  needsInstallPrompt: boolean;
  installing: boolean;
  barRefs: React.MutableRefObject<Array<SVGRectElement | null>>;
  micFillRef: React.MutableRefObject<SVGRectElement | null>;
  clearError: () => void;
  dismissInstallPrompt: () => void;
  refreshStatus: () => Promise<SpeechRuntimeStatus | null>;
  toggle: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
}

export function useSpeechRecorder({
  value,
  onChange,
  scopeKey,
  projectId,
  projectRoot,
  privacyProtected,
  domain,
  readScopedValue,
  onChangeScopedValue,
  textareaRef,
  disabled = false,
  active = true,
  onBeforeApplyText,
  onNotice,
  onError,
}: UseSpeechRecorderOptions): SpeechRecorderController {
  const available = typeof tryGetVeloomClient()?.speech?.startSession === "function";

  const [phase, setPhase] = useState<SpeechRecorderPhase>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<SpeechRuntimeStatus | null>(null);
  const [installProgress, setInstallProgress] = useState<SpeechInstallProgress | null>(null);
  const [needsInstallPrompt, setNeedsInstallPrompt] = useState(false);

  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const privacyProtectedRef = useRef(privacyProtected);
  privacyProtectedRef.current = privacyProtected;
  const domainRef = useRef(domain);
  domainRef.current = domain;
  const readScopedRef = useRef(readScopedValue);
  readScopedRef.current = readScopedValue;
  const onChangeScopedRef = useRef(onChangeScopedValue);
  onChangeScopedRef.current = onChangeScopedValue;
  const onBeforeApplyRef = useRef(onBeforeApplyText);
  onBeforeApplyRef.current = onBeforeApplyText;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const phaseRef = useRef<SpeechRecorderPhase>("idle");
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const recorderTokenRef = useRef<symbol>(Symbol("speech-recorder"));
  const startEpochRef = useRef(0);
  const startingScopeKeyRef = useRef<string | undefined>(undefined);
  const sessionIdRef = useRef<string | null>(null);
  const anchorRef = useRef<DraftAnchor | null>(null);
  const segmentsRef = useRef<string[]>([]);
  const partialRef = useRef("");
  const barRefs = useRef<Array<SVGRectElement | null>>(Array(SPEECH_WAVE_BAR_COUNT).fill(null));
  const micFillRef = useRef<SVGRectElement | null>(null);
  const lastVoiceActivityAtRef = useRef<number>(0);
  const stopRef = useRef<() => Promise<void>>(async () => {});

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const pcmQueueRef = useRef<number[]>([]);

  const setPhaseSafe = useCallback((next: SpeechRecorderPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const reportError = useCallback((message: string) => {
    setError(message);
    onErrorRef.current?.(message);
  }, []);

  const refreshStatus = useCallback(async (): Promise<SpeechRuntimeStatus | null> => {
    const speech = tryGetVeloomClient()?.speech;
    if (!available || !speech) return null;
    try {
      const next = await speech.getStatus();
      setStatus(next);
      if (
        next.progress &&
        (next.state === "downloading" || next.state === "extracting" || next.state === "verifying")
      ) {
        setInstallProgress(next.progress);
      } else if (next.state === "ready" || next.state === "not_installed") {
        setInstallProgress(null);
      }
      return next;
    } catch {
      return null;
    }
  }, [available]);

  const flushPcmBuffer = useCallback((sessionId: string, forceAll = false) => {
    const speech = tryGetVeloomClient()?.speech;
    if (!speech) return;
    const queue = pcmQueueRef.current;
    while (queue.length >= SPEECH_CHUNK_SAMPLES || (forceAll && queue.length > 0)) {
      const take = forceAll && queue.length < SPEECH_CHUNK_SAMPLES ? queue.length : SPEECH_CHUNK_SAMPLES;
      const chunk = new Int16Array(queue.splice(0, take));
      const b64 = int16ToBase64(chunk);
      void speech.pushAudioChunk(sessionId, b64).catch(() => {});
    }
  }, []);

  const teardownAudio = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null;
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {
        // ignore
      }
      analyserRef.current = null;
    }
    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      void ctx.close().catch(() => {});
    }
    stopMediaStreamTracks(streamRef.current);
    streamRef.current = null;
    pcmQueueRef.current = [];
  }, []);

  const readAnchorDraft = useCallback((anchor: DraftAnchor): string => {
    if (anchor.ownerScopeKey !== undefined && readScopedRef.current) {
      return readScopedRef.current(anchor.ownerScopeKey);
    }
    return valueRef.current;
  }, []);

  const writeAnchorDraft = useCallback((anchor: DraftAnchor, nextText: string): void => {
    const isCurrentScope = anchor.ownerScopeKey === undefined || anchor.ownerScopeKey === scopeKeyRef.current;
    if (isCurrentScope) {
      onBeforeApplyRef.current?.();
    }
    if (anchor.ownerScopeKey !== undefined && onChangeScopedRef.current) {
      onChangeScopedRef.current(anchor.ownerScopeKey, nextText);
      return;
    }
    onChangeRef.current(nextText);
  }, []);

  const applyTranscript = useCallback(
    (transcript: string, isFinal: boolean) => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const currentOwnerVal = readAnchorDraft(anchor);
      const isCurrentScope =
        anchor.ownerScopeKey === undefined || anchor.ownerScopeKey === scopeKeyRef.current;
      if (!anchor.userDetached && currentOwnerVal !== anchor.lastApplied) {
        anchor.userDetached = true;
      }
      if (anchor.userDetached) {
        if (!isFinal || !transcript.trim()) return;
        const { text, caret } = spliceTranscript(currentOwnerVal, transcript, "");
        writeAnchorDraft(anchor, text);
        if (isCurrentScope) {
          requestAnimationFrame(() => {
            textareaRef?.current?.setSelectionRange(caret, caret);
          });
        }
        return;
      }
      const { text, caret } = spliceTranscript(anchor.prefix, transcript, anchor.suffix);
      if (text === anchor.lastApplied) return;
      anchor.lastApplied = text;
      writeAnchorDraft(anchor, text);
      if (isCurrentScope) {
        requestAnimationFrame(() => {
          const el = textareaRef?.current;
          if (el && document.activeElement === el) {
            el.setSelectionRange(caret, caret);
          }
        });
      }
    },
    [readAnchorDraft, textareaRef, writeAnchorDraft]
  );

  const abortActiveLocally = useCallback(
    (cancelBackend: boolean) => {
      startEpochRef.current += 1;
      startingScopeKeyRef.current = undefined;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      anchorRef.current = null;
      segmentsRef.current = [];
      partialRef.current = "";
      lastVoiceActivityAtRef.current = 0;
      releaseActiveSpeechRecorder(recorderTokenRef.current);
      teardownAudio();
      if (mountedRef.current) {
        setStatusMessage(null);
        setPhaseSafe("idle");
      }
      if (cancelBackend && sid && available) {
        void tryGetVeloomClient()
          ?.speech?.cancelSession(sid)
          .catch(() => {});
      }
    },
    [available, setPhaseSafe, teardownAudio]
  );

  // Subscribe to session recognition events and install progress
  useEffect(() => {
    const speech = tryGetVeloomClient()?.speech;
    if (!available || !speech) return;
    const offEvent = speech.onSessionEvent((evt: SpeechSessionEvent) => {
      if (!sessionIdRef.current || evt.sessionId !== sessionIdRef.current) return;
      if (evt.type === "segment") {
        if (evt.text.trim()) lastVoiceActivityAtRef.current = Date.now();
        segmentsRef.current.push(evt.text);
        partialRef.current = "";
        applyTranscript(joinSpeechSegments(segmentsRef.current), false);
      } else if (evt.type === "partial") {
        if (evt.text.trim()) lastVoiceActivityAtRef.current = Date.now();
        partialRef.current = evt.text;
        applyTranscript(joinSpeechSegments([...segmentsRef.current, evt.text]), false);
      } else if (evt.type === "status") {
        if (evt.message.startsWith(SPEECH_EVENT_CANCELLED_PREFIX)) {
          abortActiveLocally(false);
          return;
        }
        setStatusMessage(evt.message);
      } else if (evt.type === "error") {
        if (phaseRef.current !== "finalizing") abortActiveLocally(false);
        reportError(evt.error);
      }
    });

    const offProgress =
      typeof speech.onInstallProgress === "function"
        ? speech.onInstallProgress((progress: SpeechInstallProgress) => {
            setInstallProgress(progress);
            if (progress.state === "ready") {
              setNeedsInstallPrompt(false);
              void refreshStatus();
            } else if (progress.state === "error" || progress.state === "not_installed") {
              void refreshStatus();
            }
          })
        : undefined;

    return () => {
      offEvent();
      offProgress?.();
    };
  }, [available, abortActiveLocally, applyTranscript, refreshStatus, reportError]);

  // Clean teardown on unmount
  useEffect(() => {
    mountedRef.current = true;
    const token = recorderTokenRef.current;
    return () => {
      mountedRef.current = false;
      startEpochRef.current += 1;
      releaseActiveSpeechRecorder(token);
      teardownAudio();
      const sid = sessionIdRef.current;
      const cancelSession = tryGetVeloomClient()?.speech?.cancelSession;
      if (sid && typeof cancelSession === "function") {
        sessionIdRef.current = null;
        void cancelSession(sid).catch(() => {});
      }
    };
  }, [teardownAudio]);

  const start = useCallback(async () => {
    const speech = tryGetVeloomClient()?.speech;
    if (!available || !speech || disabled || !activeRef.current || phaseRef.current !== "idle") return;
    const lockedScopeKey = scopeKeyRef.current;
    const myEpoch = ++startEpochRef.current;
    startingScopeKeyRef.current = lockedScopeKey;
    const isStale = () =>
      !mountedRef.current ||
      !activeRef.current ||
      startEpochRef.current !== myEpoch ||
      (lockedScopeKey !== undefined && scopeKeyRef.current !== lockedScopeKey);
    claimActiveSpeechRecorder(recorderTokenRef.current, () => abortActiveLocally(true));
    setError(null);
    setStatusMessage(null);
    setPhaseSafe("starting");

    let startedSessionId: string | null = null;
    let openedStream: MediaStream | null = null;
    let createdAudioCtx: AudioContext | null = null;
    const cleanupDetached = async () => {
      stopMediaStreamTracks(openedStream);
      openedStream = null;
      if (createdAudioCtx) {
        const ctx = createdAudioCtx;
        createdAudioCtx = null;
        await ctx.close().catch(() => {});
      }
      if (startedSessionId) {
        const sid = startedSessionId;
        startedSessionId = null;
        await speech.cancelSession(sid).catch(() => {});
      }
    };
    const abortStaleStart = async () => {
      await cleanupDetached();
      releaseActiveSpeechRecorder(recorderTokenRef.current);
      if (mountedRef.current && startEpochRef.current === myEpoch && phaseRef.current === "starting") {
        startingScopeKeyRef.current = undefined;
        setPhaseSafe("idle");
      }
    };

    const failStart = (opts?: { error?: string; installPrompt?: boolean }) => {
      releaseActiveSpeechRecorder(recorderTokenRef.current);
      startingScopeKeyRef.current = undefined;
      if (opts?.installPrompt) setNeedsInstallPrompt(true);
      setPhaseSafe("idle");
      if (opts?.error) reportError(opts.error);
    };

    try {
      const currentStatus = await refreshStatus();
      if (isStale()) return void (await abortStaleStart());
      if (
        currentStatus &&
        currentStatus.preferences.engine === "local_sensevoice" &&
        currentStatus.state !== "ready"
      ) {
        failStart({ installPrompt: true });
        return;
      }
      if (
        currentStatus &&
        currentStatus.preferences.engine === "cloud_api" &&
        currentStatus.cloudProfiles.length === 0
      ) {
        failStart({ error: t("cc.speech.noCloudProfile") });
        return;
      }

      const perm = await speech.checkMicPermission(true);
      if (isStale()) return void (await abortStaleStart());
      if (!perm.granted) {
        failStart({ error: t("cc.speech.noMicPermission") });
        return;
      }

      const res = await speech.startSession({
        ...(projectIdRef.current !== undefined ? { projectId: projectIdRef.current } : {}),
        ...(projectRootRef.current !== undefined ? { projectRoot: projectRootRef.current } : {}),
        ...(privacyProtectedRef.current !== undefined
          ? { privacyProtected: privacyProtectedRef.current }
          : {}),
        ...(domainRef.current !== undefined ? { domain: domainRef.current } : {}),
      });
      if (!res.ok || !res.sessionId) {
        if (isStale()) return void (await abortStaleStart());
        if (res.needsInstall) {
          failStart({ installPrompt: true });
          void refreshStatus();
          return;
        }
        failStart({ error: res.error || t("cc.speech.startRecognitionFailed") });
        return;
      }

      startedSessionId = res.sessionId;
      if (isStale()) return void (await abortStaleStart());
      const sessionId = res.sessionId;
      let stream: MediaStream;
      try {
        stream = await openSpeechMicrophone(currentStatus?.preferences.inputDeviceId ?? null);
      } catch (err) {
        await cleanupDetached();
        if (isStale()) return void (await abortStaleStart());
        const name = err instanceof DOMException ? err.name : "";
        const errMsg =
          name === "NotAllowedError" || name === "PermissionDeniedError"
            ? t("cc.speech.micAccessDenied")
            : name === "NotFoundError"
              ? t("cc.speech.micNotFound")
              : err instanceof Error
                ? err.message
                : t("cc.speech.micOpenFailed");
        failStart({ error: errMsg });
        return;
      }
      openedStream = stream;
      if (isStale()) return void (await abortStaleStart());

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new AudioCtx();
      createdAudioCtx = audioCtx;
      if (audioCtx.state === "suspended") {
        await audioCtx.resume().catch(() => {});
      }
      if (isStale()) return void (await abortStaleStart());

      const { analyser, processor } = connectSpeechAudioGraph(audioCtx, stream);

      streamRef.current = stream;
      audioCtxRef.current = audioCtx;
      analyserRef.current = analyser;
      processorRef.current = processor;
      openedStream = null;
      createdAudioCtx = null;
      startedSessionId = null;
      pcmQueueRef.current = [];
      sessionIdRef.current = sessionId;
      segmentsRef.current = [];
      partialRef.current = "";

      const el = textareaRef?.current;
      const currentVal =
        lockedScopeKey !== undefined && readScopedRef.current
          ? readScopedRef.current(lockedScopeKey)
          : valueRef.current;
      const startPos =
        el && document.activeElement === el ? (el.selectionStart ?? currentVal.length) : currentVal.length;
      const endPos = el && document.activeElement === el ? (el.selectionEnd ?? startPos) : startPos;
      anchorRef.current = {
        ownerScopeKey: lockedScopeKey,
        prefix: currentVal.slice(0, startPos),
        suffix: currentVal.slice(endPos),
        lastApplied: currentVal,
        userDetached: false,
      };

      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (phaseRef.current !== "recording" || sessionIdRef.current !== sessionId) return;
        const input = event.inputBuffer.getChannelData(0);
        if (computeSpeechRms(input) >= SPEECH_SILENCE_RMS_THRESHOLD) {
          lastVoiceActivityAtRef.current = Date.now();
        }
        const pcm16 = downsampleToInt16(input, audioCtx.sampleRate);
        const q = pcmQueueRef.current;
        for (let i = 0; i < pcm16.length; i += 1) {
          q.push(pcm16[i]!);
        }
        if (q.length >= SPEECH_CHUNK_SAMPLES) {
          flushPcmBuffer(sessionId, false);
        }
      };

      startingScopeKeyRef.current = undefined;
      const startedAt = Date.now();
      lastVoiceActivityAtRef.current = startedAt;
      setNeedsInstallPrompt(false);
      setElapsedSec(0);
      setStatusMessage(
        res.engine === "cloud_api" ? t("cc.speech.cloudRecording") : t("cc.speech.localTranscribing")
      );
      setPhaseSafe("recording");
      startSpeechWaveformLoop(analyser, analyserRef, barRefs, micFillRef, rafRef);
      requestAnimationFrame(() => textareaRef?.current?.focus());

      timerRef.current = window.setInterval(() => {
        const now = Date.now();
        setElapsedSec(Math.floor((now - startedAt) / 1000));
        if (
          phaseRef.current === "recording" &&
          sessionIdRef.current === sessionId &&
          shouldAutoStopForSilence(lastVoiceActivityAtRef.current, now)
        ) {
          void stopRef.current();
        }
      }, 200);
    } catch (err) {
      const wasStale = isStale();
      await cleanupDetached();
      if (startEpochRef.current === myEpoch) {
        startingScopeKeyRef.current = undefined;
        releaseActiveSpeechRecorder(recorderTokenRef.current);
        teardownAudio();
        sessionIdRef.current = null;
        if (mountedRef.current) {
          setPhaseSafe("idle");
          if (!wasStale) {
            reportError(err instanceof Error ? err.message : t("cc.speech.startInputFailed"));
          }
        }
      }
    }
  }, [
    abortActiveLocally,
    available,
    disabled,
    flushPcmBuffer,
    refreshStatus,
    reportError,
    setPhaseSafe,
    teardownAudio,
    textareaRef,
  ]);

  const stop = useCallback(async () => {
    const speech = tryGetVeloomClient()?.speech;
    const sessionId = sessionIdRef.current;
    const anchor = anchorRef.current;
    if (!sessionId || !speech || phaseRef.current !== "recording") return;
    lastVoiceActivityAtRef.current = 0;
    setPhaseSafe("finalizing");
    setStatusMessage(t("cc.speech.finalizing"));
    flushPcmBuffer(sessionId, true);
    teardownAudio();

    try {
      const res = await speech.stopSession(sessionId);
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      if (res.text) {
        applyTranscript(res.text, true);
      } else if (!res.ok && res.error) {
        reportError(res.error);
      }
    } catch (err) {
      if (!mountedRef.current || sessionIdRef.current !== sessionId) return;
      reportError(err instanceof Error ? err.message : t("cc.speech.transcribeFailed"));
    } finally {
      if (mountedRef.current && sessionIdRef.current === sessionId) {
        const stillInOwnerScope = !anchor?.ownerScopeKey || anchor.ownerScopeKey === scopeKeyRef.current;
        sessionIdRef.current = null;
        anchorRef.current = null;
        segmentsRef.current = [];
        partialRef.current = "";
        releaseActiveSpeechRecorder(recorderTokenRef.current);
        setStatusMessage(null);
        setPhaseSafe("idle");
        if (stillInOwnerScope && activeRef.current) {
          requestAnimationFrame(() => textareaRef?.current?.focus());
        }
      }
    }
  }, [applyTranscript, flushPcmBuffer, reportError, setPhaseSafe, teardownAudio, textareaRef]);

  stopRef.current = stop;

  const cancel = useCallback(async () => {
    startEpochRef.current += 1;
    startingScopeKeyRef.current = undefined;
    const sessionId = sessionIdRef.current;
    const anchor = anchorRef.current;
    lastVoiceActivityAtRef.current = 0;
    sessionIdRef.current = null;
    anchorRef.current = null;
    segmentsRef.current = [];
    partialRef.current = "";
    releaseActiveSpeechRecorder(recorderTokenRef.current);
    teardownAudio();
    setStatusMessage(null);
    setPhaseSafe("idle");

    if (anchor && !anchor.userDetached) {
      const currentOwnerVal = readAnchorDraft(anchor);
      if (currentOwnerVal === anchor.lastApplied) {
        const restored = `${anchor.prefix}${anchor.suffix}`;
        if (restored !== currentOwnerVal) {
          writeAnchorDraft(anchor, restored);
        }
      }
    }
    if (sessionId && available) {
      await tryGetVeloomClient()
        ?.speech?.cancelSession(sessionId)
        .catch(() => {});
    }
    if (activeRef.current && (!anchor?.ownerScopeKey || anchor.ownerScopeKey === scopeKeyRef.current)) {
      requestAnimationFrame(() => textareaRef?.current?.focus());
    }
  }, [available, readAnchorDraft, setPhaseSafe, teardownAudio, textareaRef, writeAnchorDraft]);

  // Finalize or abort startup immediately if the user switches sessions/projects mid-recording or mid-start
  useEffect(() => {
    if (
      phaseRef.current === "starting" &&
      startingScopeKeyRef.current !== undefined &&
      scopeKey !== undefined &&
      scopeKey !== startingScopeKeyRef.current
    ) {
      startEpochRef.current += 1;
      startingScopeKeyRef.current = undefined;
      releaseActiveSpeechRecorder(recorderTokenRef.current);
      setStatusMessage(null);
      setPhaseSafe("idle");
      return;
    }
    const anchor = anchorRef.current;
    if (
      phaseRef.current === "recording" &&
      anchor?.ownerScopeKey !== undefined &&
      scopeKey !== undefined &&
      scopeKey !== anchor.ownerScopeKey
    ) {
      onNoticeRef.current?.(t("cc.speech.switchedDraftNotice"));
      void stopRef.current();
    }
  }, [scopeKey, setPhaseSafe]);

  // Stop or cancel immediately when the host tab/panel becomes inactive (keep-alive tabs or collapsed pane)
  useEffect(() => {
    if (active) return;
    if (phaseRef.current === "starting") {
      void cancel();
    } else if (phaseRef.current === "recording") {
      void stopRef.current();
    }
  }, [active, cancel]);

  // Allow Esc to cancel active recording reliably even if focus moved off the textarea
  useLayoutEffect(() => {
    if (phase !== "recording") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.key !== "Escape" || e.defaultPrevented || !activeRef.current) return;
      if (hasBlockingDialogOrOverlay(textareaRef?.current ?? null)) return;
      e.preventDefault();
      void cancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [phase, cancel, textareaRef]);

  const toggle = useCallback(async () => {
    if (phaseRef.current === "recording") {
      await stop();
    } else if (phaseRef.current === "idle") {
      await start();
    }
  }, [start, stop]);

  const installing =
    installProgress?.state === "downloading" ||
    installProgress?.state === "extracting" ||
    installProgress?.state === "verifying";

  return {
    available,
    phase,
    active: phase !== "idle",
    elapsedSec,
    statusMessage,
    error,
    status,
    installProgress,
    needsInstallPrompt,
    installing,
    barRefs,
    micFillRef,
    clearError: () => setError(null),
    dismissInstallPrompt: () => setNeedsInstallPrompt(false),
    refreshStatus,
    toggle,
    start,
    stop,
    cancel,
  };
}
