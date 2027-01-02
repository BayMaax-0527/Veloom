import type { SpeechSessionEvent } from "@veloom/shared";
import {
  appendDictationSegmentToMarkdown,
  buildDocAudioRelativePath,
  parseLinkedAudioPaths,
  resolveRelativeAudioPath,
  upsertLinkedAudioComment,
} from "@veloom/shared/DocDictationHelpers.js";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../../services/VeloomClient.js";
import {
  claimActiveSpeechRecorder,
  computeMicFillRatio,
  computeSpeechRms,
  releaseActiveSpeechRecorder,
  SPEECH_EVENT_CANCELLED_PREFIX,
  SPEECH_WAVE_BAR_COUNT,
} from "../UseSpeechRecorder.js";

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 4000; // 250ms @ 16kHz

function removeSessionLinkedAudioComment(markdown: string, relAudioPath: string): string {
  const normalized = relAudioPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized) return markdown;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return markdown.replace(new RegExp(`<!--\\s*veloom-audio:\\s*(?:\\./)?${escaped}\\s*-->\\r?\\n?`, "g"), "");
}

function downsampleToInt16(input: Float32Array, inputRate: number): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (inputRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, input[i]!));
      out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return out;
  }
  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const clamped = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out;
}

function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = "";
  const stride = 0x4000;
  for (let i = 0; i < bytes.length; i += stride) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + stride, bytes.length)));
  }
  return btoa(binary);
}

export type DocDictationPhase = "idle" | "starting" | "recording" | "paused" | "finalizing";

export interface UseDocDictationOptions {
  enabled: boolean;
  documentFilePath?: string;
  projectRoot?: string;
  getDraft: () => string;
  applyDraftUpdate: (next: string, source?: "dictation") => void;
  onPartial?: (partial: { text: string; offsetSec: number }) => void;
  onSegment?: (segment: { text: string; offsetSec: number }) => void;
  onPauseOrStop?: () => void;
  onCancel?: () => void;
  onFlushAutoSave?: () => void;
  onNotice: (msg: string) => void;
}

export interface DocDictationController {
  available: boolean;
  phase: DocDictationPhase;
  elapsedSec: number;
  partialText: string;
  activeAudioRelPath: string | null;
  barRefs: React.MutableRefObject<Array<SVGRectElement | null>>;
  micFillRef: React.MutableRefObject<SVGRectElement | null>;
  start: () => Promise<void>;
  togglePause: () => void;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
}

