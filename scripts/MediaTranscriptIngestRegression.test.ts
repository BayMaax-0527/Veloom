import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildMediaTranscriptMarkdown,
  parseLinkedAudioPaths,
  splitLeadingDocMetaPrefix,
} from "@veloom/shared/DocDictationHelpers.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { SpeechFileTranscribeProgressEvent } from "@veloom/shared/SpeechTypes.js";
import { captureBinding, readCaptures } from "../apps/desktop/src/CoreCaptures.js";
import { toLiteOriginal } from "../apps/desktop/src/LiteSources.js";
import {
  enrichQuickInboxInputWithMediaTranscripts,
  ingestMarkdownRecordToLoomi,
  type MediaTranscriptHost,
  transcribeWorkspaceMediaToMarkdown,
} from "../apps/desktop/src/MediaTranscriptIngest.js";
import {
  buildFfmpegTranscodeLaunch,
  TRANSCRIBABLE_AUDIO_EXTS,
  VIDEO_CONTAINER_EXTS,
} from "../apps/desktop/src/SpeechAudioFile.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { hydrateLiteViewFromTurnRows } from "../packages/context-loom/src/lite/LoomView.js";

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

test("VEL-DEEP-03: DocDictationHelpers supports video containers, spaces in filenames, and round-trips companion Markdown", () => {
  const md = buildMediaTranscriptMarkdown({
    title: "Q3 Product Sync",
    relMediaPath: "Q3 Product Sync 2026.mov",
    segments: [
      { startSec: 12, text: "先确认发布窗口定在下周四。" },
      { startSec: 125, text: "法务合同条款由 Alex 明天中午前反馈。" },
    ],
  });

  assert.ok(md.startsWith("<!-- veloom-audio: Q3 Product Sync 2026.mov -->"));
  assert.ok(md.includes("- [00:12] 先确认发布窗口定在下周四。"));
  assert.ok(md.includes("- [02:05] 法务合同条款由 Alex 明天中午前反馈。"));

  const linked = parseLinkedAudioPaths(md);
  assert.deepEqual(linked, ["Q3 Product Sync 2026.mov"]);

  const split = splitLeadingDocMetaPrefix(md, false);
  assert.ok(split.prefix.includes("veloom-audio: Q3 Product Sync 2026.mov"));
  assert.ok(!split.body.includes("veloom-audio:"));

  // Security guard: reject path traversal and absolute paths even with video extensions
  const unsafe = [
    "<!-- veloom-audio: ../secret.mp4 -->",
    "<!-- veloom-audio: /etc/passwd.mov -->",
    "<!-- veloom-audio: C:\\temp\\clip.webm -->",
    "<!-- veloom-audio: safe clip.m4v -->",
  ].join("\n");
  assert.deepEqual(parseLinkedAudioPaths(unsafe), ["safe clip.m4v"]);
});

test("VEL-DEEP-03: SpeechAudioFile covers video containers and passes -vn to ffmpeg", () => {
  for (const ext of [".mp4", ".mov", ".m4v", ".ogv", ".webm", ".m4a", ".mp3", ".wav"]) {
    assert.equal(TRANSCRIBABLE_AUDIO_EXTS.has(ext), true, `missing ${ext}`);
  }
  for (const ext of [".mp4", ".mov", ".m4v", ".ogv", ".webm"]) {
    assert.equal(VIDEO_CONTAINER_EXTS.has(ext), true, `missing video ext ${ext}`);
  }
  const launch = buildFfmpegTranscodeLaunch(
    "/usr/local/bin/ffmpeg",
    "/tmp/demo.mov",
    "/tmp/out.wav",
    {},
    "darwin"
  );
  assert.equal(launch.command, "/usr/local/bin/ffmpeg");
  assert.ok(launch.args.includes("-vn"), "ffmpeg launch should strip video streams with -vn");
});

