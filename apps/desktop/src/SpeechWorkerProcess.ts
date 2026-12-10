/**
 * Isolated Speech Inference Worker (bundled to dist/desktop/speech-worker.cjs).
 * Zero native dependencies bundled: dynamically loads user-downloaded sherpa-onnx-node
 * from <userData>/speech/runtime/node_modules at runtime.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { cleanSenseVoiceTranscript } from "./SpeechManifest.js";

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

interface SherpaModule {
  OfflineRecognizer: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineRecognizer>;
  };
  Vad: new (config: Record<string, unknown>, bufferSizeInSeconds: number) => SherpaVad;
}

type WorkerRequest =
  | {
      type: "init";
      id: number;
      runtimeDir: string;
      modelPath: string;
      tokensPath: string;
      vadModelPath: string;
      language: string;
    }
  | { type: "start_session"; id: number; sessionId: string; language?: string }
  | { type: "audio_chunk"; sessionId: string; pcm16Base64: string }
  | { type: "finish_session"; id: number; sessionId: string }
  | { type: "cancel_session"; id: number; sessionId: string }
  | { type: "shutdown"; id: number };

const SAMPLE_RATE = 16000;
const VAD_WINDOW = 512;
const MAX_PARTIAL_SAMPLES = SAMPLE_RATE * 16;

let recognizer: SherpaOfflineRecognizer | null = null;
let vad: SherpaVad | null = null;
let activeSessionId: string | null = null;
let vadRemainder = new Float32Array(0);
let liveSpeechBuffer: Float32Array[] = [];
let liveSpeechSamples = 0;
let lastPartialDecodeAt = 0;
let decodingPartial = false;
let queue: Promise<void> = Promise.resolve();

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

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    sum += s * s;
  }
  return Math.sqrt(sum / samples.length);
}

async function decodeSamples(samples: Float32Array): Promise<string> {
  if (!recognizer || samples.length < SAMPLE_RATE * 0.12) return "";
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
  const raw = await recognizer.decodeAsync(stream);
  return cleanSenseVoiceTranscript(raw?.text ?? "");
}

async function drainVadSegments(sessionId: string, emit = true): Promise<string[]> {
  if (!vad || !recognizer) return [];
  const texts: string[] = [];
  while (!vad.isEmpty()) {
    const seg = vad.front(false);
    const samples = seg?.samples ? new Float32Array(seg.samples) : new Float32Array(0);
    vad.pop();
    if (samples.length < SAMPLE_RATE * 0.15) continue;
    const text = await decodeSamples(samples);
    if (text) {
      texts.push(text);
      if (emit && activeSessionId === sessionId) {
        send({ type: "segment", sessionId, text });
      }
    }
    // Reset rolling live preview buffer once a full VAD clause commits
    liveSpeechBuffer = [];
    liveSpeechSamples = 0;
  }
  return texts;
}

async function handleInit(req: Extract<WorkerRequest, { type: "init" }>): Promise<void> {
  const localRequire = createRequire(join(req.runtimeDir, "package.json"));
  const sherpa = localRequire(join(req.runtimeDir, "node_modules", "sherpa-onnx-node")) as SherpaModule;
  const lang = req.language === "auto" ? "" : req.language;
  recognizer = await sherpa.OfflineRecognizer.createAsync({
    featConfig: {
      sampleRate: SAMPLE_RATE,
      featureDim: 80,
    },
    modelConfig: {
      senseVoice: {
        model: req.modelPath,
        language: lang,
        useInverseTextNormalization: 1,
      },
      tokens: req.tokensPath,
      numThreads: 2,
      debug: 0,
      provider: "cpu",
    },
  });
  vad = new sherpa.Vad(
    {
      sileroVad: {
        model: req.vadModelPath,
        threshold: 0.48,
        minSilenceDuration: 0.45,
        minSpeechDuration: 0.2,
        maxSpeechDuration: 18,
        windowSize: VAD_WINDOW,
      },
      sampleRate: SAMPLE_RATE,
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    },
    60
  );
  send({ type: "response", id: req.id, ok: true });
}

async function handleAudioChunk(req: Extract<WorkerRequest, { type: "audio_chunk" }>): Promise<void> {
  if (!vad || !recognizer || activeSessionId !== req.sessionId) return;
  const incoming = pcm16BufferToFloat32(Buffer.from(req.pcm16Base64, "base64"));
  if (incoming.length === 0) return;

  // Combine with remainder for exact 512-sample Silero VAD frames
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
    liveSpeechBuffer.push(incoming);
    liveSpeechSamples += incoming.length;
    while (liveSpeechSamples > MAX_PARTIAL_SAMPLES && liveSpeechBuffer.length > 1) {
      const removed = liveSpeechBuffer.shift()!;
      liveSpeechSamples -= removed.length;
    }
  }

  await drainVadSegments(req.sessionId);

  // Speculative live partial preview during continuous speech
  const now = Date.now();
  if (
    activeSessionId === req.sessionId &&
    !decodingPartial &&
    liveSpeechSamples >= SAMPLE_RATE * 0.75 &&
    now - lastPartialDecodeAt >= 1050
  ) {
    decodingPartial = true;
    lastPartialDecodeAt = now;
    try {
      const merged = concatFloat32(liveSpeechBuffer, liveSpeechSamples);
      const partial = await decodeSamples(merged);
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
    send({ type: "response", id: req.id, ok: true, text: "" });
    return;
  }
  if (vadRemainder.length > 0) {
    const padded = new Float32Array(VAD_WINDOW);
    padded.set(vadRemainder, 0);
    vad.acceptWaveform(padded);
    vadRemainder = new Float32Array(0);
  }
  vad.flush();
  const flushedSegments = await drainVadSegments(req.sessionId, false);
  let tailText = "";
  if (flushedSegments.length === 0 && liveSpeechSamples >= SAMPLE_RATE * 0.16) {
    const merged = concatFloat32(liveSpeechBuffer, liveSpeechSamples);
    if (computeRms(merged) > 0.008) {
      tailText = await decodeSamples(merged);
    }
  }
  const finalSegments = [...flushedSegments, ...(tailText ? [tailText] : [])];
  activeSessionId = null;
  liveSpeechBuffer = [];
  liveSpeechSamples = 0;
  vadRemainder = new Float32Array(0);
  vad.reset();
  send({ type: "response", id: req.id, ok: true, segments: finalSegments, text: tailText });
}

async function dispatch(req: WorkerRequest): Promise<void> {
  try {
    if (req.type === "init") {
      await handleInit(req);
    } else if (req.type === "start_session") {
      activeSessionId = req.sessionId;
      vadRemainder = new Float32Array(0);
      liveSpeechBuffer = [];
      liveSpeechSamples = 0;
      lastPartialDecodeAt = 0;
      vad?.reset();
      send({ type: "response", id: req.id, ok: true });
    } else if (req.type === "audio_chunk") {
      await handleAudioChunk(req);
    } else if (req.type === "finish_session") {
      await handleFinish(req);
    } else if (req.type === "cancel_session") {
      if (activeSessionId === req.sessionId) {
        activeSessionId = null;
        vadRemainder = new Float32Array(0);
        liveSpeechBuffer = [];
        liveSpeechSamples = 0;
        vad?.reset();
      }
      send({ type: "response", id: req.id, ok: true });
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
  queue = queue.then(() => dispatch(parsed));
});
rl.on("close", () => {
  process.exit(0);
});
