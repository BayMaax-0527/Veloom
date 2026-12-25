import { useCallback, useEffect, useRef, useState } from "react";
import {
  appendDictationSegmentToMarkdown,
  buildDocAudioRelativePath,
  resolveRelativeAudioPath,
  upsertLinkedAudioComment,
} from "../../../../shared/src/DocDictationHelpers.js";
import type { SpeechSessionEvent } from "../../../../shared/src/Types.js";
import { useT } from "../../app/UseLocale.js";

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
  applyDraftUpdate: (next: string) => void;
  onNotice: (msg: string) => void;
}

export interface DocDictationController {
  available: boolean;
  phase: DocDictationPhase;
  elapsedSec: number;
  partialText: string;
  activeAudioRelPath: string | null;
  start: () => Promise<void>;
  togglePause: () => void;
  stop: () => Promise<void>;
}

export function useDocDictation({
  enabled,
  documentFilePath,
  projectRoot,
  getDraft,
  applyDraftUpdate,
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

  const phaseRef = useRef<DocDictationPhase>("idle");
  const sessionIdRef = useRef<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const timerRef = useRef<number | null>(null);
  const pcmQueueRef = useRef<number[]>([]);
  const activeSecondsRef = useRef(0);
  const segmentCountRef = useRef(0);

  const getDraftRef = useRef(getDraft);
  getDraftRef.current = getDraft;
  const applyDraftRef = useRef(applyDraftUpdate);
  applyDraftRef.current = applyDraftUpdate;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const tRef = useRef(t);
  tRef.current = t;

  const setPhaseSafe = useCallback((next: DocDictationPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const teardownAudio = useCallback(() => {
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
  }, []);

  const flushPcm = useCallback((sessionId: string, forceAll = false) => {
    const q = pcmQueueRef.current;
    while (q.length >= CHUNK_SAMPLES || (forceAll && q.length > 0)) {
      const take = forceAll && q.length < CHUNK_SAMPLES ? q.length : CHUNK_SAMPLES;
      const chunk = new Int16Array(q.splice(0, take));
      void window.veloom.speech.pushAudioChunk(sessionId, int16ToBase64(chunk)).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!available || typeof window.veloom?.speech?.onSessionEvent !== "function") return;
    return window.veloom.speech.onSessionEvent((evt: SpeechSessionEvent) => {
      if (!sessionIdRef.current || evt.sessionId !== sessionIdRef.current) return;
      if (evt.type === "partial") {
        setPartialText(evt.text);
      } else if (evt.type === "segment" && evt.text.trim()) {
        segmentCountRef.current += 1;
        setPartialText("");
        const offset =
          typeof evt.offsetSec === "number" && Number.isFinite(evt.offsetSec)
            ? evt.offsetSec
            : activeSecondsRef.current;
        const next = appendDictationSegmentToMarkdown(
          getDraftRef.current(),
          evt.text,
          offset,
          tRef.current("mr.dictation.sectionTitle")
        );
        applyDraftRef.current(next);
      } else if (evt.type === "error") {
        onNoticeRef.current(evt.error);
      }
    });
  }, [available]);

  useEffect(() => {
    return () => {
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
    setPhaseSafe("starting");
    setPartialText("");
    try {
      const status = await window.veloom.speech.getStatus();
      if (status.preferences.engine === "local_sensevoice" && status.state !== "ready") {
        setPhaseSafe("idle");
        onNoticeRef.current(tRef.current("mr.dictation.needInstall"));
        return;
      }
      const perm = await window.veloom.speech.checkMicPermission(true);
      if (!perm.granted) {
        setPhaseSafe("idle");
        onNoticeRef.current(tRef.current("cc.speech.noMicPermission"));
        return;
      }
      const relAudioPath = buildDocAudioRelativePath(documentFilePath);
      const absRecordPath = resolveRelativeAudioPath(documentFilePath, relAudioPath);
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

      sessionIdRef.current = res.sessionId;
      streamRef.current = stream;
      audioCtxRef.current = audioCtx;
      processorRef.current = processor;
      pcmQueueRef.current = [];
      activeSecondsRef.current = 0;
      segmentCountRef.current = 0;
      setElapsedSec(0);
      setActiveAudioRelPath(relAudioPath);

      // Link the sibling .assets WAV immediately so notes & audio stay paired even on unexpected reload
      applyDraftRef.current(upsertLinkedAudioComment(getDraftRef.current(), relAudioPath));

      const sid = res.sessionId;
      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (phaseRef.current !== "recording" || sessionIdRef.current !== sid) return;
        const input = event.inputBuffer.getChannelData(0);
        const pcm16 = downsampleToInt16(input, audioCtx.sampleRate);
        const q = pcmQueueRef.current;
        for (let i = 0; i < pcm16.length; i += 1) q.push(pcm16[i]!);
        if (q.length >= CHUNK_SAMPLES) flushPcm(sid, false);
      };

      setPhaseSafe("recording");
      timerRef.current = window.setInterval(() => {
        if (phaseRef.current === "recording") {
          activeSecondsRef.current += 1;
          setElapsedSec(activeSecondsRef.current);
        }
      }, 1000);
    } catch (err) {
      teardownAudio();
      sessionIdRef.current = null;
      setPhaseSafe("idle");
      onNoticeRef.current(err instanceof Error ? err.message : tRef.current("cc.speech.micOpenFailed"));
    }
  }, [available, documentFilePath, projectRoot, flushPcm, setPhaseSafe, teardownAudio]);

  const togglePause = useCallback(() => {
    if (phaseRef.current === "recording") {
      setPhaseSafe("paused");
    } else if (phaseRef.current === "paused") {
      setPhaseSafe("recording");
    }
  }, [setPhaseSafe]);

  const stop = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || (phaseRef.current !== "recording" && phaseRef.current !== "paused")) return;
    setPhaseSafe("finalizing");
    flushPcm(sid, true);
    teardownAudio();
    try {
      const res = await window.veloom.speech.stopSession(sid);
      if (res.text && segmentCountRef.current === 0) {
        const next = appendDictationSegmentToMarkdown(
          getDraftRef.current(),
          res.text,
          0,
          tRef.current("mr.dictation.sectionTitle")
        );
        applyDraftRef.current(next);
      }
      if (activeAudioRelPath) {
        onNoticeRef.current(tRef.current("mr.dictation.savedNotice", { path: activeAudioRelPath }));
      }
    } finally {
      sessionIdRef.current = null;
      setPartialText("");
      setPhaseSafe("idle");
    }
  }, [activeAudioRelPath, flushPcm, setPhaseSafe, teardownAudio]);

  return {
    available,
    phase,
    elapsedSec,
    partialText,
    activeAudioRelPath,
    start,
    togglePause,
    stop,
  };
}
