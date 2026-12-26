import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { SpeechInstaller } from "../apps/desktop/src/SpeechInstaller.js";
import {
  applyGlossaryCorrections,
  buildModelCandidateUrls,
  cleanSenseVoiceTranscript,
  encodePcm16Wav,
  normalizePunctuatedTranscript,
  OFFICIAL_SPEECH_MODEL_FILES,
  orderMirrorsByPreference,
  resolvePlatformPackageName,
  SHERPA_ONNX_VERSION,
  type SpeechModelFileSpec,
} from "../apps/desktop/src/SpeechManifest.js";
import { SpeechService, transcribeWithCloudApi } from "../apps/desktop/src/SpeechService.js";
import { DEFAULT_APP_PREFERENCES, sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";
import {
  computeMicFillRatio,
  computeSpeechRms,
  shouldAutoStopForSilence,
  SPEECH_MIC_FILL_NOISE_FLOOR,
  SPEECH_SILENCE_AUTO_STOP_MS,
  SPEECH_SILENCE_RMS_THRESHOLD,
} from "../packages/ui/src/components/UseSpeechRecorder.js";

const execFileAsync = promisify(execFile);

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function createNpmTarball(
  files: Record<string, string>
): Promise<{ buffer: Buffer; integrity: string }> {
  const work = await makeTempDir("veloom-speech-tgz-");
  try {
    const pkgDir = join(work, "package");
    await mkdir(pkgDir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      await writeFile(join(pkgDir, rel), content, "utf8");
    }
    const tgzPath = join(work, "pkg.tgz");
    await execFileAsync("tar", ["-czf", tgzPath, "-C", work, "package"]);
    const buffer = await readFile(tgzPath);
    const sha512 = createHash("sha512").update(buffer).digest("base64");
    return { buffer, integrity: `sha512-${sha512}` };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

test("package.json bundles zero native speech dependencies or model weights", async () => {
  const pkgRaw = await readFile(join(process.cwd(), "package.json"), "utf8");
  const pkg = JSON.parse(pkgRaw) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  for (const dep of Object.keys(allDeps)) {
    assert.ok(!dep.includes("sherpa-onnx"), `Unexpected bundled speech dependency: ${dep}`);
    assert.ok(!dep.includes("onnxruntime"), `Unexpected bundled onnx runtime dependency: ${dep}`);
  }
  assert.equal(SHERPA_ONNX_VERSION, "2.0.4");
  assert.equal(OFFICIAL_SPEECH_MODEL_FILES.length, 4);
  for (const spec of OFFICIAL_SPEECH_MODEL_FILES) {
    assert.match(spec.sha256, /^[0-9a-f]{64}$/);
  }
  assert.ok(OFFICIAL_SPEECH_MODEL_FILES.some((f) => f.id === "punct_ct_transformer"));
});

test("encodePcm16Wav, cleanSenseVoiceTranscript, applyGlossaryCorrections, and URL builders", () => {
  const samples = new Int16Array([0, 1200, -1200, 32767, -32768]);
  const wav = encodePcm16Wav(samples, 16000, 1);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), samples.byteLength);
  assert.equal(wav.byteLength, 44 + samples.byteLength);

  const cleaned = cleanSenseVoiceTranscript(
    "<|zh|><|NEUTRAL|><|Speech|><|withitn|>今天 下午 三点 ， 同步一下▁veloom 的 okr 进度 。"
  );
  assert.equal(cleaned, "今天 下午 三点，同步一下 veloom 的 okr 进度。");

  const corrected = applyGlossaryCorrections(
    "今天和 hrbp 同步 veloom 的 q3 okr，同时别改动 cookbook 里的词。",
    ["Veloom", "HRBP", "OKR", "Q3", "中文术语"]
  );
  assert.equal(corrected, "今天和 HRBP 同步 Veloom 的 Q3 OKR，同时别改动 cookbook 里的词。");

  assert.equal(
    normalizePunctuatedTranscript("你好，今天天气真不错，我们下午三点开会吧，好吗？"),
    "你好，今天天气真不错，我们下午三点开会吧，好吗？"
  );
  assert.equal(
    normalizePunctuatedTranscript("please check the API response，and let me know if it works。"),
    "please check the API response, and let me know if it works."
  );
  assert.equal(
    normalizePunctuatedTranscript("我觉得这个方案没问题。", { stripTrailingPeriod: true }),
    "我觉得这个方案没问题"
  );
  assert.equal(
    normalizePunctuatedTranscript("今天要开会吗？", { stripTrailingPeriod: true }),
    "今天要开会吗？"
  );

  assert.equal(resolvePlatformPackageName("darwin", "arm64"), "sherpa-onnx-darwin-arm64");
  assert.equal(resolvePlatformPackageName("win32", "x64"), "sherpa-onnx-win-x64");
  assert.equal(resolvePlatformPackageName("freebsd" as NodeJS.Platform, "x64"), null);

  const mirrorOrder = orderMirrorsByPreference("mirror");
  assert.equal(mirrorOrder[0]!.id, "mirror");
  const vadUrls = buildModelCandidateUrls(OFFICIAL_SPEECH_MODEL_FILES[0]!, mirrorOrder);
  assert.equal(vadUrls.length, 3);
  assert.ok(vadUrls[0]!.url.startsWith("https://hf-mirror.com/"));
  assert.ok(vadUrls[1]!.url.startsWith("https://huggingface.co/"));
  assert.ok(vadUrls[2]!.url.startsWith("https://github.com/k2-fsa/sherpa-onnx/releases/"));
});

test("sanitizePreferences round-trips speech preferences and clamps invalid values", () => {
  const valid = sanitizePreferences({
    speech: {
      engine: "cloud_api",
      downloadSource: "mirror",
      language: "zh",
      inputDeviceId: "mic-usb-01",
      cloudProfileId: "prof-openai",
      cloudModel: "gpt-4o-mini-transcribe",
      injectLoomGlossary: false,
    },
  });
  assert.deepEqual(valid.speech, {
    engine: "cloud_api",
    downloadSource: "mirror",
    language: "zh",
    inputDeviceId: "mic-usb-01",
    cloudProfileId: "prof-openai",
    cloudModel: "gpt-4o-mini-transcribe",
    injectLoomGlossary: false,
  });

  const invalid = sanitizePreferences({
    speech: {
      engine: "bad_engine" as never,
      downloadSource: "unknown" as never,
      language: "zz" as never,
      inputDeviceId: "   ",
      cloudProfileId: "",
      cloudModel: "  whisper-1  ",
      injectLoomGlossary: "yes" as never,
    },
  });
  assert.equal(invalid.speech?.engine, DEFAULT_APP_PREFERENCES.speech?.engine);
  assert.equal(invalid.speech?.downloadSource, DEFAULT_APP_PREFERENCES.speech?.downloadSource);
  assert.equal(invalid.speech?.language, DEFAULT_APP_PREFERENCES.speech?.language);
  assert.equal(invalid.speech?.inputDeviceId, null);
  assert.equal(invalid.speech?.cloudProfileId, null);
  assert.equal(invalid.speech?.cloudModel, "whisper-1");
  assert.equal(invalid.speech?.injectLoomGlossary, true);
});

test("SpeechInstaller installs from mock official server, verifies SHA-512/SHA-256, rejects tampering, supports cancel & uninstall", async () => {
  const nativePkg = resolvePlatformPackageName("darwin", "arm64")!;
  const jsTgz = await createNpmTarball({
    "package.json": JSON.stringify({ name: "sherpa-onnx-node", version: SHERPA_ONNX_VERSION }),
    "sherpa-onnx.js": "module.exports = {};\n",
  });
  const nativeTgz = await createNpmTarball({
    "package.json": JSON.stringify({ name: nativePkg, version: SHERPA_ONNX_VERSION }),
    "sherpa-onnx.node": "mock-native-addon-binary",
  });

  const vadBytes = Buffer.from("mock-silero-vad-onnx-payload");
  const tokensBytes = Buffer.from("0 <blk>\n1 你\n2 好\n");
  const modelBytes = Buffer.from("mock-sensevoice-int8-onnx-payload");

  const sha256Hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");

  const mockSpecs: SpeechModelFileSpec[] = [
    {
      id: "silero_vad",
      label: "Silero VAD",
      fileName: "silero_vad.onnx",
      subdir: "vad",
      repoId: "csukuangfj/vad",
      sizeBytes: vadBytes.byteLength,
      sha256: sha256Hex(vadBytes),
    },
    {
      id: "sensevoice_tokens",
      label: "SenseVoice Tokens",
      fileName: "tokens.txt",
      subdir: "sensevoice",
      repoId: "csukuangfj/sensevoice",
      sizeBytes: tokensBytes.byteLength,
      sha256: sha256Hex(tokensBytes),
    },
    {
      id: "sensevoice_model",
      label: "SenseVoice Model",
      fileName: "model.int8.onnx",
      subdir: "sensevoice",
      repoId: "csukuangfj/sensevoice",
      sizeBytes: modelBytes.byteLength,
      sha256: sha256Hex(modelBytes),
    },
  ];

  let tamperMode: "none" | "model_sha256" | "npm_sha512" | "stall_model" = "none";
  const stalledResponses = new Set<ServerResponse>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    const host = `http://${req.headers.host}`;
    if (req.method === "HEAD") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (url === `/npm/sherpa-onnx-node/${SHERPA_ONNX_VERSION}`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          dist: {
            tarball: `${host}/tarballs/sherpa-onnx-node.tgz`,
            integrity: jsTgz.integrity,
          },
        })
      );
      return;
    }
    if (url === `/npm/${nativePkg}/${SHERPA_ONNX_VERSION}`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          dist: {
            tarball: `${host}/tarballs/${nativePkg}.tgz`,
            integrity: nativeTgz.integrity,
          },
        })
      );
      return;
    }
    if (url === "/tarballs/sherpa-onnx-node.tgz") {
      res.writeHead(200);
      res.end(tamperMode === "npm_sha512" ? Buffer.from("tampered-tarball") : jsTgz.buffer);
      return;
    }
    if (url === `/tarballs/${nativePkg}.tgz`) {
      res.writeHead(200);
      res.end(nativeTgz.buffer);
      return;
    }
    if (url === "/hf/csukuangfj/vad/resolve/main/silero_vad.onnx") {
      res.writeHead(200);
      res.end(vadBytes);
      return;
    }
    if (url === "/hf/csukuangfj/sensevoice/resolve/main/tokens.txt") {
      res.writeHead(200);
      res.end(tokensBytes);
      return;
    }
    if (url === "/hf/csukuangfj/sensevoice/resolve/main/model.int8.onnx") {
      if (tamperMode === "stall_model") {
        res.writeHead(200);
        res.write(Buffer.from("partial-"));
        stalledResponses.add(res);
        req.on("close", () => stalledResponses.delete(res));
        return;
      }
      res.writeHead(200);
      res.end(tamperMode === "model_sha256" ? Buffer.from("corrupted-model-bytes") : modelBytes);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const dataDir = await makeTempDir("veloom-speech-data-");
  const mirror = {
    id: "official" as const,
    label: "Mock Official",
    npmBaseUrl: `${baseUrl}/npm`,
    hfBaseUrl: `${baseUrl}/hf`,
  };
  const cnMirror = {
    id: "mirror" as const,
    label: "Mock Mirror",
    npmBaseUrl: `${baseUrl}/npm`,
    hfBaseUrl: `${baseUrl}/hf`,
  };

  try {
    const installer = new SpeechInstaller(dataDir, {
      platform: "darwin",
      arch: "arm64",
      officialMirror: mirror,
      cnMirror,
      modelFiles: mockSpecs,
    });

    // 1. Initially not installed & SpeechService returns needsInstall
    assert.equal(await installer.isReady(), false);
    const service = new SpeechService({
      appRoot: process.cwd(),
      dataDir,
      fetchImpl: fetch,
      getPreferences: () => DEFAULT_APP_PREFERENCES.speech!,
      listApiProfiles: async () => [],
      emitInstallProgress: () => {},
      emitSessionEvent: () => {},
    });
    const blockedStart = await service.startSession();
    assert.equal(blockedStart.ok, false);
    assert.equal(blockedStart.needsInstall, true);
    service.dispose();

    // 2. Happy path install + SHA-512 & SHA-256 verification
    const states: string[] = [];
    const installRes = await installer.install("official", (p) => states.push(p.state));
    assert.equal(installRes.ok, true, installRes.error);
    assert.ok(states.includes("downloading"));
    assert.ok(states.includes("extracting"));
    assert.ok(states.includes("verifying"));
    assert.equal(states[states.length - 1], "ready");
    assert.equal(await installer.isReady(), true);

    const status = await installer.inspectStatus(DEFAULT_APP_PREFERENCES.speech!, []);
    assert.equal(status.state, "ready");
    assert.equal(status.sources.length, 4);
    assert.ok(status.sources.every((s) => s.installed));
    assert.ok(status.installedBytes > 0);
    await assert.rejects(() => stat(installer.getPaths().tmpDir));

    // 3. Uninstall frees disk and resets state
    const unRes = await installer.uninstall();
    assert.equal(unRes.ok, true);
    assert.ok(unRes.freedBytes > 0);
    assert.equal(await installer.isReady(), false);

    // 4. Reject tampered model SHA-256
    tamperMode = "model_sha256";
    const badModelRes = await installer.install("official");
    assert.equal(badModelRes.ok, false);
    assert.match(badModelRes.error ?? "", /SHA-256/);
    assert.equal(await installer.isReady(), false);
    await assert.rejects(() => stat(installer.getPaths().senseVoiceModelPath));

    // 5. Reject tampered npm tarball SHA-512 SRI
    await installer.uninstall();
    tamperMode = "npm_sha512";
    const badNpmRes = await installer.install("official");
    assert.equal(badNpmRes.ok, false);
    assert.match(badNpmRes.error ?? "", /SHA512/);
    assert.equal(await installer.isReady(), false);

    // 6. Clean cancellation mid-download
    await installer.uninstall();
    tamperMode = "stall_model";
    const installPromise = installer.install("official", (p) => {
      if (p.currentItem.includes("SenseVoice Model") && p.downloadedBytes > 0) {
        installer.cancel();
      }
    });
    const cancelRes = await installPromise;
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.canceled, true);
    assert.equal(await installer.isReady(), false);
    await assert.rejects(() => stat(installer.getPaths().tmpDir));
  } finally {
    for (const r of stalledResponses) r.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("transcribeWithCloudApi supports OpenAI multipart WAV, Gemini inlineData WAV, and rejects unsupported protocols", async () => {
  const wav = encodePcm16Wav(new Int16Array(1600), 16000, 1);

  // OpenAI check
  let capturedOpenAiUrl = "";
  let capturedAuth = "";
  let capturedModel = "";
  let capturedPrompt = "";
  let capturedFileSize = 0;

  const openAiText = await transcribeWithCloudApi({
    profile: {
      protocol: "openai-compatible",
      baseUrl: "https://api.example.test/v1/",
      apiKey: "sk-test-123",
      defaultModel: "gpt-4o",
    },
    wavBuffer: wav,
    language: "zh",
    modelOverride: "whisper-1",
    glossaryTerms: ["Veloom", "HRBP"],
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedOpenAiUrl = String(input);
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
      const form = init?.body as FormData;
      capturedModel = String(form.get("model") ?? "");
      capturedPrompt = String(form.get("prompt") ?? "");
      const file = form.get("file") as Blob;
      capturedFileSize = file.size;
      return new Response(JSON.stringify({ text: "  今天同步 Veloom 进度  " }), { status: 200 });
    }) as typeof fetch,
  });

  assert.equal(capturedOpenAiUrl, "https://api.example.test/v1/audio/transcriptions");
  assert.equal(capturedAuth, "Bearer sk-test-123");
  assert.equal(capturedModel, "whisper-1");
  assert.match(capturedPrompt, /Veloom/);
  assert.equal(capturedFileSize, wav.byteLength);
  assert.equal(openAiText, "今天同步 Veloom 进度");

  // Gemini check
  let capturedGeminiUrl = "";
  let capturedGeminiKey = "";
  let capturedMime = "";
  let capturedB64Len = 0;

  const geminiText = await transcribeWithCloudApi({
    profile: {
      protocol: "gemini",
      baseUrl: "https://gemini.example.test/v1beta",
      apiKey: "gm-test-456",
      defaultModel: "gemini-2.5-flash",
    },
    wavBuffer: wav,
    language: "auto",
    glossaryTerms: ["OKR"],
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedGeminiUrl = String(input);
      capturedGeminiKey = (init?.headers as Record<string, string>)?.["x-goog-api-key"] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        contents?: Array<{ parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> }>;
      };
      capturedMime = body.contents?.[0]?.parts?.[0]?.inlineData?.mimeType ?? "";
      capturedB64Len = body.contents?.[0]?.parts?.[0]?.inlineData?.data?.length ?? 0;
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Q3 OKR 评审结论" }] } }],
        }),
        { status: 200 }
      );
    }) as typeof fetch,
  });

  assert.equal(
    capturedGeminiUrl,
    "https://gemini.example.test/v1beta/models/gemini-2.5-flash:generateContent"
  );
  assert.equal(capturedGeminiKey, "gm-test-456");
  assert.equal(capturedMime, "audio/wav");
  assert.equal(capturedB64Len, wav.toString("base64").length);
  assert.equal(geminiText, "Q3 OKR 评审结论");

  // Unsupported protocol
  await assert.rejects(
    () =>
      transcribeWithCloudApi({
        profile: {
          protocol: "unsupported" as unknown as "openai-compatible",
          baseUrl: "https://example.invalid",
          apiKey: "test-key",
          defaultModel: "custom-model",
        },
        wavBuffer: wav,
        language: "auto",
      }),
    /暂不支持云端音频转写/
  );
});

