import type React from "react";

export const SPEECH_WAVE_BAR_COUNT = 15;
export const SPEECH_SILENCE_AUTO_STOP_MS = 5000;
export const SPEECH_SILENCE_RMS_THRESHOLD = 0.015;
export const SPEECH_MIC_FILL_NOISE_FLOOR = 0.01;
export const SPEECH_EVENT_CANCELLED_PREFIX = "__veloom_speech_cancelled__:";
export const SPEECH_TARGET_SAMPLE_RATE = 16000;
export const SPEECH_CHUNK_SAMPLES = 4000; // 250ms @ 16kHz

let activeSpeechRecorder: { token: symbol; onPreempt: () => void } | null = null;

export function claimActiveSpeechRecorder(token: symbol, onPreempt: () => void): void {
  if (activeSpeechRecorder && activeSpeechRecorder.token !== token) {
    const prev = activeSpeechRecorder;
    activeSpeechRecorder = null;
    try {
      prev.onPreempt();
    } catch {
      // ignore
    }
  }
  activeSpeechRecorder = { token, onPreempt };
}

export function releaseActiveSpeechRecorder(token: symbol): void {
  if (activeSpeechRecorder?.token === token) activeSpeechRecorder = null;
}

export function hasBlockingDialogOrOverlay(ownerEl: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const nodes = document.querySelectorAll<HTMLElement>(
    '[aria-modal="true"], [role="alertdialog"], [role="dialog"], .cmdk-backdrop, .cmd-palette-backdrop'
  );
  for (const el of nodes) {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") continue;
    if (ownerEl && el.contains(ownerEl) && el.getAttribute("aria-modal") !== "true") continue;
    return true;
  }
  return false;
}

export function computeSpeechRms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i] ?? 0;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / samples.length);
}

export function computeMicFillRatio(rms: number): number {
  if (!Number.isFinite(rms) || rms <= SPEECH_MIC_FILL_NOISE_FLOOR) return 0;
  const normalized = (rms - SPEECH_MIC_FILL_NOISE_FLOOR) / 0.14;
  return Math.max(0, Math.min(1, normalized ** 0.72));
}

export function shouldAutoStopForSilence(
  lastVoiceActivityAt: number,
  now: number,
  silenceTimeoutMs = SPEECH_SILENCE_AUTO_STOP_MS
): boolean {
  if (silenceTimeoutMs <= 0 || lastVoiceActivityAt <= 0) return false;
  return now - lastVoiceActivityAt >= silenceTimeoutMs;
}

export function downsampleToInt16(input: Float32Array, inputRate: number): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (inputRate === SPEECH_TARGET_SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, input[i]!));
      out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return out;
  }
  const ratio = inputRate / SPEECH_TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const sample = s0 + (s1 - s0) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out;
}

export function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = "";
  const stride = 0x4000;
  for (let i = 0; i < bytes.length; i += stride) {
    const slice = bytes.subarray(i, Math.min(i + stride, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function joinSpeechSegments(parts: readonly string[]): string {
  let out = "";
  for (const raw of parts) {
    const piece = raw.trim();
    if (!piece) continue;
    if (!out) {
      out = piece;
      continue;
    }
    const needsSpace = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(piece);
    out += needsSpace ? ` ${piece}` : piece;
  }
  return out;
}

export function spliceTranscript(
  prefix: string,
  transcript: string,
  suffix: string
): { text: string; caret: number } {
  const clean = transcript.trim();
  if (!clean) {
    return { text: `${prefix}${suffix}`, caret: prefix.length };
  }
  const leftGap = prefix.length > 0 && /[A-Za-z0-9]$/.test(prefix) && /^[A-Za-z0-9]/.test(clean) ? " " : "";
  const rightGap = suffix.length > 0 && /[A-Za-z0-9]$/.test(clean) && /^[A-Za-z0-9]/.test(suffix) ? " " : "";
  const head = `${prefix}${leftGap}${clean}`;
  return { text: `${head}${rightGap}${suffix}`, caret: head.length };
}

export function stopMediaStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

export async function openSpeechMicrophone(deviceId: string | null): Promise<MediaStream> {
  const baseAudio: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    // Disable Chromium aggressive AGC to preserve natural dynamic range & Mandarin tones on near-field mics
    autoGainControl: false,
  };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...baseAudio, deviceId: { ideal: deviceId } },
        video: false,
      });
    } catch {
      // Fallback cleanly to default system microphone
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: baseAudio, video: false });
}

export function connectSpeechAudioGraph(
  audioCtx: AudioContext,
  stream: MediaStream
): { analyser: AnalyserNode; processor: ScriptProcessorNode } {
  const source = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.72;

  const processor = audioCtx.createScriptProcessor(4096, 1, 1);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  source.connect(analyser);
  analyser.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioCtx.destination);
  return { analyser, processor };
}

export function startSpeechWaveformLoop(
  analyser: AnalyserNode,
  analyserRef: React.RefObject<AnalyserNode | null>,
  barRefs: React.MutableRefObject<Array<SVGRectElement | null>>,
  micFillRef: React.MutableRefObject<SVGRectElement | null>,
  rafRef: React.MutableRefObject<number | null>
): void {
  const timeData = new Uint8Array(analyser.fftSize);
  const barCount = SPEECH_WAVE_BAR_COUNT;
  const heights = new Float32Array(barCount).fill(2.6);
  let micFillLevel = 0;
  let tick = 0;

  const frame = () => {
    if (!analyserRef.current) return;
    analyser.getByteTimeDomainData(timeData);
    let sumSq = 0;
    for (let i = 0; i < timeData.length; i += 1) {
      const centered = (timeData[i]! - 128) / 128;
      sumSq += centered * centered;
    }
    const rms = Math.sqrt(sumSq / timeData.length);
    const targetFill = computeMicFillRatio(rms);
    micFillLevel =
      targetFill > micFillLevel
        ? micFillLevel * 0.52 + targetFill * 0.48
        : micFillLevel * 0.8 + targetFill * 0.2;
    const clampedFill = micFillLevel < 0.015 ? 0 : Math.min(1, micFillLevel);
    const micRect = micFillRef.current;
    if (micRect) {
      const fillH = clampedFill * 12;
      micRect.setAttribute("height", fillH.toFixed(2));
      micRect.setAttribute("y", (14.5 - fillH).toFixed(2));
    }

    tick += 0.16;

    for (let i = 0; i < barCount; i += 1) {
      const centerDist = Math.abs(i - (barCount - 1) / 2) / ((barCount - 1) / 2);
      const envelope = 1 - centerDist * 0.58;
      const ripple = 0.52 + 0.48 * Math.sin(tick + i * 0.78);
      const target =
        clampedFill > 0 ? Math.max(3, Math.min(18, 3 + clampedFill * 15.5 * envelope * ripple)) : 2.6;
      heights[i] = heights[i]! * 0.64 + target * 0.36;
      const rect = barRefs.current[i];
      if (rect) {
        const h = heights[i]!;
        rect.setAttribute("height", h.toFixed(1));
        rect.setAttribute("y", ((20 - h) / 2).toFixed(1));
        const ratio = Math.max(0, Math.min(1, (h - 2.6) / 15.4));
        rect.setAttribute("fill-opacity", (0.24 + ratio * 0.68).toFixed(2));
      }
    }
    rafRef.current = window.requestAnimationFrame(frame);
  };
  rafRef.current = window.requestAnimationFrame(frame);
}
