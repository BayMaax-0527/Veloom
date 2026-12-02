import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isMissingFile } from "../../../packages/shared/src/project-files.js";
import { writeFileAtomically } from "../../../packages/shared/src/state-files.js";
import type { DingTalkScheduleSource } from "../../../packages/shared/src/types.js";
import { collectDingtalk, type DwsCheckpoint, type DwsRead } from "./dingtalk.js";

type Evidence = Awaited<ReturnType<typeof collectDingtalk>>;
type EvidenceKey = "pendingTodos" | "minuteSummaries" | "groupMessages";
type EvidenceRow = Record<string, unknown>;
const PAYLOAD_LIMIT = 120_000;
const sources: EvidenceKey[] = ["pendingTodos", "minuteSummaries", "groupMessages"];

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function* fragmentRecord(row: EvidenceRow, rowBudget: number): Generator<EvidenceRow> {
  const json = JSON.stringify(row);
  if (json.length <= rowBudget) {
    yield row;
    return;
  }

  // Even a single meeting summary can exceed the whole model request budget.
  // Carry the source ID and exact UTF-16 offsets so all JSON text stays recoverable.
  const label = String(row.id ?? "");
  const id = label && label.length <= 512 ? label : digest(json);
  const overhead = JSON.stringify({ id, offset: json.length, recordLength: json.length, jsonFragment: "" }).length;
  // The serialized JSON contains no raw control characters. Re-encoding its quotes and
  // backslashes at most doubles the length. Keep surrogate pairs in the same fragment.
  const width = Math.floor((rowBudget - overhead) / 2);
  for (let offset = 0; offset < json.length;) {
    let end = Math.min(json.length, offset + width);
    const last = json.charCodeAt(end - 1);
    if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield { id, offset, recordLength: json.length, jsonFragment: json.slice(offset, end) };
    offset = end;
  }
}

function* payloads(evidence: Evidence): Generator<string> {
  const empty = () => ({
    window: evidence.window,
    pendingTodos: [] as EvidenceRow[],
    minuteSummaries: [] as EvidenceRow[],
    groupMessages: evidence.groupMessages === null ? null : [] as EvidenceRow[],
  });
  let batch = empty();
  const emptySize = JSON.stringify(batch).length;
  let size = emptySize;
  for (const key of sources) {
    for (const row of evidence[key] ?? []) {
      for (const part of fragmentRecord(row, PAYLOAD_LIMIT - emptySize)) {
        const recordSize = JSON.stringify(part).length;
        if (size + recordSize + (batch[key]!.length ? 1 : 0) > PAYLOAD_LIMIT) {
          yield JSON.stringify(batch);
          batch = empty();
          size = emptySize;
        }
        const target = batch[key]!;
        size += recordSize + (target.length ? 1 : 0);
        target.push(part);
      }
    }
  }
  // Empty collections still yield one batch, including the authorization state of group chat.
  yield JSON.stringify(batch);
}

interface DigestOptions {
  stateDir: string;
  taskId: string;
  source: DingTalkScheduleSource;
  window: Evidence["window"];
  binding: string;
  read: DwsRead;
  signal: AbortSignal;
  summarize: (payload: string) => Promise<string>;
}

export async function digestDingtalkWindow(options: DigestOptions): Promise<string> {
  const { source, window, signal } = options;
  const scope = digest(JSON.stringify([1, source.profile, source.groupId, window.from, window.until, options.binding]));
  const directory = join(options.stateDir, digest(options.taskId), scope);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const checkpoint: DwsCheckpoint = async (key, load) => {
    const path = join(directory, digest(key) + ".json");
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    signal.throwIfAborted();
    const value = await load();
    await writeFileAtomically(path, JSON.stringify(value));
    return value;
  };

  const evidence = await collectDingtalk(options.read, source, window, signal, checkpoint);
  const sections: string[] = [];
  for (const payload of payloads(evidence)) {
    signal.throwIfAborted();
    const index = sections.length + 1;
    const summary = await checkpoint(`digest:${index}:${digest(payload)}`, async () => {
      const text = (await options.summarize(payload)).trim();
      if (!text) throw new Error("模型没有返回完整的钉钉整理结果");
      return text;
    });
    sections.push(summary);
  }
  signal.throwIfAborted();
  if (sections.length === 1) return sections[0];
  return sections.map((text, i) => `## 分批整理 ${i + 1}/${sections.length}\n\n${text}`).join("\n\n");
}

// Called only after the final marked note is durable, or when the task is deleted.
export function clearDingtalkDigest(stateDir: string, taskId: string): Promise<void> {
  return rm(join(stateDir, digest(taskId)), { recursive: true, force: true });
}