test("speech silence auto-stop fires after 5s of silence and mic volume fill is noise-gated", () => {
  assert.equal(SPEECH_SILENCE_AUTO_STOP_MS, 5000);
  assert.ok(SPEECH_SILENCE_RMS_THRESHOLD > SPEECH_MIC_FILL_NOISE_FLOOR);

  // Silence timer logic
  assert.equal(shouldAutoStopForSilence(0, 10_000), false);
  assert.equal(shouldAutoStopForSilence(10_000, 14_999), false);
  assert.equal(shouldAutoStopForSilence(10_000, 15_000), true);
  assert.equal(shouldAutoStopForSilence(10_000, 16_200), true);

  // RMS & mic fill curve
  assert.equal(computeSpeechRms([]), 0);
  assert.equal(computeSpeechRms([0, 0, 0, 0]), 0);
  assert.ok(Math.abs(computeSpeechRms([0.1, -0.1, 0.1, -0.1]) - 0.1) < 1e-6);

  assert.equal(computeMicFillRatio(0), 0);
  assert.equal(computeMicFillRatio(SPEECH_MIC_FILL_NOISE_FLOOR), 0);
  const soft = computeMicFillRatio(0.03);
  const mid = computeMicFillRatio(0.08);
  const loud = computeMicFillRatio(0.2);
  assert.ok(soft > 0 && soft < mid);
  assert.ok(mid < loud);
  assert.equal(loud, 1);
});

