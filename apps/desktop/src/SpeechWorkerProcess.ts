/**
 * Isolated Speech Inference Worker (bundled to dist/desktop/speech-worker.cjs).
 * Zero native dependencies bundled: dynamically loads user-downloaded sherpa-onnx-node
 * from <userData>/speech/runtime/node_modules at runtime.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { cleanAsrTranscript, normalizePunctuatedTranscript } from "./SpeechManifest.js";

interface SherpaStream {
  acceptWaveform(obj: { samples: Float32Array; sampleRate: number }): void;
}

interface SherpaOfflineRecognizer {
  createStream(): SherpaStream;
  decodeAsync(stream: SherpaStream): Promise<{ text?: string }>;
}

interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  isDetected(): boolean;
  front(enableExternalBuffer?: boolean): { start: number; samples: Float32Array };
  pop(): void;
  flush(): void;
  reset(): void;
}

interface SherpaOfflinePunctuation {
  addPunct(text: string): string;
}

interface SherpaModule {
  OfflineRecognizer: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineRecognizer>;
  };
  Vad: new (config: Record<string, unknown>, bufferSizeInSeconds: number) => SherpaVad;
  OfflinePunctuation?: new (config: Record<string, unknown>) => SherpaOfflinePunctuation;
}

type WorkerModelKind = "paraformer" | "sensevoice";

type WorkerRequest =
  | {
      type: "init";
      id: number;
      runtimeDir: string;
      modelPath: string;
      tokensPath: string;
      vadModelPath: string;
      punctModelPath?: string;
      language: string;
      modelKind?: WorkerModelKind;
    }
  | { type: "start_session"; id: number; sessionId: string; language?: string }
  | { type: "audio_chunk"; sessionId: string; pcm16Base64: string }
  | { type: "finish_session"; id: number; sessionId: string }
  | { type: "cancel_session"; id: number; sessionId: string }
  | { type: "transcribe_pcm"; id: number; pcm16Base64?: string; pcm16FilePath?: string }
  | { type: "shutdown"; id: number };

const SAMPLE_RATE = 16000;
const VAD_WINDOW = 512;
const PRE_ROLL_SAMPLES = 3200; // 200ms pre-roll ring buffer prevents clipping clause start syllables
const POST_ROLL_SAMPLES = 3200; // 200ms silence tail ensures complete word ending decode
const MAX_PARTIAL_SAMPLES = SAMPLE_RATE * 20;

let sherpaMod: SherpaModule | null = null;
let loadedVadModelPath = "";
let recognizer: SherpaOfflineRecognizer | null = null;
let punctuator: SherpaOfflinePunctuation | null = null;
let vad: SherpaVad | null = null;
let activeModelKind: WorkerModelKind = "sensevoice";
let activeSessionId: string | null = null;
let sessionSamplesReceived = 0;
let vadRemainder = new Float32Array(0);
let preRollRing = new Float32Array(0);
let liveSpeechBuffer: Float32Array[] = [];
let liveSpeechSamples = 0;
let lastPartialDecodeAt = 0;
let decodingPartial = false;
let pendingAudioChunks = 0;
let pendingFinishCount = 0;
let queue: Promise<void> = Promise.resolve();

function createSileroVadInstance(): SherpaVad {
  if (!sherpaMod || !loadedVadModelPath) {
    throw new Error("Speech worker VAD not initialized");
  }
  return new sherpaMod.Vad(
    {
      sileroVad: {
        model: loadedVadModelPath,
        threshold: 0.35,
        minSilenceDuration: 0.8,
        minSpeechDuration: 0.25,
        maxSpeechDuration: 24,
        windowSize: VAD_WINDOW,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    },
    90
  );
}

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function pcm16BufferToFloat32(buf: Buffer): Float32Array {
  const count = Math.floor(buf.byteLength / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

function concatFloat32(chunks: readonly Float32Array[], totalLength: number): Float32Array {
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function pushPreRoll(samples: Float32Array): void {
  if (samples.length >= PRE_ROLL_SAMPLES) {
    preRollRing = samples.slice(samples.length - PRE_ROLL_SAMPLES);
    return;
  }
  const nextLen = Math.min(PRE_ROLL_SAMPLES, preRollRing.length + samples.length);
  const keepPrev = nextLen - samples.length;
  const next = new Float32Array(nextLen);
  if (keepPrev > 0) {
    next.set(preRollRing.subarray(preRollRing.length - keepPrev), 0);
  }
  next.set(samples, keepPrev);
  preRollRing = next;
}

function padSpeechSegment(samples: Float32Array, leadPadding?: Float32Array): Float32Array {
  const leadLen = leadPadding?.length ?? 0;
  const padded = new Float32Array(leadLen + samples.length + POST_ROLL_SAMPLES);
  if (leadPadding && leadLen > 0) {
    padded.set(leadPadding, 0);
  }
  padded.set(samples, leadLen);
  return padded;
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    sum += s * s;
  }
  return Math.sqrt(sum / samples.length);
}

async function decodeSamples(samples: Float32Array, options?: { isPartial?: boolean }): Promise<string> {
  if (!recognizer || samples.length < SAMPLE_RATE * 0.12) return "";
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
  const raw = await recognizer.decodeAsync(stream);
  const cleaned = cleanAsrTranscript(raw?.text ?? "", activeModelKind);
  if (!cleaned) return "";
  if (punctuator && !/[，。！？；,.!?]/.test(cleaned)) {
    try {
      const punctuated = punctuator.addPunct(cleaned);
      if (punctuated) {
        return normalizePunctuatedTranscript(punctuated, { stripTrailingPeriod: options?.isPartial });
      }
    } catch {
      // fall back to unpunctuated ASR output
    }
  }
  return cleaned;
}

async function drainVadSegments(
  sessionId: string,
  emit = true
): Promise<Array<{ text: string; offsetSec: number }>> {
  if (!vad || !recognizer) return [];
  const committed: Array<{ text: string; offsetSec: number }> = [];
  while (!vad.isEmpty()) {
    const seg = vad.front(false);
    const rawSamples = seg?.samples ? new Float32Array(seg.samples) : new Float32Array(0);
    const startSamples = typeof seg?.start === "number" && Number.isFinite(seg.start) ? seg.start : 0;
    vad.pop();
    if (rawSamples.length < SAMPLE_RATE * 0.15) continue;
    const padded = padSpeechSegment(rawSamples);
    const text = await decodeSamples(padded);
    if (text) {
      const offsetSec = Math.max(0, Math.round((startSamples / SAMPLE_RATE) * 10) / 10);
      committed.push({ text, offsetSec });
      if (emit && activeSessionId === sessionId) {
        send({ type: "segment", sessionId, text, offsetSec });
      }
    }
    liveSpeechBuffer = [];
    liveSpeechSamples = 0;
  }
  return committed;
}

async function handleInit(req: Extract<WorkerRequest, { type: "init" }>): Promise<void> {
  const localRequire = createRequire(join(req.runtimeDir, "package.json"));
  const sherpa = localRequire(join(req.runtimeDir, "node_modules", "sherpa-onnx-node")) as SherpaModule;
  const kind: WorkerModelKind = req.modelKind === "paraformer" ? "paraformer" : "sensevoice";
  activeModelKind = kind;
  const lang = req.language === "auto" ? "" : req.language;
  const modelConfig: Record<string, unknown> =
    kind === "paraformer"
      ? {
          paraformer: {
            model: req.modelPath,
          },
          tokens: req.tokensPath,
          numThreads: 2,
          debug: 0,
          provider: "cpu",
        }
      : {
          senseVoice: {
            model: req.modelPath,
            language: lang,
            useInverseTextNormalization: 1,
          },
          tokens: req.tokensPath,
          numThreads: 2,
          debug: 0,
          provider: "cpu",
        };

  sherpaMod = sherpa;
  loadedVadModelPath = req.vadModelPath;
  punctuator = null;
  recognizer = await sherpa.OfflineRecognizer.createAsync({
    featConfig: {
      sampleRate: SAMPLE_RATE,
      featureDim: 80,
    },
    modelConfig,
  });
  if (
    req.punctModelPath &&
    existsSync(req.punctModelPath) &&
    typeof sherpa.OfflinePunctuation === "function"
  ) {
    try {
      punctuator = new sherpa.OfflinePunctuation({
        model: {
          ctTransformer: req.punctModelPath,
          numThreads: 1,
          debug: 0,
          provider: "cpu",
        },
      });
    } catch {
      punctuator = null;
    }
  }
  vad = createSileroVadInstance();
  send({ type: "response", id: req.id, ok: true, modelKind: kind, punctuationReady: Boolean(punctuator) });
}

async function handleAudioChunk(req: Extract<WorkerRequest, { type: "audio_chunk" }>): Promise<void> {
  if (!vad || !recognizer || activeSessionId !== req.sessionId) return;
  const incoming = pcm16BufferToFloat32(Buffer.from(req.pcm16Base64, "base64"));
  if (incoming.length === 0) return;
  sessionSamplesReceived += incoming.length;

  const combined = new Float32Array(vadRemainder.length + incoming.length);
  combined.set(vadRemainder, 0);
  combined.set(incoming, vadRemainder.length);

  let offset = 0;
  let detectedAny = false;
  while (offset + VAD_WINDOW <= combined.length) {
    const frame = combined.subarray(offset, offset + VAD_WINDOW);
    vad.acceptWaveform(frame);
    if (vad.isDetected()) detectedAny = true;
    offset += VAD_WINDOW;
  }
  vadRemainder = combined.slice(offset);

  if (detectedAny || liveSpeechSamples > 0) {
    if (liveSpeechSamples === 0 && preRollRing.length > 0) {
      liveSpeechBuffer.push(preRollRing.slice());
      liveSpeechSamples += preRollRing.length;
    }
    liveSpeechBuffer.push(incoming);
    liveSpeechSamples += incoming.length;
    while (liveSpeechSamples > MAX_PARTIAL_SAMPLES && liveSpeechBuffer.length > 1) {
      const removed = liveSpeechBuffer.shift()!;
      liveSpeechSamples -= removed.length;
    }
  } else {
    pushPreRoll(incoming);
  }

  await drainVadSegments(req.sessionId);

  const now = Date.now();
  if (
    activeSessionId === req.sessionId &&
    !decodingPartial &&
    pendingFinishCount === 0 &&
    pendingAudioChunks <= 3 &&
    liveSpeechSamples >= SAMPLE_RATE * 0.75 &&
    now - lastPartialDecodeAt >= 1050
  ) {
    decodingPartial = true;
    lastPartialDecodeAt = now;
    try {
      const merged = concatFloat32(liveSpeechBuffer, liveSpeechSamples);
      const partial = await decodeSamples(padSpeechSegment(merged), { isPartial: true });
      if (partial && activeSessionId === req.sessionId) {
        send({ type: "partial", sessionId: req.sessionId, text: partial });
      }
    } finally {
      decodingPartial = false;
    }
  }
}

async function handleFinish(req: Extract<WorkerRequest, { type: "finish_session" }>): Promise<void> {
  if (!vad || !recognizer || activeSessionId !== req.sessionId) {
    send({ type: "response", id: req.id, ok: true, text: "", emittedSegments: true });
    return;
  }
  if (vadRemainder.length > 0) {
    const padded = new Float32Array(VAD_WINDOW);
    padded.set(vadRemainder, 0);
    vad.acceptWaveform(padded);
    vadRemainder = new Float32Array(0);
  }
  vad.flush();
  const flushedSegments = await drainVadSegments(req.sessionId, true);
  let tailText = "";
  if (flushedSegments.length === 0 && liveSpeechSamples >= SAMPLE_RATE * 0.16) {
    const merged = concatFloat32(liveSpeechBuffer, liveSpeechSamples);
    if (computeRms(merged) > 0.008) {
      tailText = await decodeSamples(padSpeechSegment(merged));
      if (tailText && activeSessionId === req.sessionId) {
        const tailStartSamples = Math.max(0, sessionSamplesReceived - liveSpeechSamples);
        const offsetSec = Math.max(0, Math.round((tailStartSamples / SAMPLE_RATE) * 10) / 10);
        send({ type: "segment", sessionId: req.sessionId, text: tailText, offsetSec });
      }
    }
  }
  const finalSegments = [...flushedSegments.map((s) => s.text), ...(tailText ? [tailText] : [])];
  activeSessionId = null;
  sessionSamplesReceived = 0;
  liveSpeechBuffer = [];
  liveSpeechSamples = 0;
  preRollRing = new Float32Array(0);
  vadRemainder = new Float32Array(0);
  vad.reset();
  send({
    type: "response",
    id: req.id,
    ok: true,
    segments: finalSegments,
    timedSegments: flushedSegments,
    text: tailText,
    emittedSegments: true,
  });
}

async function handleTranscribePcm(req: Extract<WorkerRequest, { type: "transcribe_pcm" }>): Promise<void> {
  if (!sherpaMod || !recognizer) {
    send({ type: "response", id: req.id, ok: false, error: "Speech worker not initialized" });
    return;
  }
  const pcmBuf = req.pcm16FilePath
    ? await readFile(req.pcm16FilePath)
    : Buffer.from(req.pcm16Base64 ?? "", "base64");
  const samples = pcm16BufferToFloat32(pcmBuf);
  if (samples.length < SAMPLE_RATE * 0.12) {
    send({ type: "response", id: req.id, ok: true, text: "", segments: [] });
    return;
  }
  // Use a dedicated isolated VAD instance so file transcription NEVER resets an active live dictation session.
  const fileVad = createSileroVadInstance();
  const segments: Array<{ startSec: number; endSec: number; text: string }> = [];
  const totalFrames = Math.max(1, Math.floor(samples.length / VAD_WINDOW));
  let offset = 0;
  let framesProcessed = 0;
  let lastReportedPct = -1;
  const emitProgress = (forcePct?: number) => {
    const pct =
      forcePct !== undefined ? forcePct : Math.min(99, Math.floor((framesProcessed / totalFrames) * 100));
    if (forcePct === undefined && pct < lastReportedPct + 5) return;
    lastReportedPct = pct;
    send({
      type: "progress",
      reqId: req.id,
      ratio: pct / 100,
      segmentsDone: segments.length,
    });
  };
  emitProgress(0);
  while (offset + VAD_WINDOW <= samples.length) {
    fileVad.acceptWaveform(samples.subarray(offset, offset + VAD_WINDOW));
    offset += VAD_WINDOW;
    framesProcessed += 1;
    if (framesProcessed % 64 === 0) {
      emitProgress();
      await new Promise<void>((r) => setImmediate(r));
    }
    while (!fileVad.isEmpty()) {
      const seg = fileVad.front(false);
      const segSamples = seg?.samples ? new Float32Array(seg.samples) : new Float32Array(0);
      const startSample = typeof seg?.start === "number" ? seg.start : 0;
      fileVad.pop();
      if (segSamples.length < SAMPLE_RATE * 0.15) continue;
      const preStart = Math.max(0, startSample - PRE_ROLL_SAMPLES);
      const preSlice = preStart < startSample ? samples.subarray(preStart, startSample) : undefined;
      const text = await decodeSamples(padSpeechSegment(segSamples, preSlice));
      if (text) {
        const startSec = Math.round((startSample / SAMPLE_RATE) * 10) / 10;
        const endSec = Math.round(((startSample + segSamples.length) / SAMPLE_RATE) * 10) / 10;
        segments.push({ startSec, endSec, text });
      }
      emitProgress();
    }
  }
  if (offset < samples.length) {
    const tail = new Float32Array(VAD_WINDOW);
    tail.set(samples.subarray(offset), 0);
    fileVad.acceptWaveform(tail);
  }
  fileVad.flush();
  while (!fileVad.isEmpty()) {
    const seg = fileVad.front(false);
    const segSamples = seg?.samples ? new Float32Array(seg.samples) : new Float32Array(0);
    const startSample = typeof seg?.start === "number" ? seg.start : 0;
    fileVad.pop();
    if (segSamples.length < SAMPLE_RATE * 0.15) continue;
    const preStart = Math.max(0, startSample - PRE_ROLL_SAMPLES);
    const preSlice = preStart < startSample ? samples.subarray(preStart, startSample) : undefined;
    const text = await decodeSamples(padSpeechSegment(segSamples, preSlice));
    if (text) {
      const startSec = Math.round((startSample / SAMPLE_RATE) * 10) / 10;
      const endSec = Math.round(((startSample + segSamples.length) / SAMPLE_RATE) * 10) / 10;
      segments.push({ startSec, endSec, text });
    }
  }
  if (segments.length === 0 && computeRms(samples) > 0.008) {
    const direct = await decodeSamples(padSpeechSegment(samples));
    if (direct) {
      segments.push({
        startSec: 0,
        endSec: Math.round((samples.length / SAMPLE_RATE) * 10) / 10,
        text: direct,
      });
    }
  }
  fileVad.reset();
  emitProgress(100);
  send({
    type: "response",
    id: req.id,
    ok: true,
    segments,
    text: segments.map((s) => s.text).join(" "),
  });
}

const MAX_PENDING_AUDIO_CHUNKS = 32;
let cancelledEpoch = 0;

async function dispatch(req: WorkerRequest, enqueuedEpoch: number): Promise<void> {
  try {
    if (req.type === "init") {
      await handleInit(req);
    } else if (req.type === "start_session") {
      activeSessionId = req.sessionId;
      sessionSamplesReceived = 0;
      vadRemainder = new Float32Array(0);
      preRollRing = new Float32Array(0);
      liveSpeechBuffer = [];
      liveSpeechSamples = 0;
      lastPartialDecodeAt = 0;
      vad?.reset();
      send({ type: "response", id: req.id, ok: true });
    } else if (req.type === "audio_chunk") {
      if (enqueuedEpoch !== cancelledEpoch || req.sessionId !== activeSessionId) {
        return;
      }
      await handleAudioChunk(req);
    } else if (req.type === "finish_session") {
      await handleFinish(req);
    } else if (req.type === "cancel_session") {
      if (activeSessionId === req.sessionId) {
        activeSessionId = null;
        sessionSamplesReceived = 0;
        vadRemainder = new Float32Array(0);
        preRollRing = new Float32Array(0);
        liveSpeechBuffer = [];
        liveSpeechSamples = 0;
        vad?.reset();
      }
      send({ type: "response", id: req.id, ok: true });
    } else if (req.type === "transcribe_pcm") {
      await handleTranscribePcm(req);
    } else if (req.type === "shutdown") {
      send({ type: "response", id: req.id, ok: true });
      process.exit(0);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if ("id" in req) {
      send({ type: "response", id: req.id, ok: false, error: message });
    } else if ("sessionId" in req) {
      send({ type: "error", sessionId: req.sessionId, error: message });
    }
  } finally {
    if (req.type === "audio_chunk") pendingAudioChunks = Math.max(0, pendingAudioChunks - 1);
    if (req.type === "finish_session") pendingFinishCount = Math.max(0, pendingFinishCount - 1);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: WorkerRequest;
  try {
    parsed = JSON.parse(trimmed) as WorkerRequest;
  } catch {
    return;
  }
  if (parsed.type === "cancel_session") {
    cancelledEpoch += 1;
  } else if (parsed.type === "audio_chunk") {
    if (pendingAudioChunks >= MAX_PENDING_AUDIO_CHUNKS) {
      return;
    }
    pendingAudioChunks += 1;
  } else if (parsed.type === "finish_session") {
    pendingFinishCount += 1;
  }
  const enqueuedEpoch = cancelledEpoch;
  queue = queue.then(() => dispatch(parsed, enqueuedEpoch));
});
rl.on("close", () => {
  process.exit(0);
});
