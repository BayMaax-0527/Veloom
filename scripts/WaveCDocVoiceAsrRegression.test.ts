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
import { SpeechService } from "../apps/desktop/src/SpeechService.js";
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
  removeLiveDictationLine,
  resolveRelativeAudioPath,
  splitLeadingDocMetaPrefix,
  stripDocAudioComments,
  upsertLinkedAudioComment,
  upsertLiveDictationLine,
} from "../packages/shared/src/DocDictationHelpers.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { DEFAULT_APP_PREFERENCES, sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";

test("Wave C: Paraformer manifest SHA-256 digests, model tier preference, and ASR text cleanup", () => {
  assert.equal(PARAFORMER_MODEL_ID, "sherpa-onnx-paraformer-zh-2024-03-09");
  assert.equal(PARAFORMER_SPEECH_MODEL_FILES.length, 4);
  for (const spec of PARAFORMER_SPEECH_MODEL_FILES) {
    assert.match(spec.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(getSpeechModelFiles("paraformer_zh_en").length, 4);
  assert.equal(getSpeechModelFiles("sensevoice_small").length, 4);
  assert.ok(PARAFORMER_SPEECH_MODEL_FILES.some((f) => f.id === "punct_ct_transformer"));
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
  assert.match(rel, /^\.assets\/Weekly_Sync_20261225_101530_[a-z0-9]{4}\.wav$/);
  assert.equal(resolveRelativeAudioPath("/workspace/notes/Weekly Sync.md", rel), `/workspace/notes/${rel}`);

  const initial = "---\ntitle: Standup\n---\n# 手记要点\n- 第一条结论\n";
  const linked = upsertLinkedAudioComment(initial, rel);
  assert.ok(linked.includes(`<!-- veloom-audio: ${rel} -->`));
  assert.deepEqual(parseLinkedAudioPaths(linked), [rel]);
  // Idempotent on second call
  assert.equal(upsertLinkedAudioComment(linked, rel), linked);

  // Audit P1 fixes: reject absolute & traversal audio paths, strip comments for export, split meta prefix
  assert.deepEqual(
    parseLinkedAudioPaths(
      "<!-- veloom-audio: /etc/passwd.wav -->\n<!-- veloom-audio: ../secret.wav -->\n<!-- veloom-audio: C:\\\\evil.wav -->\n<!-- veloom-audio: .assets/safe.wav -->"
    ),
    [".assets/safe.wav"]
  );
  assert.equal(stripDocAudioComments(linked).includes("veloom-audio:"), false);
  const split = splitLeadingDocMetaPrefix(linked, true);
  assert.ok(split.prefix.includes("veloom-audio:"));
  assert.equal(split.body.trimStart().startsWith("# 手记要点"), true);

  const afterSeg1 = appendDictationSegmentToMarkdown(linked, "大家上午好，先看 Q4 进展。", 12);
  const afterSeg2 = appendDictationSegmentToMarkdown(afterSeg1, "接口预计周五冻结。", 135);
  assert.ok(afterSeg2.startsWith("---\ntitle: Standup\n---"));
  assert.ok(afterSeg2.includes("# 手记要点\n- 第一条结论"));
  assert.ok(
    afterSeg2.includes("## 实时转写\n\n- [00:12] 大家上午好，先看 Q4 进展。\n- [02:15] 接口预计周五冻结。\n")
  );
  // Audit P2 fix: inserting into existing transcript section preserves subsequent ## headings below it
  const withNextSection = `${afterSeg1}\n## 后续行动\n- 确认发布清单\n`;
  const insertedBeforeNext = appendDictationSegmentToMarkdown(withNextSection, "补录第二句。", 45);
  assert.ok(
    insertedBeforeNext.indexOf("[00:45] 补录第二句。") < insertedBeforeNext.indexOf("## 后续行动"),
    "Transcript segment must be inserted before subsequent ## section"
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

    // Audit P1 fix: exclusive wx+ avoids overwriting existing WAV file
    const rec2 = await IncrementalWavRecorder.create(outPath);
    assert.notEqual(rec2.filePath, outPath);
    await rec2.finalize();
    assert.equal((await readFile(outPath)).byteLength, 32044);

    // Audit P0 privacy fix: local_sensevoice mode MUST NOT silently upload audio to cloud when local model is missing
    let cloudFetchCalled = false;
    const speechSvc = new SpeechService({
      appRoot: dir,
      dataDir: join(dir, "empty-speech-data"),
      fetchImpl: (async () => {
        cloudFetchCalled = true;
        throw new Error("cloud fetch must not be called in local_sensevoice mode");
      }) as unknown as typeof fetch,
      getPreferences: () => ({
        engine: "local_sensevoice",
        modelTier: "paraformer_zh_en",
        downloadSource: "auto",
        language: "auto",
        inputDeviceId: null,
        cloudProfileId: "fake-cloud-profile",
        cloudModel: "whisper-1",
        injectLoomGlossary: false,
      }),
      listApiProfiles: async () => [
        {
          id: "fake-cloud-profile",
          name: "Cloud",
          protocol: "openai-compatible",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          defaultModel: "whisper-1",
          models: [],
          enabled: true,
        },
      ],
      emitInstallProgress: () => {},
      emitSessionEvent: () => {},
    });
    const localMissingRes = await speechSvc.transcribeAudioFile(outPath);
    assert.equal(localMissingRes.ok, false);
    assert.equal(cloudFetchCalled, false);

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

test("Wave C2: ConfigStore persists speech.modelTier toggle and live dictation streams partial text cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-wavec2-speech-tier-"));
  try {
    const store = new ConfigStore(dir, dir);
    // Persist switch to sensevoice_small then back to paraformer_zh_en
    const afterLite = await store.setAppPreferences({
      speech: { modelTier: "sensevoice_small" },
    });
    assert.equal(afterLite.speech?.modelTier, "sensevoice_small");

    const afterHigh = await store.setAppPreferences({
      speech: { modelTier: "paraformer_zh_en" },
    });
    assert.equal(afterHigh.speech?.modelTier, "paraformer_zh_en");

    // Reload fresh ConfigStore from disk to confirm persistence
    const reloaded = await new ConfigStore(dir, dir).getAppPreferences();
    assert.equal(reloaded.speech?.modelTier, "paraformer_zh_en");

    // Live real-time typing into Markdown document body (partial -> update partial -> finalize segment)
    const baseDoc = "# 会议手记\n\n- 上方人工记录\n\n## 后续事项\n- 确认上线\n";
    const step1 = upsertLiveDictationLine(baseDoc, null, "今天我们讨论", 14);
    assert.ok(step1.markdown.includes("- [00:14] 今天我们讨论"));
    assert.ok(step1.markdown.includes("## 实时转写"));
    assert.ok(step1.markdown.includes("## 后续事项"));

    // Updating partial replaces the live line in-place rather than duplicating lines
    const step2 = upsertLiveDictationLine(step1.markdown, step1.line, "今天我们讨论 PDF 双向编辑", 14);
    assert.equal(step2.markdown.split("[00:14]").length - 1, 1);
    assert.ok(step2.markdown.includes("- [00:14] 今天我们讨论 PDF 双向编辑"));

    // Clearing partial then appending final segment leaves clean permanent timestamp line
    const cleared = removeLiveDictationLine(step2.markdown, step2.line);
    const finalized = appendDictationSegmentToMarkdown(cleared, "今天我们讨论 PDF 双向编辑方案。", 14);
    assert.ok(finalized.includes("- [00:14] 今天我们讨论 PDF 双向编辑方案。"));
    assert.ok(finalized.includes("- 上方人工记录"));
    assert.ok(finalized.includes("## 后续事项"));
  } finally {
    await rm(dir, { recursive: true, force: true }); // iron-rule-3-allow: atomic-temp
  }
});