test("SpeechVoiceCapsule renders space-style inline capsule without legacy status strip text across all inputs", async () => {
  const [barSrc, composerSrc, composerFooterSrc, loomiSrc, cssSrc] = await Promise.all([
    readFile("packages/ui/src/components/SpeechVoiceBar.tsx", "utf8"),
    readFile("packages/ui/src/components/Composer.tsx", "utf8"),
    readFile("packages/ui/src/components/ComposerInputFooter.tsx", "utf8"),
    readFile("packages/ui/src/components/LoomiComposer.tsx", "utf8"),
    readFile("packages/ui/src/styles/theme/ThemeSpeechInput.css", "utf8"),
  ]);
  const combinedComposerSrc = `${composerSrc}\n${composerFooterSrc}`;

  assert.match(barSrc, /export function SpeechVoiceCapsule/);
  assert.match(barSrc, /vl-speech-capsule-mic-fill/);
  assert.match(barSrc, /vl-speech-capsule-wave-bar/);
  assert.match(barSrc, /vl-speech-capsule-btn is-cancel/);
  assert.match(barSrc, /vl-speech-capsule-btn is-confirm/);
  assert.doesNotMatch(barSrc, /vl-speech-strip/);
  assert.doesNotMatch(barSrc, /speech\.statusMessage/);

  assert.match(combinedComposerSrc, /<SpeechVoiceCapsule speech=\{speech\} size="bar"/);
  assert.match(
    combinedComposerSrc,
    /<SpeechVoiceCapsule speech=\{speech\} size=\{isQuickPanel \? "panel" : "default"\}/
  );
  assert.match(loomiSrc, /<SpeechVoiceCapsule speech=\{speech\} size="panel"/);

  assert.match(cssSrc, /\.vl-speech-capsule\s*\{[\s\S]*width:\s*190px;/);
  assert.match(
    cssSrc,
    /\.vl-speech-capsule-btn\.is-cancel\s*\{[\s\S]*background:\s*var\(--vl-danger-soft\);/
  );
  assert.match(
    cssSrc,
    /\.vl-speech-capsule-btn\.is-confirm\s*\{[\s\S]*background:\s*var\(--vl-success-soft\);/
  );
});

test("electronFetch uses net.request for manual and followed redirects instead of failing on net.fetch Redirect was cancelled", async () => {
  const electronStubCode = `
    import { EventEmitter } from "node:events";
    export const app = { getPath: () => "/tmp" };
    export const BrowserWindow = {};
    export const Menu = {};
    export const Tray = {};
    export const ipcMain = {};
    export const shell = {};
    export const dialog = {};
    export const globalShortcut = {};
    export const nativeTheme = {};
    export const session = { defaultSession: { resolveProxy: async () => "DIRECT" } };
    export const safeStorage = {};
    export const screen = {};
    export const nativeImage = {};
    export const protocol = {};
    export const Notification = { isSupported: () => false };
    export const net = {
      async fetch() {
        throw new Error("Redirect was cancelled");
      },
      request(opts) {
        const req = new EventEmitter();
        req.setHeader = () => {};
        req.write = () => {};
        req.abort = () => {};
        req.end = () => {
          queueMicrotask(() => {
            if (opts.url.includes("/hop1")) {
              req.emit("redirect", 302, "GET", "https://cdn.example.com/hop2", {
                location: ["https://cdn.example.com/hop2"],
              });
              return;
            }
            const res = new EventEmitter();
            res.statusCode = 200;
            res.statusMessage = "OK";
            res.headers = { "content-type": "application/octet-stream" };
            res.pause = () => {};
            res.resume = () => {};
            req.emit("response", res);
            queueMicrotask(() => {
              res.emit("data", Buffer.from("paraformer-ok"));
              res.emit("end");
            });
          });
        };
        return req;
      },
    };
  `;
  const stubUrl = `data:text/javascript,${encodeURIComponent(electronStubCode)}`;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "electron" ? { shortCircuit: true, url: stubUrl } : next(specifier, context);
    },
  });
  try {
    const mod = await import(`../apps/desktop/src/MainRuntimeEnv.js?redirectTest=${Date.now()}`);
    const manual = await mod.electronFetch("https://hf-mirror.com/hop1", { redirect: "manual" });
    assert.equal(manual.status, 302);
    assert.equal(manual.headers.get("location"), "https://cdn.example.com/hop2");

    const followed = await mod.electronFetch("https://hf-mirror.com/hop1");
    assert.equal(followed.status, 200);
    assert.equal(await followed.text(), "paraformer-ok");
  } finally {
    hook.deregister();
  }
});