test("VEL-DEEP-03: transcribeWorkspaceMediaToMarkdown writes non-overwriting companion .md and respects Loomi workspace vs explicit capture boundaries", async () => {
  const rootDir = await makeTempDir("veloom-media-ingest-");
  const dataDir = join(rootDir, "data");
  const authProjectDir = join(rootDir, "proj-auth");
  const unauthProjectDir = join(rootDir, "proj-unauth");
  try {
    await mkdir(join(authProjectDir, "meetings"), { recursive: true });
    await mkdir(join(unauthProjectDir, "clips"), { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const mediaPath = join(authProjectDir, "meetings", "weekly sync.mp4");
    await writeFile(mediaPath, Buffer.from("fake-mp4-data"));
    // Pre-create weekly sync.md to verify atomic non-overwriting suffix allocation
    await writeFile(join(authProjectDir, "meetings", "weekly sync.md"), "# Existing notes\n");

    const unauthDocPath = join(unauthProjectDir, "clips", "interview.md");
    await writeFile(
      unauthDocPath,
      buildMediaTranscriptMarkdown({
        title: "Interview",
        relMediaPath: "interview.m4a",
        segments: [{ startSec: 65, text: "候选人确认下周一入职。" }],
      })
    );

    const workspaceNotified: Array<{ projectId: string; filePath: string }> = [];
    const capturesSaved: Array<{ domain: "work" | "personal"; entryId?: string }> = [];
    const progressEvents: SpeechFileTranscribeProgressEvent[] = [];

    const host: MediaTranscriptHost = {
      dataDir,
      resolveProjectFile: async (projectRoot, filePath, allowMissing) => {
        const verifiedRoot = await realpath(projectRoot);
        const safePath = await resolveProjectPath(verifiedRoot, filePath, allowMissing);
        return { verifiedRoot, safePath };
      },
      getProtectedFilePatterns: async () => [".env", "*.key"],
      listProjects: () => [
        { id: "p-auth", path: authProjectDir, name: "Auth Project" },
        { id: "p-unauth", path: unauthProjectDir, name: "Unauth Project" },
      ],
      transcribeAudioFile: async (_filePath, opts) => {
        opts?.onProgress?.({ phase: "decoding", percent: 10 });
        opts?.onProgress?.({ phase: "transcribing", percent: 60, segmentsDone: 2 });
        return {
          ok: true,
          text: "下周二发布新版本。 预算需要控制在十万以内。",
          segments: [
            { startSec: 5, endSec: 9, text: "下周二发布新版本。" },
            { startSec: 125, endSec: 132, text: "预算需要控制在十万以内。" },
          ],
          durationSec: 140,
          engine: "local:paraformer_zh_en",
        };
      },
      getLoomOverview: async () => ({
        enabled: true,
        options: {
          selection: {
            projectIds: ["p-auth"],
            personalProjectIds: [],
          },
        },
      }),
      notifyWorkspaceChanged: async (projectId, filePath) => {
        workspaceNotified.push({ projectId, filePath });
      },
      notifyCaptureSaved: (domain, entryId) => {
        capturesSaved.push({ domain, entryId });
      },
    };

    // Cancellation can win even when the engine is finishing and returns valid text.
    const cancelled = new AbortController();
    const phases: string[] = [];
    const aborted = await transcribeWorkspaceMediaToMarkdown(
      {
        ...host,
        transcribeAudioFile: async (path, opts) => {
          assert.equal(opts?.signal, cancelled.signal);
          const output = await host.transcribeAudioFile(path, opts);
          cancelled.abort();
          return output;
        },
      },
      { projectRoot: authProjectDir, filePath: mediaPath, projectId: "p-auth", ingestToLoomi: true },
      (e) => phases.push(e.phase),
      cancelled.signal
    );
    assert.equal(aborted.cancelled, true);
    assert.equal(phases.at(-1), "cancelled");
    assert.equal(phases.includes("writing"), false);
    assert.equal(workspaceNotified.length, 0);
    assert.deepEqual((await readdir(join(authProjectDir, "meetings"))).sort(), [
      "weekly sync.md",
      "weekly sync.mp4",
    ]);
    // 1) Authorized workspace media -> companion "weekly sync (2).md" + workspace nudge
    const res = await transcribeWorkspaceMediaToMarkdown(
      host,
      {
        projectRoot: authProjectDir,
        filePath: mediaPath,
        projectId: "p-auth",
        ingestToLoomi: true,
        jobId: "job-1",
      },
      (evt) => progressEvents.push(evt)
    );

    assert.equal(res.ok, true);
    assert.equal(res.relativeMarkdownPath, "meetings/weekly sync (2).md");
    assert.equal(res.ingestedToLoomi, true);
    assert.equal(res.ingestMode, "workspace");
    assert.equal(res.segmentCount, 2);
    assert.equal(workspaceNotified.length, 1);
    assert.equal(workspaceNotified[0]?.projectId, "p-auth");
    assert.equal(capturesSaved.length, 0);
    assert.ok(progressEvents.some((e) => e.phase === "transcribing" && e.percent === 60));
    assert.ok(progressEvents.some((e) => e.phase === "done" && e.percent === 100));

    // Existing file remained untouched
    assert.equal(
      await readFile(join(authProjectDir, "meetings", "weekly sync.md"), "utf8"),
      "# Existing notes\n"
    );
    const createdMd = await readFile(res.markdownPath!, "utf8");
    assert.ok(createdMd.includes("<!-- veloom-audio: weekly sync.mp4 -->"));
    assert.ok(createdMd.includes("- [02:05] 预算需要控制在十万以内。"));

    // 2) Unauthorized project explicit doc ingest -> single-doc QuickInbox capture (never expands workspace scope!)
    const ingestRes = await ingestMarkdownRecordToLoomi(host, {
      projectRoot: unauthProjectDir,
      filePath: unauthDocPath,
      projectId: "p-unauth",
      domain: "work",
    });
    assert.equal(ingestRes.ok, true);
    assert.equal(ingestRes.ingestMode, "capture");
    assert.ok(ingestRes.entryId);
    assert.equal(workspaceNotified.length, 1);
    assert.equal(capturesSaved.length, 1);
    assert.equal(capturesSaved[0]?.domain, "work");
    // Recover the project link from the managed row, with and without attachment reading.
    for (const mode of [undefined, "local"] as const) {
      const binding = captureBinding("work", mode);
      const store = new LoomLiteDb(":memory:");
      store.source({
        source_id: binding.source,
        category: "capture",
        collection_state: "active",
        domain: "work",
        access_tier: "full",
      });
      const now = Date.now() + 2000;
      const refs = [];
      for await (const page of readCaptures(
        binding,
        dataDir,
        new Date(now).toISOString(),
        new AbortController().signal,
        [],
        new Map(),
        new Map(),
        { mode }
      )) {
        for (const item of page.items) {
          const originalId = store.ingest(toLiteOriginal(binding, item, now));
          refs.push({ originalId, quote: "候选人确认下周一入职。" });
        }
      }
      assert.equal(refs.length, mode ? 2 : 1);
      store.card(
        {
          domain: "work",
          title: "面试记录",
          prepared_summary: "面试结果",
          card_state: "open",
          citations_json: JSON.stringify(refs),
          dedupe_key: "interview",
        },
        now
      );
      const view = hydrateLiteViewFromTurnRows(store.db, true, [], false, now);
      assert.equal(view.cards[0]?.citations.length, refs.length);
      for (const citation of view.cards[0]!.citations) {
        assert.equal(citation.audioSeconds, 65);
        assert.equal(citation.projectId, "p-unauth");
        assert.equal(citation.captureDocumentPath, "clips/interview.md");
        assert.equal(citation.sourceCategory, "capture");
        assert.match(citation.locator!, /#cap_/);
      }
      store.db.close();
    }
  } finally {
    await moveToSystemTrash(rootDir).catch(() => {});
  }
});

test("VEL-DEEP-03: QuickInbox audio drop transcribes directly into inbox text without creating .md in project directory", async () => {
  const rootDir = await makeTempDir("veloom-inbox-audio-");
  const dataDir = join(rootDir, "data");
  const projDir = join(rootDir, "project");
  try {
    await mkdir(dataDir, { recursive: true });
    await mkdir(projDir, { recursive: true });
    const clipPath = join(projDir, "voice-memo.m4a");
    await writeFile(clipPath, Buffer.from("fake-m4a"));

    const enriched = await enrichQuickInboxInputWithMediaTranscripts({
      input: {
        text: "会后补充语音",
        domainScope: "work",
        files: [{ path: clipPath, copyToProject: false }],
      },
      dataDir,
      allowedDataSubdirs: [projDir],
      transcribeAudioFile: async () => ({
        ok: true,
        text: "记得明天发给客户报价单。",
        segments: [{ startSec: 18, endSec: 23, text: "记得明天发给客户报价单。" }],
        durationSec: 24,
      }),
    });

    assert.ok(enriched.text?.includes("会后补充语音"));
    assert.ok(enriched.text?.includes("voice-memo.m4a"));
    assert.ok(enriched.text?.includes("- [00:18] 记得明天发给客户报价单。"));

    // Verify zero companion .md file was created in the project folder
    const filesInProj = await readdir(projDir);
    assert.deepEqual(filesInProj, ["voice-memo.m4a"]);
  } finally {
    await moveToSystemTrash(rootDir).catch(() => {});
  }
});

test("VEL-DEEP-03: LoomView citation hydration exposes projectId, sourceCategory, locator, and audioSeconds for companion transcripts", () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.parse("2026-12-31T10:00:00+08:00");

  store.source({
    source_id: "workspace:proj-1",
    category: "workspace",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    project_scope_id: "proj-1",
  });

  const md = buildMediaTranscriptMarkdown({
    title: "Weekly Sync",
    relMediaPath: "weekly.m4a",
    segments: [
      { startSec: 15, text: "开场对齐 Q1 目标。" },
      { startSec: 125, text: "最终拍板：周五下午三点冻结代码。" },
    ],
  });

  const origId = store.ingest({
    source_id: "workspace:proj-1",
    domain: "work",
    external_object: "meetings/weekly.md",
    version_stamp: "v1",
    origin_class: "owner",
    title: "weekly.md",
    locator: "meetings/weekly.md",
    raw_text: md,
    occurred_at: now - 60_000,
    observed_at: now - 60_000,
  });

  store.card(
    {
      domain: "work",
      card_state: "open",
      title: "周五代码冻结确认",
      status_badge: "待处理",
      due_label: "",
      prepared_summary: "会议口头拍板周五下午三点冻结代码",
      facets_json: JSON.stringify({}),
      initial_snap_json: JSON.stringify({}),
      citations_json: JSON.stringify([{ originalId: origId, quote: "最终拍板：周五下午三点冻结代码。" }]),
      dedupe_key: "card-audio-cite",
    },
    now
  );

  const view = hydrateLiteViewFromTurnRows(store.db, true, [], false, now);
  assert.equal(view.cards.length, 1);
  const cite = view.cards[0]?.citations[0];
  assert.ok(cite);
  assert.equal(cite.locator, "meetings/weekly.md");
  assert.equal(cite.projectId, "proj-1");
  assert.equal(cite.sourceCategory, "workspace");
  assert.equal(cite.audioSeconds, 125);
});
