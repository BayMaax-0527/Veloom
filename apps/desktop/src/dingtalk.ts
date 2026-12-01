import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DingTalkConnectorStatus, DingTalkScheduleSource } from "../../../packages/shared/src/types.js";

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
  return wrapper.data ?? wrapper.result ?? value;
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
    const result = asRecord(await read(["profile", "list"]));
    const profiles = (Array.isArray(result.profiles) ? result.profiles.map(asRecord) : [])
      .filter((row): row is JsonRecord & { profile: string } => typeof row.profile === "string" && row.profile.includes(":"));
    state.profiles = profiles.map((row) => ({
      id: row.profile,
      label: [row.corpName, row.userName].filter((value) => typeof value === "string" && value.trim()).join(" / ") || row.profile,
    }));
    const current = requestedProfile ? profiles.filter((row) => row.profile === requestedProfile)
      : profiles.length === 1 ? profiles : profiles.filter((row) => row.isOrgCurrent === true);
    const selected = current.length === 1 ? current[0] : null;
    if (!selected || typeof selected.profile !== "string") {
      throw new Error(profiles.length ? "请选择要绑定的钉钉组织账号" : "请先在 DWS 登录");
    }
    await verifyDwsProfile(read, selected.profile, undefined, true);
    return { ...state, ready: true, profile: selected.profile };
  } catch (error) {
    return { ...state, error: error instanceof Error ? error.message : String(error) };
  }
}

function completeRows(label: string, payload: unknown, key: string): unknown[] {
  const data = asRecord(payload);
  const rows = data[key];
  if (data.complete !== true || data.hasMore === true || !Array.isArray(rows) ||
      (Array.isArray(data.failures) && data.failures.length > 0)) {
    throw new Error(`${label}返回不完整，已保留原采集进度`);
  }
  return rows;
}

function safeText(value: unknown): string {
  return typeof value === "string" ? value.replace(/https?:\/\/[^\s<>"\]]+(?:[?&](?:x-(?:oss|amz)-[^=]+|signature|access_token)=[^\s<>"\]]*)/gi, "[签名链接已省略]") : "";
}

function projectTodo(raw: unknown): JsonRecord {
  const value = asRecord(raw);
  const todo = asRecord(value.todoTask);
  const fields = Object.keys(todo).length ? todo : value;
  return {
    id: fields.taskId ?? fields.id, title: safeText(fields.subject ?? fields.title),
    content: safeText(fields.description ?? fields.content), dueAt: fields.planFinishDate ?? fields.dueTime,
    priority: fields.priority,
  };
}

function projectChat(raw: unknown): JsonRecord {
  const value = asRecord(raw);
  const content = asRecord(value.content);
  const text = asRecord(content.text);
  return {
    id: value.messageId ?? value.msgId, time: value.createTime ?? value.sentTime,
    text: safeText(value.text ?? text.content ?? content.content ?? value.content),
  };
}

export async function collectDingtalk(read: DwsRead, source: DingTalkScheduleSource,
    window: { from: string; until: string }, signal?: AbortSignal) {
  await verifyDwsProfile(read, source.profile, signal);
  const scoped = (args: string[]) => read([...args, "--profile", source.profile], signal);
  const dates = ["--start", window.from, "--end", window.until];
  // Pending to-dos are a current snapshot. Meeting and message data use the saved time window.
  const [todos, minutes, chats] = await Promise.all([
    scoped(["todo", "+get-my-tasks", "--status", "false", "--all"]).then((value) => completeRows("待办", value, "todos")),
    scoped(["minutes", "+search", "--scope", "all", ...dates, "--page-all"]).then((value) => completeRows("听记", value, "minutes")),
    source.groupId
      ? scoped(["chat", "+chat-messages", "--group", source.groupId, ...dates, "--page-all", "--no-reactions"])
          .then((value) => completeRows("群聊", value, "messages"))
      : Promise.resolve(null),
  ]);
  const minuteSummaries = [];
  const seen = new Set<string>();
  for (const raw of minutes) {
    const row = asRecord(raw);
    const id = row.taskUuid;
    if (typeof id !== "string" || !id.trim()) throw new Error("听记列表缺少可验证的任务 ID");
    if (seen.has(id)) continue;
    seen.add(id);
    const data = await scoped(["minutes", "get", "summary", "--id", id]);
    const record = asRecord(data);
    const summary = typeof data === "string" ? data : record.fullSummary ?? record.summary ?? record.content;
    if (typeof summary !== "string") throw new Error("听记返回缺少可验证的摘要");
    minuteSummaries.push({ id, title: safeText(row.title), summary: safeText(summary) });
  }
  return {
    window, pendingTodos: todos.map(projectTodo), minuteSummaries,
    groupMessages: chats?.map(projectChat) ?? null,
  };
}
