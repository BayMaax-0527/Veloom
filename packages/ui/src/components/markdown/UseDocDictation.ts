import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  appendDictationSegmentToMarkdown,
  buildDocAudioRelativePath,
  resolveRelativeAudioPath,
  upsertLinkedAudioComment,
} from "../../../../shared/src/DocDictationHelpers.js";
import type { SpeechSessionEvent } from "../../../../shared/src/Types.js";
import { useT } from "../../app/UseLocale.js";
import { computeMicFillRatio, computeSpeechRms, SPEECH_WAVE_BAR_COUNT } from "../UseSpeechRecorder.js";

const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 4000; // 250ms @ 16kHz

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
  onNotice,
}: UseDocDictationOptions): DocDictationController {
  const { t } = useT();
  const available =
    enabled &&
    Boolean(documentFilePath && projectRoot) &&
    typeof window !== "undefined" &&
    typeof window.veloom?.speech?.startSession === "function";

  const [phase, setPhase] = useState<DocDictationPhase>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [partialText, setPartialText] = useState("");
  const [activeAudioRelPath, setActiveAudioRelPath] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const startEpochRef = useRef(0);
  const phaseRef = useRef<DocDictationPhase>("idle");
  const sessionIdRef = useRef<string | null>(null);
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
      void window.veloom.speech.pushAudioChunk(sessionId, int16ToBase64(chunk)).catch(() => {});
    }
  }, []);

  const commitSegment = useCallback((text: string, offsetSec: number) => {
    if (!text.trim()) return;
    clauseStartSecRef.current = null;
    if (onSegmentRef.current) {
      onSegmentRef.current({ text, offsetSec });
      return;
    }
    const next = appendDictationSegmentToMarkdown(
      getDraftRef.current(),
      text,
      offsetSec,
      tRef.current("mr.dictation.sectionTitle")
    );
    applyDraftRef.current(next, "dictation");
  }, []);

  useEffect(() => {
    if (!available || typeof window.veloom?.speech?.onSessionEvent !== "function") return;
    return window.veloom.speech.onSessionEvent((evt: SpeechSessionEvent) => {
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
      } else if (evt.type === "error") {
        onNoticeRef.current(evt.error);
      }
    });
  }, [available, commitSegment]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startEpochRef.current += 1;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      teardownAudio();
      if (sid) {
        void window.veloom?.speech?.cancelSession(sid).catch(() => {});
      }
    };
  }, [teardownAudio]);

  const start = useCallback(async () => {
    if (!available || !documentFilePath || !projectRoot || phaseRef.current !== "idle") return;
    const epoch = ++startEpochRef.current;
    setPhaseSafe("starting");
    setPartialText("");
    clauseStartSecRef.current = null;
    let startedSessionId: string | null = null;
    try {
      const status = await window.veloom.speech.getStatus();
      if (!mountedRef.current || startEpochRef.current !== epoch) return;
      if (status.preferences.engine === "local_sensevoice" && status.state !== "ready") {
        setPhaseSafe("idle");
        onNoticeRef.current(tRef.current("mr.dictation.needInstall"));
        return;
      }
      const perm = await window.veloom.speech.checkMicPermission(true);
      if (!mountedRef.current || startEpochRef.current !== epoch) return;
      if (!perm.granted) {
        setPhaseSafe("idle");
        onNoticeRef.current(tRef.current("cc.speech.noMicPermission"));
        return;
      }
      const requestedRelAudioPath = buildDocAudioRelativePath(documentFilePath);
      const absRecordPath = resolveRelativeAudioPath(documentFilePath, requestedRelAudioPath);
      const res = await window.veloom.speech.startSession({
        projectRoot,
        recordAudioPath: absRecordPath,
      });
      if (!res.ok || !res.sessionId) {
        setPhaseSafe("idle");
        onNoticeRef.current(
          res.needsInstall
            ? tRef.current("mr.dictation.needInstall")
            : res.error || tRef.current("cc.speech.startRecognitionFailed")
        );
        return;
      }
      startedSessionId = res.sessionId;
      if (!mountedRef.current || startEpochRef.current !== epoch) {
        void window.veloom.speech.cancelSession(startedSessionId).catch(() => {});
        return;
      }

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
      if (!mountedRef.current || startEpochRef.current !== epoch) {
        for (const track of stream.getTracks()) track.stop();
        void window.veloom.speech.cancelSession(startedSessionId).catch(() => {});
        return;
      }

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new AudioCtx();
      if (audioCtx.state === "suspended") await audioCtx.resume().catch(() => {});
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
      pcmQueueRef.current = [];
      activeSecondsRef.current = 0;
      segmentCountRef.current = 0;
      setElapsedSec(0);
      setActiveAudioRelPath(finalRelAudioPath);

      applyDraftRef.current(upsertLinkedAudioComment(getDraftRef.current(), finalRelAudioPath), "dictation");

      const sid = startedSessionId;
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
      teardownAudio();
      if (startedSessionId) {
        void window.veloom?.speech?.cancelSession(startedSessionId).catch(() => {});
      }
      sessionIdRef.current = null;
      setPhaseSafe("idle");
      onNoticeRef.current(err instanceof Error ? err.message : tRef.current("cc.speech.micOpenFailed"));
    }
  }, [available, documentFilePath, projectRoot, flushPcm, setPhaseSafe, startWaveLoop, teardownAudio]);

  const togglePause = useCallback(() => {
    const sid = sessionIdRef.current;
    if (phaseRef.current === "recording") {
      setPhaseSafe("paused");
      latestRmsRef.current = 0;
      if (sid) {
        flushPcm(sid, true);
        const silence = new Int16Array(Math.round(TARGET_SAMPLE_RATE * 0.9));
        void window.veloom.speech.pushAudioChunk(sid, int16ToBase64(silence)).catch(() => {});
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
    setPhaseSafe("finalizing");
    flushPcm(sid, true);
    teardownAudio();
    try {
      const res = await window.veloom.speech.stopSession(sid);
      if (res.text && segmentCountRef.current === 0) {
        commitSegment(res.text, clauseStartSecRef.current ?? 0);
      }
      onPauseOrStopRef.current?.();
      if (activeAudioRelPath) {
        onNoticeRef.current(tRef.current("mr.dictation.savedNotice", { path: activeAudioRelPath }));
      }
    } finally {
      sessionIdRef.current = null;
      clauseStartSecRef.current = null;
      if (mountedRef.current) setPartialText("");
      setPhaseSafe("idle");
    }
  }, [activeAudioRelPath, commitSegment, flushPcm, setPhaseSafe, teardownAudio]);

  const cancel = useCallback(async () => {
    startEpochRef.current += 1;
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    clauseStartSecRef.current = null;
    teardownAudio();
    if (sid) {
      await window.veloom?.speech?.cancelSession(sid).catch(() => {});
    }
    onPauseOrStopRef.current?.();
    if (mountedRef.current) setPartialText("");
    setPhaseSafe("idle");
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
