import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DingTalkConnectorStatus, DingTalkScheduleSource } from "../../../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);
const pathEnv = { ...process.env, PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` };
export const LEGACY_DINGTALK_PROMPT = "使用本机 dws CLI（结合 dingtalk-* 技能）汇总我今天的重点待办、AI 听记摘要与关键群聊结论";

export type DwsRead = (args: string[], signal?: AbortSignal) => Promise<unknown>;
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function successfulPayload(value: unknown): unknown {
  const wrapper = asRecord(value);
  if (wrapper.success === false || wrapper.ok === false || wrapper.error ||
      (wrapper.outcome && wrapper.outcome !== "success")) {
    throw new Error("DWS 返回失败或结果不完整");
  }
  const payload = wrapper.data ?? wrapper.result ?? value;
  const pagination = asRecord(asRecord(wrapper.meta).pagination);
  if (payload && typeof payload === "object" && !Array.isArray(payload) && typeof pagination.next_token === "string") {
    return { ...asRecord(payload), nextPageToken: pagination.next_token };
  }
  return payload;
}

export function createDwsReader(cliPath: string): DwsRead {
  return async (args, signal) => {
    try {
      const { stdout } = await execFileAsync(cliPath, [...args, "--format", "json"], {
        env: pathEnv, signal, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
      });
      return successfulPayload(JSON.parse(stdout));
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException)?.code;
      throw new Error(`DWS「${args.slice(0, 2).join(" ")}」读取失败${code ? `（${code}）` : ""}`);
    }
  };
}

export async function findDws(command: string): Promise<string | null> {
  if (!command || command.startsWith("-")) return null;
  try {
    const { stdout } = await execFileAsync("/usr/bin/which", [command], { env: pathEnv, timeout: 4000 });
    return stdout.trim().split("\n")[0] || null;
  } catch {
    return null;
  }
}

export async function verifyDwsProfile(read: DwsRead, profile: string, signal?: AbortSignal, readonly = false): Promise<void> {
  const [corpId, userId] = profile.split(":");
  const data = asRecord(await read(["auth", "status", "--profile", profile, ...(readonly ? ["--readonly"] : [])], signal));
  if (!corpId || !userId || data.corp_id !== corpId || data.user_id !== userId || data.authenticated !== true ||
      !(data.token_valid === true || (data.token_valid !== false && typeof data.expires_at === "string" && Date.parse(data.expires_at) > Date.now()) ||
        (readonly && data.refresh_token_valid === true))) {
    throw new Error("绑定的钉钉账号未登录或授权已失效，请在 DWS 登录该账号");
  }
}

export async function readDwsProfileChoices(read: DwsRead, requestedProfile?: string, signal?: AbortSignal) {
  const result = asRecord(await read(["profile", "list"], signal));
  const rows = (Array.isArray(result.profiles) ? result.profiles.map(asRecord) : [])
    .filter((row): row is JsonRecord & { profile: string } => typeof row.profile === "string" && row.profile.includes(":"));
  const matches = requestedProfile ? rows.filter((row) => row.profile === requestedProfile)
    : rows.length === 1 ? rows : rows.filter((row) => row.isOrgCurrent === true);
  return {
    profile: matches.length === 1 ? matches[0].profile : null,
    profiles: rows.map((row) => ({
      id: row.profile,
      label: [row.corpName, row.userName].filter((value) => typeof value === "string" && value.trim()).join(" / ") || row.profile,
    })),
  };
}

export async function probeDws(command: string, requestedProfile?: string): Promise<DingTalkConnectorStatus> {
  const [cliPath, skills] = await Promise.all([
    findDws(command),
    readdir(join(homedir(), ".agents", "skills"), { withFileTypes: true }).catch(() => []),
  ]);
  const skillsCount = skills.filter((entry) => entry.isDirectory() && entry.name.startsWith("dingtalk-")).length;
  const state: DingTalkConnectorStatus = { installed: Boolean(cliPath), cliPath, version: null, skillsCount, ready: false, profile: null, profiles: [] };
  if (!cliPath) return state;
  try {
    const { stdout } = await execFileAsync(cliPath, ["--version"], { env: pathEnv, timeout: 4000 });
    state.version = stdout.trim().split("\n")[0] || null;
    if (!state.version) throw new Error("无法读取 DWS 版本");
    const run = createDwsReader(cliPath);
    const read: DwsRead = (args) => run(args, AbortSignal.timeout(5000));
    const choices = await readDwsProfileChoices(read, requestedProfile);
    state.profiles = choices.profiles;
    if (!choices.profile) {
      throw new Error(choices.profiles.length ? "请选择要绑定的钉钉组织账号" : "请先在 DWS 登录");
    }
    await verifyDwsProfile(read, choices.profile, undefined, true);
    return { ...state, ready: true, profile: choices.profile };
  } catch (error) {
    return { ...state, error: error instanceof Error ? error.message : String(error) };
  }
}

function safeText(value: unknown): string {
  return typeof value === "string" ? value.replace(/https?:\/\/[^\s<>"\]]+(?:[?&](?:x-(?:oss|amz)-[^=]+|signature|access_token)=[^\s<>"\]]*)/gi, "[签名链接已省略]") : "";
}

function projectTodo(raw: unknown) {
  const value = asRecord(raw);
  const todo = asRecord(value.todoTask);
  const fields = Object.keys(todo).length ? todo : value;
  return {
    id: fields.taskId ?? fields.id, title: safeText(fields.subject ?? fields.title),
    content: safeText(fields.description ?? fields.content), dueAt: fields.planFinishDate ?? fields.dueTime,
    priority: fields.priority,
  };
}

function projectChat(raw: unknown) {
  const value = asRecord(raw);
  const content = asRecord(value.content);
  const text = asRecord(content.text);
  const sender = safeText(
    value.senderNick ?? value.senderName ?? value.senderDisplayName ?? value.senderStaffId ?? value.senderId
  );
  return {
    id: value.messageId ?? value.msgId,
    time: value.createTime ?? value.sentTime,
    ...(sender ? { sender } : {}),
    text: safeText(value.text ?? text.content ?? content.content ?? value.content),
  };
}

// The digest worker uses this to resume from acknowledged pages and summaries.
export type DwsCheckpoint = <T>(key: string, load: () => Promise<T>) => Promise<T>;
type CollectionWindow = { from: string; until: string };

interface DwsPage<T> {
  rows: T[];
  next: string | null;
}

async function collectPages<T extends { id: unknown }>(options: {
  key: string;
  scope?: string;
  label: string;
  read: (cursor: string) => Promise<unknown>;
  project: (value: unknown) => T;
  checkpoint: DwsCheckpoint;
  signal?: AbortSignal;
  numbered?: boolean;
}): Promise<T[]> {
  const rows: T[] = [];
  const ids = new Set<unknown>();
  const cursors = new Set<string>();
  let cursor: string | null = options.numbered ? "1" : "";
  while (cursor !== null) {
    options.signal?.throwIfAborted();
    const current = cursor;
    if (cursors.has(current)) throw new Error(`${options.label}分页游标重复，已保留原采集进度`);
    cursors.add(current);

    const loadPage = async (): Promise<DwsPage<T>> => {
      const data = asRecord(await options.read(current));
      const items = data[options.key];
      if (!Array.isArray(items) || (Array.isArray(data.failures) && data.failures.length)) {
        throw new Error(`${options.label}返回不完整，已保留原采集进度`);
      }
      let next: string | null = null;
      if (options.numbered && data.hasMore === true) {
        if (items.length === 0 || (data.page != null && String(data.page) !== current)) {
          throw new Error(`${options.label}页码异常，已保留原采集进度`);
        }
        next = String(Number(current) + 1);
      } else if (!(data.complete === true && data.hasMore !== true) &&
          !(options.numbered && data.hasMore === false && data.complete !== false)) {
        const token = data.nextPageToken ?? data.nextToken;
        if (options.numbered || data.hasMore === false || typeof token !== "string" || !token) {
          throw new Error(`${options.label}返回不完整，已保留原采集进度`);
        }
        next = token;
      }
      if (next !== null && cursors.has(next)) throw new Error(`${options.label}分页游标重复，已保留原采集进度`);
      return { rows: items.map(options.project), next };
    };
    // Confirm the bound account can still read this source when resuming. Keep the
    // original page snapshot and its continuation even if the live list has changed.
    const firstPage = cursors.size === 1 ? await loadPage() : undefined;
    const page: DwsPage<T> = await options.checkpoint(`page:${options.key}:${options.scope ?? ""}:${current}`, () =>
      firstPage ? Promise.resolve(firstPage) : loadPage()
    );
    for (const row of page.rows) {
      if (row.id != null && ids.has(row.id)) continue;
      ids.add(row.id);
      rows.push(row);
    }
    cursor = page.next;
  }
  return rows;
}

export async function collectDingtalk(read: DwsRead, source: DingTalkScheduleSource,
    window: CollectionWindow, signal?: AbortSignal, checkpoint: DwsCheckpoint = (_key, load) => load()) {
  // Re-check the actual account even when every data page is already on disk.
  await verifyDwsProfile(read, source.profile, signal);
  const scoped = (args: string[]) => read([...args, "--profile", source.profile], signal);
  const dates = ["--start", window.from, "--end", window.until];
  const pendingTodos = await collectPages({
    key: "todos", label: "待办", numbered: true, checkpoint, signal,
    read: (page) => scoped(["todo", "+get-my-tasks", "--status", "false", "--page", page]),
    project: projectTodo,
  });
  // DWS "all" in single-page mode is a preview; the complete accessible set
  // is the union of mine and shared. Keep their opaque cursors independent.
  const minutes = new Map<string, { id: string; title: string }>();
  for (const scope of ["mine", "shared"]) {
    const entries = await collectPages({
      key: "minutes", scope, label: "听记", checkpoint, signal,
      read: (cursor) => scoped(["minutes", "+search", "--scope", scope, ...dates, ...(cursor ? ["--cursor", cursor] : [])]),
      project: (raw) => {
        const row = asRecord(raw);
        const id = row.taskUuid;
        if (typeof id !== "string" || !id.trim()) throw new Error("听记列表缺少可验证的任务 ID");
        return { id, title: safeText(row.title) };
      },
    });
    for (const entry of entries) if (!minutes.has(entry.id)) minutes.set(entry.id, entry);
  }
  const groupId = source.groupId;
  const groupMessages = groupId ? await collectPages({
    key: "messages", label: "群聊", checkpoint, signal,
    read: (token) => scoped(["chat", "+chat-messages", "--group", groupId, ...dates, "--no-reactions", ...(token ? ["--page-token", token] : [])]),
    project: projectChat,
  }) : null;
  const minuteSummaries = [];
  for (const minute of minutes.values()) {
    signal?.throwIfAborted();
    const summary = await checkpoint(`minute:${minute.id}`, async () => {
      const data = await scoped(["minutes", "get", "summary", "--id", minute.id]);
      const record = asRecord(data);
      const value = typeof data === "string" ? data : record.fullSummary ?? record.summary ?? record.content;
      if (typeof value !== "string") throw new Error("听记返回缺少可验证的摘要");
      return safeText(value);
    });
    minuteSummaries.push({ ...minute, summary });
  }
  return { window, pendingTodos, minuteSummaries, groupMessages };
}
