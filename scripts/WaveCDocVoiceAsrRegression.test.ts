import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AUDIO_TRANSCRIBE_TOOL_NAME,
  executeAudioTranscribeTool,
} from "../apps/desktop/src/AudioTranscribeTool.js";
import { IncrementalWavRecorder, loadAudioFileAsPcm16Mono16k } from "../apps/desktop/src/SpeechAudioFile.js";
import {
  cleanAsrTranscript,
  decodeWavToPcm16Mono16k,
  encodePcm16Wav,
  getSpeechModelFiles,
  PARAFORMER_MODEL_ID,
  PARAFORMER_SPEECH_MODEL_FILES,
  resolveSpeechModelTier,
} from "../apps/desktop/src/SpeechManifest.js";
import {
  appendDictationSegmentToMarkdown,
  buildDocAudioRelativePath,
  formatDocTimestamp,
  parseLinkedAudioPaths,
  parseTimestampToSeconds,
  resolveRelativeAudioPath,
  upsertLinkedAudioComment,
} from "../packages/shared/src/DocDictationHelpers.js";
import { DEFAULT_APP_PREFERENCES, sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";

test("Wave C: Paraformer manifest SHA-256 digests, model tier preference, and ASR text cleanup", () => {
  assert.equal(PARAFORMER_MODEL_ID, "sherpa-onnx-paraformer-zh-2024-03-09");
  assert.equal(PARAFORMER_SPEECH_MODEL_FILES.length, 3);
  for (const spec of PARAFORMER_SPEECH_MODEL_FILES) {
    assert.match(spec.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(getSpeechModelFiles("paraformer_zh_en").length, 3);
  assert.equal(getSpeechModelFiles("sensevoice_small").length, 3);
  assert.equal(resolveSpeechModelTier(undefined), "paraformer_zh_en");
  assert.equal(resolveSpeechModelTier({ modelTier: "sensevoice_small" }), "sensevoice_small");

  const sanitized = sanitizePreferences({
    speech: { ...DEFAULT_APP_PREFERENCES.speech!, modelTier: "paraformer_zh_en" },
  });
  assert.equal(sanitized.speech?.modelTier, "paraformer_zh_en");

  // Paraformer CJK inter-character spaces collapse while English word spaces stay intact
  assert.equal(
    cleanAsrTranscript("今 天 下 午 同步 Veloom 的 API design 进度", "paraformer"),
    "今天下午同步 Veloom 的 API design 进度"
  );
  assert.equal(cleanAsrTranscript("<|zh|><|NEUTRAL|>测试 一下", "sensevoice"), "测试 一下");
});

test("Wave C: DocDictationHelpers link .assets audio, append timestamps without disturbing upper notes, and parse seek times", () => {
  const fixedDate = new Date(2026, 11, 25, 10, 15, 30);
  const rel = buildDocAudioRelativePath("/workspace/notes/Weekly Sync.md", fixedDate);
  assert.equal(rel, ".assets/Weekly_Sync_20261225_101530.wav");
  assert.equal(
    resolveRelativeAudioPath("/workspace/notes/Weekly Sync.md", rel),
    "/workspace/notes/.assets/Weekly_Sync_20261225_101530.wav"
  );

  const initial = "---\ntitle: Standup\n---\n# 手记要点\n- 第一条结论\n";
  const linked = upsertLinkedAudioComment(initial, rel);
  assert.ok(linked.includes(`<!-- veloom-audio: ${rel} -->`));
  assert.deepEqual(parseLinkedAudioPaths(linked), [rel]);
  // Idempotent on second call
  assert.equal(upsertLinkedAudioComment(linked, rel), linked);

  const afterSeg1 = appendDictationSegmentToMarkdown(linked, "大家上午好，先看 Q4 进展。", 12);
  const afterSeg2 = appendDictationSegmentToMarkdown(afterSeg1, "接口预计周五冻结。", 135);
  assert.ok(afterSeg2.startsWith("---\ntitle: Standup\n---"));
  assert.ok(afterSeg2.includes("# 手记要点\n- 第一条结论"));
  assert.ok(
    afterSeg2.includes("## 实时转写\n\n- [00:12] 大家上午好，先看 Q4 进展。\n- [02:15] 接口预计周五冻结。\n")
  );

  assert.equal(formatDocTimestamp(0), "00:00");
  assert.equal(formatDocTimestamp(135), "02:15");
  assert.equal(formatDocTimestamp(3735), "01:02:15");
  assert.equal(parseTimestampToSeconds("[02:15]"), 135);
  assert.equal(parseTimestampToSeconds("01:02:15"), 3735);
  assert.equal(parseTimestampToSeconds("bad"), null);
});

test("Wave C: IncrementalWavRecorder writes valid RIFF WAV and decodes/resamples 48kHz stereo cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-wavec-wav-"));
  try {
    const outPath = join(dir, ".assets", "meeting.wav");
    const rec = await IncrementalWavRecorder.create(outPath);
    const tone = new Int16Array(16000); // 1 second @ 16kHz
    for (let i = 0; i < tone.length; i += 1) {
      tone[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 10000);
    }
    const rawBuf = Buffer.from(tone.buffer);
    rec.appendPcm16(rawBuf.subarray(0, 16000));
    rec.appendPcm16(rawBuf.subarray(16000));
    const fin = await rec.finalize();
    assert.equal(fin.bytesWritten, 32000);
    assert.equal(fin.durationSec, 1);

    const wavBytes = await readFile(outPath);
    const decoded = decodeWavToPcm16Mono16k(wavBytes);
    assert.ok(decoded);
    assert.equal(decoded.sampleRate, 16000);
    assert.equal(decoded.pcm16.length, 16000);
    assert.ok(Math.abs(decoded.durationSec - 1) < 0.02);

    // Stereo 48kHz resample test
    const stereo48k = new Int16Array(48000 * 2);
    for (let i = 0; i < 48000; i += 1) {
      stereo48k[i * 2] = 4000;
      stereo48k[i * 2 + 1] = 4000;
    }
    const wav48k = encodePcm16Wav(stereo48k, 48000, 2);
    const loaded48Path = join(dir, "stereo48.wav");
    await writeFile(loaded48Path, wav48k);
    const resampled = await loadAudioFileAsPcm16Mono16k(loaded48Path);
    assert.equal(resampled.pcm16.length, 16000);
    assert.ok(Math.abs(resampled.pcm16[100]! - 4000) <= 2);

    // Audio transcribe tool integration & path guard
    const okRes = await executeAudioTranscribeTool(
      { path: "stereo48.wav", language: "zh" },
      {
        projectRoot: dir,
        transcribeAudioFile: async (fp) => ({
          ok: true,
          text: `transcribed:${fp.endsWith("stereo48.wav")}`,
          segments: [{ startSec: 0, endSec: 1, text: "第一句测试" }],
          durationSec: 1,
          engine: "local:paraformer_zh_en",
        }),
      }
    );
    assert.ok(!okRes.isError, okRes.outputText);
    const parsed = JSON.parse(okRes.outputText) as {
      engine: string;
      segments: Array<{ timestamp: string; text: string }>;
    };
    assert.equal(parsed.engine, "local:paraformer_zh_en");
    assert.equal(parsed.segments[0]?.timestamp, "[00:00]");

    // Reject path traversal outside workspace
    const escRes = await executeAudioTranscribeTool(
      { path: "../../etc/passwd" },
      {
        projectRoot: dir,
        transcribeAudioFile: async () => ({ ok: true, text: "", segments: [] }),
      }
    );
    assert.equal(escRes.isError, true);
    assert.equal(AUDIO_TRANSCRIBE_TOOL_NAME, "veloom_transcribe_audio");
  } finally {
    await rm(dir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
  }
});