export function useDocDictation({
  enabled,
  documentFilePath,
  projectRoot,
  getDraft,
  applyDraftUpdate,
  onPartial,
  onSegment,
  onPauseOrStop,
  onCancel,
  onFlushAutoSave,
  onNotice,
}: UseDocDictationOptions): DocDictationController {
  const { t } = useT();
  const available =
    enabled &&
    Boolean(documentFilePath && projectRoot) &&
    typeof tryGetVeloomClient()?.speech?.startSession === "function";

  const [phase, setPhase] = useState<DocDictationPhase>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [partialText, setPartialText] = useState("");
  const [activeAudioRelPath, setActiveAudioRelPath] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const startEpochRef = useRef(0);
  const recorderTokenRef = useRef<symbol>(Symbol("doc-dictation"));
  const phaseRef = useRef<DocDictationPhase>("idle");
  const sessionIdRef = useRef<string | null>(null);
  const pendingAudioRelPathRef = useRef<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const timerRef = useRef<number | null>(null);
  const waveRafRef = useRef<number | null>(null);
  const pcmQueueRef = useRef<number[]>([]);
  const activeSecondsRef = useRef(0);
  const clauseStartSecRef = useRef<number | null>(null);
  const segmentCountRef = useRef(0);
  const latestRmsRef = useRef(0);
  const waveHistoryRef = useRef<number[]>(Array.from({ length: SPEECH_WAVE_BAR_COUNT }, () => 0));
  const barRefs = useRef<Array<SVGRectElement | null>>([]);
  const micFillRef = useRef<SVGRectElement | null>(null);

  const getDraftRef = useRef(getDraft);
  getDraftRef.current = getDraft;
  const applyDraftRef = useRef(applyDraftUpdate);
  applyDraftRef.current = applyDraftUpdate;
  const onPartialRef = useRef(onPartial);
  onPartialRef.current = onPartial;
  const onSegmentRef = useRef(onSegment);
  onSegmentRef.current = onSegment;
  const onPauseOrStopRef = useRef(onPauseOrStop);
  onPauseOrStopRef.current = onPauseOrStop;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const onFlushAutoSaveRef = useRef(onFlushAutoSave);
  onFlushAutoSaveRef.current = onFlushAutoSave;
  const preExistingAudioCommentRef = useRef(false);
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const tRef = useRef(t);
  tRef.current = t;

  const setPhaseSafe = useCallback((next: DocDictationPhase) => {
    phaseRef.current = next;
    if (mountedRef.current) setPhase(next);
  }, []);

  const resetWaveVisuals = useCallback(() => {
    latestRmsRef.current = 0;
    waveHistoryRef.current.fill(0);
    for (let i = 0; i < SPEECH_WAVE_BAR_COUNT; i += 1) {
      const rect = barRefs.current[i];
      if (rect) {
        rect.setAttribute("y", "8.7");
        rect.setAttribute("height", "2.6");
        rect.setAttribute("fill-opacity", "0.26");
      }
    }
    if (micFillRef.current) {
      micFillRef.current.setAttribute("y", "14.5");
      micFillRef.current.setAttribute("height", "0");
    }
  }, []);

  const teardownAudio = useCallback(() => {
    if (waveRafRef.current !== null) {
      window.cancelAnimationFrame(waveRafRef.current);
      waveRafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    pcmQueueRef.current = [];
    resetWaveVisuals();
  }, [resetWaveVisuals]);

  const startWaveLoop = useCallback(() => {
    if (waveRafRef.current !== null) return;
    let lastShift = 0;
    const tick = (now: number) => {
      if (phaseRef.current !== "recording" && phaseRef.current !== "paused") {
        waveRafRef.current = null;
        return;
      }
      if (now - lastShift >= 55) {
        lastShift = now;
        const fill = phaseRef.current === "recording" ? computeMicFillRatio(latestRmsRef.current) : 0;
        const hist = waveHistoryRef.current;
        hist.shift();
        hist.push(fill);
        for (let i = 0; i < SPEECH_WAVE_BAR_COUNT; i += 1) {
          const rect = barRefs.current[i];
          if (!rect) continue;
          const level = hist[i] ?? 0;
          const h = 2.6 + level * 14.4;
          const y = 10 - h / 2;
          rect.setAttribute("y", y.toFixed(2));
          rect.setAttribute("height", h.toFixed(2));
          rect.setAttribute("fill-opacity", (0.26 + level * 0.72).toFixed(2));
        }
        if (micFillRef.current) {
          const fillH = fill * 12;
          micFillRef.current.setAttribute("y", (14.5 - fillH).toFixed(2));
          micFillRef.current.setAttribute("height", fillH.toFixed(2));
        }
      }
      waveRafRef.current = window.requestAnimationFrame(tick);
    };
    waveRafRef.current = window.requestAnimationFrame(tick);
  }, []);

  const flushPcm = useCallback((sessionId: string, forceAll = false) => {
    const q = pcmQueueRef.current;
    while (q.length >= CHUNK_SAMPLES || (forceAll && q.length > 0)) {
      const take = forceAll && q.length < CHUNK_SAMPLES ? q.length : CHUNK_SAMPLES;
      const chunk = new Int16Array(q.splice(0, take));
      void getVeloomClient()
        .speech.pushAudioChunk(sessionId, int16ToBase64(chunk))
        .catch(() => {});
    }
  }, []);

  const commitSegment = useCallback((text: string, offsetSec: number) => {
    if (!text.trim()) return;
    clauseStartSecRef.current = null;
    if (onSegmentRef.current) {
      onSegmentRef.current({ text, offsetSec });
    } else {
      const next = appendDictationSegmentToMarkdown(
        getDraftRef.current(),
        text,
        offsetSec,
        tRef.current("mr.dictation.sectionTitle")
      );
      applyDraftRef.current(next, "dictation");
    }
    const pendingRel = pendingAudioRelPathRef.current;
    if (pendingRel) {
      const withAudio = upsertLinkedAudioComment(getDraftRef.current(), pendingRel);
      if (withAudio !== getDraftRef.current()) {
        applyDraftRef.current(withAudio, "dictation");
      }
    }
  }, []);

  const abortActiveLocally = useCallback(
    (cancelBackend: boolean) => {
      startEpochRef.current += 1;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      clauseStartSecRef.current = null;
      pendingAudioRelPathRef.current = null;
      releaseActiveSpeechRecorder(recorderTokenRef.current);
      teardownAudio();
      onPauseOrStopRef.current?.();
      if (mountedRef.current) setPartialText("");
      setPhaseSafe("idle");
      if (cancelBackend && sid) {
        void tryGetVeloomClient()
          ?.speech?.cancelSession(sid)
          .catch(() => {});
      }
    },
    [setPhaseSafe, teardownAudio]
  );

  const sealOrAbortActiveSession = useCallback(() => {
    startEpochRef.current += 1;
    const sid = sessionIdRef.current;
    const pendingRel = pendingAudioRelPathRef.current;
    const activePhase = phaseRef.current;
    sessionIdRef.current = null;
    pendingAudioRelPathRef.current = null;
    clauseStartSecRef.current = null;
    releaseActiveSpeechRecorder(recorderTokenRef.current);
    if (sid && (activePhase === "recording" || activePhase === "paused")) {
      flushPcm(sid, true);
      teardownAudio();
      onPauseOrStopRef.current?.();
      if (pendingRel) {
        const withAudio = upsertLinkedAudioComment(getDraftRef.current(), pendingRel);
        if (withAudio !== getDraftRef.current()) {
          applyDraftRef.current(withAudio, "dictation");
        }
      }
      onFlushAutoSaveRef.current?.();
      if (mountedRef.current) {
        if (pendingRel) setActiveAudioRelPath(pendingRel);
        setPartialText("");
      }
      setPhaseSafe("idle");
      void tryGetVeloomClient()
        ?.speech?.stopSession(sid)
        .catch(() => {});
      return;
    }
    teardownAudio();
    if (mountedRef.current) setPartialText("");
    setPhaseSafe("idle");
    if (sid) {
      void tryGetVeloomClient()
        ?.speech?.cancelSession(sid)
        .catch(() => {});
    }
  }, [flushPcm, setPhaseSafe, teardownAudio]);

  useEffect(() => {
    const onSessionEvent = tryGetVeloomClient()?.speech?.onSessionEvent;
    if (!available || typeof onSessionEvent !== "function") return;
    return onSessionEvent((evt: SpeechSessionEvent) => {
      if (!sessionIdRef.current || evt.sessionId !== sessionIdRef.current) return;
      if (evt.type === "partial") {
        setPartialText(evt.text);
        if (evt.text.trim()) {
          if (clauseStartSecRef.current === null) {
            clauseStartSecRef.current = activeSecondsRef.current;
          }
          onPartialRef.current?.({ text: evt.text, offsetSec: clauseStartSecRef.current });
        }
      } else if (evt.type === "segment" && evt.text.trim()) {
        segmentCountRef.current += 1;
        setPartialText("");
        const offset =
          typeof evt.offsetSec === "number" && Number.isFinite(evt.offsetSec)
            ? evt.offsetSec
            : (clauseStartSecRef.current ?? activeSecondsRef.current);
        commitSegment(evt.text, offset);
      } else if (evt.type === "status" && evt.message.startsWith(SPEECH_EVENT_CANCELLED_PREFIX)) {
        const pendingRel = pendingAudioRelPathRef.current;
        if (
          evt.message.endsWith("preempted") &&
          pendingRel &&
          (segmentCountRef.current > 0 || activeSecondsRef.current > 0)
        ) {
          onPauseOrStopRef.current?.();
          const withAudio = upsertLinkedAudioComment(getDraftRef.current(), pendingRel);
          if (withAudio !== getDraftRef.current()) {
            applyDraftRef.current(withAudio, "dictation");
          }
          onFlushAutoSaveRef.current?.();
        }
        abortActiveLocally(false);
      } else if (evt.type === "error") {
        if (phaseRef.current !== "finalizing") abortActiveLocally(false);
        onNoticeRef.current(evt.error);
      }
    });
  }, [available, abortActiveLocally, commitSegment]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sealOrAbortActiveSession();
    };
  }, [sealOrAbortActiveSession]);

  const start = useCallback(async () => {
    if (!available || !documentFilePath || !projectRoot || phaseRef.current !== "idle") return;
    const epoch = ++startEpochRef.current;
    const isStale = () => !mountedRef.current || startEpochRef.current !== epoch;
    claimActiveSpeechRecorder(recorderTokenRef.current, () => sealOrAbortActiveSession());
    setPhaseSafe("starting");
    setPartialText("");
    clauseStartSecRef.current = null;
    pendingAudioRelPathRef.current = null;

    let startedSessionId: string | null = null;
    let openedStream: MediaStream | null = null;
    let createdAudioCtx: AudioContext | null = null;
    const cleanupDetached = async () => {
      if (openedStream) {
        for (const track of openedStream.getTracks()) {
          try {
            track.stop();
          } catch {
            // ignore
          }
        }
        openedStream = null;
      }
      if (createdAudioCtx) {
        const ctx = createdAudioCtx;
        createdAudioCtx = null;
        await ctx.close().catch(() => {});
      }
      if (startedSessionId) {
        const sid = startedSessionId;
        startedSessionId = null;
        await tryGetVeloomClient()
          ?.speech?.cancelSession(sid)
          .catch(() => {});
      }
    };
    const abortStaleStart = async () => {
      await cleanupDetached();
      releaseActiveSpeechRecorder(recorderTokenRef.current);
      if (mountedRef.current && startEpochRef.current === epoch && phaseRef.current === "starting") {
        setPhaseSafe("idle");
      }
    };

    try {
      const speechApi = getVeloomClient().speech;
      const status = await speechApi.getStatus();
      if (isStale()) return void (await abortStaleStart());
      if (status.preferences.engine === "local_sensevoice" && status.state !== "ready") {
        releaseActiveSpeechRecorder(recorderTokenRef.current);
        setPhaseSafe("idle");
        onNoticeRef.current(tRef.current("mr.dictation.needInstall"));
        return;
      }
      const perm = await speechApi.checkMicPermission(true);
      if (isStale()) return void (await abortStaleStart());
      if (!perm.granted) {
        releaseActiveSpeechRecorder(recorderTokenRef.current);
        setPhaseSafe("idle");
        onNoticeRef.current(tRef.current("cc.speech.noMicPermission"));
        return;
      }
      const requestedRelAudioPath = buildDocAudioRelativePath(documentFilePath);
      const absRecordPath = resolveRelativeAudioPath(documentFilePath, requestedRelAudioPath);
      const res = await speechApi.startSession({
        projectRoot,
        recordAudioPath: absRecordPath,
      });
      if (!res.ok || !res.sessionId) {
        if (isStale()) return void (await abortStaleStart());
        releaseActiveSpeechRecorder(recorderTokenRef.current);
        setPhaseSafe("idle");
        onNoticeRef.current(
          res.needsInstall
            ? tRef.current("mr.dictation.needInstall")
            : res.error || tRef.current("cc.speech.startRecognitionFailed")
        );
        return;
      }
      startedSessionId = res.sessionId;
      if (isStale()) return void (await abortStaleStart());

      const deviceId = status.preferences.inputDeviceId;
      const baseAudio: MediaTrackConstraints = {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      };
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { ...baseAudio, deviceId: { ideal: deviceId } } : baseAudio,
        video: false,
      });
      openedStream = stream;
      if (isStale()) return void (await abortStaleStart());

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new AudioCtx();
      createdAudioCtx = audioCtx;
      if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});
      if (isStale()) return void (await abortStaleStart());

      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);

      const finalRelAudioPath = res.recordedAudioPath
        ? res.recordedAudioPath.replaceAll("\\", "/").endsWith(requestedRelAudioPath)
          ? requestedRelAudioPath
          : `.assets/${res.recordedAudioPath.replaceAll("\\", "/").split("/").pop() ?? requestedRelAudioPath.split("/").pop()}`
        : requestedRelAudioPath;

      sessionIdRef.current = startedSessionId;
      streamRef.current = stream;
      audioCtxRef.current = audioCtx;
      processorRef.current = processor;
      openedStream = null;
      createdAudioCtx = null;
      const sid = startedSessionId;
      startedSessionId = null;
      pcmQueueRef.current = [];
      activeSecondsRef.current = 0;
      segmentCountRef.current = 0;
      preExistingAudioCommentRef.current = parseLinkedAudioPaths(getDraftRef.current()).some(
        (p) => p.replace(/^\.\//, "") === finalRelAudioPath.replace(/^\.\//, "")
      );
      pendingAudioRelPathRef.current = finalRelAudioPath;
      setElapsedSec(0);

      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (phaseRef.current !== "recording" || sessionIdRef.current !== sid) return;
        const input = event.inputBuffer.getChannelData(0);
        latestRmsRef.current = computeSpeechRms(input);
        const pcm16 = downsampleToInt16(input, audioCtx.sampleRate);
        const q = pcmQueueRef.current;
        for (let i = 0; i < pcm16.length; i += 1) q.push(pcm16[i]!);
        if (q.length >= CHUNK_SAMPLES) flushPcm(sid, false);
      };

      setPhaseSafe("recording");
      startWaveLoop();
      timerRef.current = window.setInterval(() => {
        if (phaseRef.current === "recording") {
          activeSecondsRef.current += 1;
          setElapsedSec(activeSecondsRef.current);
        }
      }, 1000);
    } catch (err) {
      const wasStale = isStale();
      await cleanupDetached();
      if (startEpochRef.current === epoch) {
        releaseActiveSpeechRecorder(recorderTokenRef.current);
        teardownAudio();
        sessionIdRef.current = null;
        pendingAudioRelPathRef.current = null;
        setPhaseSafe("idle");
        if (!wasStale && mountedRef.current) {
          onNoticeRef.current(err instanceof Error ? err.message : tRef.current("cc.speech.micOpenFailed"));
        }
      }
    }
  }, [
    available,
    documentFilePath,
    projectRoot,
    flushPcm,
    sealOrAbortActiveSession,
    setPhaseSafe,
    startWaveLoop,
    teardownAudio,
  ]);

  const togglePause = useCallback(() => {
    const sid = sessionIdRef.current;
    if (phaseRef.current === "recording") {
      setPhaseSafe("paused");
      latestRmsRef.current = 0;
      if (sid) {
        flushPcm(sid, true);
        const silence = new Int16Array(Math.round(TARGET_SAMPLE_RATE * 0.9));
        void getVeloomClient()
          .speech.pushAudioChunk(sid, int16ToBase64(silence))
          .catch(() => {});
      }
      if (audioCtxRef.current && audioCtxRef.current.state === "running") {
        void audioCtxRef.current.suspend().catch(() => {});
      }
      onPauseOrStopRef.current?.();
    } else if (phaseRef.current === "paused") {
      pcmQueueRef.current = [];
      if (audioCtxRef.current && audioCtxRef.current.state === "suspended") {
        void audioCtxRef.current.resume().catch(() => {});
      }
      setPhaseSafe("recording");
    }
  }, [flushPcm, setPhaseSafe]);

  const stop = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || (phaseRef.current !== "recording" && phaseRef.current !== "paused")) return;
    const pendingRelPath = pendingAudioRelPathRef.current;
    setPhaseSafe("finalizing");
    flushPcm(sid, true);
    teardownAudio();
    try {
      const res = await getVeloomClient().speech.stopSession(sid);
      if (!mountedRef.current || sessionIdRef.current !== sid) return;
      if (res.text && segmentCountRef.current === 0) {
        commitSegment(res.text, clauseStartSecRef.current ?? 0);
      }
      onPauseOrStopRef.current?.();
      const hasSavedAudio = Boolean(res.recordedAudioPath || (res.ok && pendingRelPath));
      const savedRelPath = hasSavedAudio
        ? res.recordedAudioPath && pendingRelPath
          ? res.recordedAudioPath.replaceAll("\\", "/").endsWith(pendingRelPath)
            ? pendingRelPath
            : `.assets/${res.recordedAudioPath.replaceAll("\\", "/").split("/").pop() ?? pendingRelPath.split("/").pop()}`
          : pendingRelPath
        : null;
      if (savedRelPath) {
        applyDraftRef.current(upsertLinkedAudioComment(getDraftRef.current(), savedRelPath), "dictation");
        setActiveAudioRelPath(savedRelPath);
        onNoticeRef.current(tRef.current("mr.dictation.savedNotice", { path: savedRelPath }));
      } else if (!res.ok && res.error) {
        onNoticeRef.current(res.error);
      }
    } catch (err) {
      if (mountedRef.current && sessionIdRef.current === sid) {
        onNoticeRef.current(err instanceof Error ? err.message : tRef.current("cc.speech.transcribeFailed"));
      }
    } finally {
      if (sessionIdRef.current === sid) {
        sessionIdRef.current = null;
        pendingAudioRelPathRef.current = null;
        clauseStartSecRef.current = null;
        releaseActiveSpeechRecorder(recorderTokenRef.current);
        if (mountedRef.current) setPartialText("");
        setPhaseSafe("idle");
      }
    }
  }, [commitSegment, flushPcm, setPhaseSafe, teardownAudio]);

  const cancel = useCallback(async () => {
    startEpochRef.current += 1;
    const sid = sessionIdRef.current;
    const cancelledRelPath = pendingAudioRelPathRef.current;
    const hadPreExisting = preExistingAudioCommentRef.current;
    sessionIdRef.current = null;
    pendingAudioRelPathRef.current = null;
    clauseStartSecRef.current = null;
    releaseActiveSpeechRecorder(recorderTokenRef.current);
    teardownAudio();
    if (onCancelRef.current) {
      onCancelRef.current();
    } else {
      onPauseOrStopRef.current?.();
    }
    if (cancelledRelPath && !hadPreExisting) {
      const stripped = removeSessionLinkedAudioComment(getDraftRef.current(), cancelledRelPath);
      if (stripped !== getDraftRef.current()) {
        applyDraftRef.current(stripped, "dictation");
      }
    }
    if (mountedRef.current) setPartialText("");
    setPhaseSafe("idle");
    if (sid) {
      await tryGetVeloomClient()
        ?.speech?.cancelSession(sid)
        .catch(() => {});
    }
  }, [setPhaseSafe, teardownAudio]);

  return {
    available,
    phase,
    elapsedSec,
    partialText,
    activeAudioRelPath,
    barRefs,
    micFillRef,
    start,
    togglePause,
    stop,
    cancel,
  };
}
