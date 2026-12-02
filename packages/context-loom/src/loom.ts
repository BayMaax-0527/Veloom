import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { createTextFile, isExistingFile, isMissingFile, readEditableText, resolveProjectPath, saveEditableText } from "../../shared/src/project-files.js";
import { writeFileAtomically } from "../../shared/src/state-files.js";
import type { LoomNoteFields, LoomNoteMeta, LoomNoteMetadataUpdate, LoomNoteWriteInput, LoomOverview, LoomSearchHit, LoomTodoItem } from "../../shared/src/types.js";

export const DEFAULT_LOOM_DIR = "~/Documents/VeloomLoom";

const STARTER_SUMMARY = `# 个人脉络总纲（L3）

> 本文件由你与 AI 共同维护，建议保持在 1–2 页以内。开启「脉络」插件后，跨引擎会话会自动携带本总纲作为先验背景。

## 当前主线与职责
- （可在此写下你当前最重要的 2–3 条工作主线或角色定位）

## 决策原则与工作风格
- 重事实与可验证结论，先给结论再展开细节
- 偏好克制、清晰、可落地的表达，避免空泛套话

## 沟通分寸与协作偏好
- （可记录你的沟通风格、对外口径或常见禁忌）
`;

const STARTER_NOTE_SLUG = "work-preferences";
const STARTER_NOTE = `---
title: 工作习惯与表达偏好
tags: [偏好, 口径]
summary: 记录你的写作风格、汇报结构、输出格式偏好与常见雷区。
updatedAt: ${new Date().toISOString().slice(0, 10)}
---

# 工作习惯与表达偏好

- 回复优先结论先行，结构清晰，避免冗余铺垫。
- 涉及文档修订或数据修改时，先给对比方案，确认后再落盘。
- （你可以随时直接编辑这份 Markdown，或在对话中让 AI 帮你归并补充。）
`;

export function resolveLoomDir(rawPath?: string | null): string {
  const trimmed = (rawPath || DEFAULT_LOOM_DIR).trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

function assertInsideLoom(dir: string, targetPath: string, allowMissing = false): Promise<string> {
  return resolveProjectPath(dir, targetPath, allowMissing);
}

export function sanitizeSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || `note-${Date.now().toString(36)}`;
}

const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function excerpt(body: string): string {
  return body.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

function parseNoteFrontmatter(raw: string, fallbackTitle: string): {
  title: string;
  tags: string[];
  summary: string;
  updatedAt: string;
  body: string;
} {
  const match = frontmatter.exec(raw);
  if (!match) {
    const firstHeading = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim();
    const firstPara = raw
      .replace(/^#.*$/gm, "")
      .trim()
      .split(/\n{2,}/)[0]
      ?.replace(/\s+/g, " ")
      .slice(0, 120);
    return {
      title: firstHeading || fallbackTitle,
      tags: [],
      summary: firstPara || "",
      updatedAt: "",
      body: raw,
    };
  }
  const fm = match[1];
  const body = raw.slice(match[0].length);
  const titleMatch = /^title:[ \t]*(.*)$/m.exec(fm);
  const summaryMatch = /^summary:[ \t]*(.*)$/m.exec(fm);
  const updatedMatch = /^updatedAt:[ \t]*(.*)$/m.exec(fm);
  const tagsMatch = /^tags:[ \t]*(\[[^\r\n]*\])[ \t]*$/m.exec(fm);

  const clean = (s?: string) => {
    const value = (s ?? "").trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try { return String(JSON.parse(value)); } catch { /* an existing YAML scalar */ }
    }
    return value.replace(/^["']|["']$/g, "");
  };
  let tags: string[] = [];
  if (tagsMatch) {
    try {
      const parsed: unknown = JSON.parse(tagsMatch[1]);
      if (Array.isArray(parsed) && parsed.every((tag) => typeof tag === "string")) tags = parsed;
      else tags = tagsMatch[1].slice(1, -1).split(",").map(clean).filter(Boolean);
    } catch {
      tags = tagsMatch[1].slice(1, -1).split(",").map(clean).filter(Boolean);
    }
  }

  return {
    title: clean(titleMatch?.[1]) || fallbackTitle,
    tags,
    summary: clean(summaryMatch?.[1]) || "",
    updatedAt: clean(updatedMatch?.[1]) || "",
    body,
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

async function seedFile(path: string, content: string): Promise<void> {
  try {
    await writeFile(path, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (!isExistingFile(error)) throw error;
  }
}

export async function ensureLoomInitialized(rawLoomDir?: string | null): Promise<string> {
  const dir = resolveLoomDir(rawLoomDir);
  await mkdir(dir, { recursive: true });
  const [notesDir, summaryPath, indexPath] = await Promise.all([
    assertInsideLoom(dir, "notes", true),
    assertInsideLoom(dir, "SUMMARY.md", true),
    assertInsideLoom(dir, "INDEX.md", true),
  ]);
  const [hadSummary, hadIndex] = await Promise.all([fileExists(summaryPath), fileExists(indexPath)]);
  let createdNotesDir = false;
  try {
    await mkdir(notesDir);
    createdNotesDir = true;
  } catch (error) {
    if (!isExistingFile(error)) throw error;
  }

  if (createdNotesDir && !hadSummary && !hadIndex) {
    await seedFile(join(notesDir, `${STARTER_NOTE_SLUG}.md`), STARTER_NOTE);
  }
  if (!hadSummary) await seedFile(summaryPath, STARTER_SUMMARY);
  if (!hadIndex) await rebuildLoomIndex(dir);
  return dir;
}

export async function listLoomNotes(rawLoomDir?: string | null): Promise<LoomNoteMeta[]> {
  const dir = resolveLoomDir(rawLoomDir);
  let notesDir: string;
  let entries;
  try {
    notesDir = await assertInsideLoom(dir, "notes");
    entries = await readdir(notesDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }

  const notes: LoomNoteMeta[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const fullPath = join(notesDir, entry.name);
    try {
      const [raw, info] = await Promise.all([readFile(fullPath, "utf8"), stat(fullPath)]);
      const slug = entry.name.replace(/\.md$/i, "");
      const meta = parseNoteFrontmatter(raw, slug);
      notes.push({
        slug,
        title: meta.title,
        tags: meta.tags,
        summary: meta.summary || excerpt(meta.body),
        path: fullPath,
        relativePath: `notes/${entry.name}`,
        updatedAt: meta.updatedAt || info.mtime.toISOString().slice(0, 10),
        size: info.size,
      });
    } catch {
      // skip unreadable note
    }
  }
  return notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title));
}

// The desktop host and ACP MCP servers run in separate processes. SQLite releases
// this advisory writer lock on process exit, including after an interrupted write.
const lockFilename = ".veloom-write-lock.sqlite";

async function withLoomWrite<T>(dir: string, write: () => Promise<T>): Promise<T> {
  const lock = new DatabaseSync(await assertInsideLoom(dir, lockFilename, true));
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw error;
        await delay(20);
      }
    }
    return await write();
  } finally {
    lock.close();
  }
}

export async function rebuildLoomIndex(rawLoomDir?: string | null): Promise<string> {
  const dir = resolveLoomDir(rawLoomDir);
  return withLoomWrite(dir, () => writeLoomIndex(dir));
}

async function writeLoomIndex(dir: string): Promise<string> {
  const notes = await listLoomNotes(dir);
  const lines: string[] = [
    "# 脉络索引（L2）",
    "",
    `> 共收录 **${notes.length}** 份专题脉络（最后同步：${new Date().toISOString().slice(0, 16).replace("T", " ")}）。AI 优先查阅本索引定位专题，再按需读取 1–3 份对应 \`notes/*.md\`。`,
    "",
    "| 专题 | 标签 | 摘要 | 文件 | 更新日期 |",
    "| :--- | :--- | :--- | :--- | :--- |",
  ];

  for (const note of notes) {
    const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    const tagStr = note.tags.length > 0 ? note.tags.map((t) => `\`${esc(t)}\``).join(" ") : "—";
    lines.push(
      `| ${esc(note.title)} | ${tagStr} | ${esc(note.summary || "—")} | \`${note.relativePath}\` | ${note.updatedAt} |`
    );
  }

  const content = `${lines.join("\n")}\n`;
  const indexPath = await assertInsideLoom(dir, "INDEX.md", true);
  await writeFileAtomically(indexPath, content);
  return content;
}

export async function readLoomOverview(rawLoomDir?: string | null): Promise<LoomOverview> {
  const dir = resolveLoomDir(rawLoomDir);
  const summaryPath = join(dir, "SUMMARY.md");
  const indexPath = join(dir, "INDEX.md");
  const readSafe = async (p: string) => {
    try {
      const safePath = await assertInsideLoom(dir, p);
      const [{ content, revision }, info] = await Promise.all([readEditableText(safePath, Infinity), stat(safePath)]);
      return { path: p, content, revision, updatedAt: info.mtime.toISOString(), chars: content.length };
    } catch {
      return { path: p, content: "", revision: null, updatedAt: null, chars: 0 };
    }
  };

  const [summary, index, notes] = await Promise.all([
    readSafe(summaryPath),
    readSafe(indexPath),
    listLoomNotes(dir),
  ]);

  return {
    dir,
    initialized: summary.updatedAt !== null || index.updatedAt !== null,
    summary,
    index,
    notes,
  };
}

export async function readLoomFile(rawLoomDir: string, relativePath: string) {
  const dir = resolveLoomDir(rawLoomDir);
  const path = await assertInsideLoom(dir, relativePath);
  const { content, revision } = await readEditableText(path, Infinity);
  return { path, content, revision };
}

export async function writeLoomFile(rawLoomDir: string, relativePath: string, content: string, expectedRevision: string): Promise<string> {
  const dir = await ensureLoomInitialized(rawLoomDir);
  const path = await assertInsideLoom(dir, relativePath);
  if (path === join(dir, lockFilename)) throw new Error("这是脉络内部文件");
  return withLoomWrite(dir, async () => {
    const revision = await saveEditableText(dir, path, content, expectedRevision, Infinity);
    if (relative(dir, path).startsWith(`notes${sep}`)) await writeLoomIndex(dir);
    return revision;
  });
}

function noteFields(raw: string, slug: string): LoomNoteFields {
  const meta = parseNoteFrontmatter(raw, slug);
  return { title: meta.title, tags: meta.tags, summary: meta.summary || excerpt(meta.body) };
}

// Only replace the managed keys. Keep the author's other frontmatter, line
// endings and Markdown body intact, including for notes created outside Veloom.
function patchHeader(raw: string, fields: Partial<LoomNoteFields>): string {
  const existing = frontmatter.exec(raw);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  let header = existing?.[1] ?? "";
  const simpleText = /^[\p{L}\p{N} _.-]+$/u;
  const keys = ["title", "tags", "summary", "updatedAt"] as const;
  for (const key of keys) {
    const value = key === "updatedAt" ? new Date().toISOString().slice(0, 10) : fields[key];
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    if (values.some((field) => /[\r\n]/.test(field))) throw new Error("专题元信息必须使用单行文本");
    let text: string;
    if (Array.isArray(value)) {
      const tags = value.map((tag) => tag.trim()).filter(Boolean);
      text = tags.every((tag) => simpleText.test(tag)) ? `[${tags.join(", ")}]` : JSON.stringify(tags);
    } else {
      text = simpleText.test(value) ? value : JSON.stringify(value);
    }
    const line = `${key}: ${text}`;
    const pattern = new RegExp(`^${key}:[^\\r\\n]*(?:\\r?\\n(?:[ \\t]+|-[ \\t]+)[^\\r\\n]*)*`, "m");
    if (pattern.test(header)) header = header.replace(pattern, () => line);
    else header += (header ? eol : "") + line;
  }
  const body = existing ? raw.slice(existing[0].length) : eol + raw;
  return `---${eol}${header}${eol}---${eol}${body}`;
}

function renderNewNote(input: LoomNoteWriteInput): string {
  const body = input.content.trim();
  if (frontmatter.test(body)) return body + "\n";
  const title = input.title.trim();
  const withHeading = body.startsWith("#") ? body : `# ${title}\n\n${body}`;
  return patchHeader(withHeading + "\n", {
    title, tags: input.tags ?? [], summary: input.summary?.trim() || excerpt(body),
  });
}

function mergeNote(raw: string, slug: string, input: LoomNoteWriteInput): string {
  const previous = parseNoteFrontmatter(raw, slug);
  const supplied = parseNoteFrontmatter(input.content.trim(), slug);
  const fields: Partial<LoomNoteFields> = {};
  if (input.mode === "replace") {
    if (frontmatter.test(input.content.trim())) return input.content.trim() + "\n";
    const header = frontmatter.exec(raw)?.[0] ?? "";
    return patchHeader(header + (header ? "\n" : "") + input.content.trim() + "\n", {
      title: input.title.trim(), tags: input.tags ?? previous.tags, summary: input.summary ?? previous.summary,
    });
  }
  if (!frontmatter.test(raw)) Object.assign(fields, noteFields(raw, slug));
  const incomingTags = input.tags ?? supplied.tags;
  if (incomingTags.some((tag) => !previous.tags.includes(tag))) {
    fields.tags = [...new Set([...previous.tags, ...incomingTags])];
  }
  if (!previous.summary && input.summary) fields.summary = input.summary;
  const currentBody = previous.body.trim().replace(/\r\n/g, "\n");
  let delta = supplied.body.trim().replace(/\r\n/g, "\n");
  if (delta.startsWith(currentBody + "\n")) delta = delta.slice(currentBody.length).trimStart();
  const alreadyAdded = (`\n\n${currentBody}\n\n`).includes(`\n\n${delta}\n\n`);
  if ((!delta || alreadyAdded) && Object.keys(fields).length === 0) return raw;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  let content = raw;
  if (delta && !alreadyAdded) {
    if (!content.endsWith(eol)) content += eol;
    if (!content.endsWith(eol + eol)) content += eol;
    content += delta.replace(/\n/g, eol) + eol;
  }
  return patchHeader(content, fields);
}

export async function upsertLoomNote(rawLoomDir: string, input: LoomNoteWriteInput): Promise<LoomNoteMeta> {
  const dir = await ensureLoomInitialized(rawLoomDir);
  const mode = input.mode ?? "append";
  if (!["append", "create", "replace"].includes(mode)) throw new Error("未知的专题更新方式");
  if (mode === "replace" && !input.expectedRevision) throw new Error("替换专题前请先读取全文与版本");
  return withLoomWrite(dir, async () => {
    // User-authored Markdown can have a filename that differs from a Veloom-generated slug.
    const requested = (input.slug || input.title).trim();
    let slug = sanitizeSlug(requested);
    if (requested !== slug && !/[\/\\\0]/.test(requested)) {
      const filenames = await readdir(await assertInsideLoom(dir, "notes"));
      if (filenames.includes(`${requested}.md`)) slug = requested;
    }
    const relativePath = `notes/${slug}.md`;
    const path = await assertInsideLoom(dir, relativePath, true);
    const previous = await readEditableText(path, Infinity).catch((error: unknown) => {
      if (isMissingFile(error)) return null;
      throw error;
    });
    if (mode === "create" && previous) throw new Error("同名专题已存在，请使用其他名称");
    if (input.expectedRevision && previous?.revision !== input.expectedRevision) {
      throw new Error("专题已变更，请重新读取后再保存");
    }
    const content = previous ? mergeNote(previous.content, slug, input) : renderNewNote(input);
    if (previous) await saveEditableText(dir, path, content, previous.revision, Infinity);
    else await createTextFile(path, content, Infinity);
    await writeLoomIndex(dir);
    const info = await stat(path);
    const parsed = parseNoteFrontmatter(content, slug);
    return { slug, ...noteFields(content, slug), relativePath, path, updatedAt: parsed.updatedAt || info.mtime.toISOString().slice(0, 10), size: info.size };
  });
}

export async function updateLoomNoteMetadata(rawLoomDir: string, input: LoomNoteMetadataUpdate) {
  const dir = await ensureLoomInitialized(rawLoomDir);
  const slug = input.slug;
  if (!slug || /[\/\\\0]/.test(slug)) throw new Error("无效的专题文件名");
  const path = await assertInsideLoom(dir, `notes/${slug}.md`);
  return withLoomWrite(dir, async () => {
    const current = await readEditableText(path, Infinity);
    const fields = noteFields(current.content, slug);
    const changes = input.changes;
    if (changes.title !== undefined && !changes.title.trim()) throw new Error("专题标题不能为空");
    for (const key of ["title", "tags", "summary"] as const) {
      if (changes[key] === undefined) continue;
      const actual = JSON.stringify(fields[key]);
      if (actual !== JSON.stringify(input.base[key]) && actual !== JSON.stringify(changes[key])) {
        throw new Error("专题元信息已变更，请重新打开元信息后再保存");
      }
    }
    const content = patchHeader(current.content, frontmatter.test(current.content) ? changes : { ...fields, ...changes });
    const revision = await saveEditableText(dir, path, content, current.revision, Infinity);
    await writeLoomIndex(dir);
    return { path, content, revision };
  });
}

export async function deleteLoomNote(rawLoomDir: string, slugOrRelPath: string, remove: (path: string) => Promise<void>): Promise<void> {
  const dir = resolveLoomDir(rawLoomDir);
  const relPath = slugOrRelPath.startsWith("notes/")
    ? slugOrRelPath
    : `notes/${sanitizeSlug(slugOrRelPath)}.md`;
  const safePath = await assertInsideLoom(dir, relPath);
  if (!relative(dir, safePath).startsWith(`notes${sep}`)) {
    throw new Error("仅允许删除 notes/ 目录下的专题脉络");
  }
  await withLoomWrite(dir, async () => {
    await remove(safePath);
    await writeLoomIndex(dir);
  });
}

export async function updateLoomSummary(rawLoomDir: string, content: string, expectedRevision: string): Promise<string> {
  const dir = resolveLoomDir(rawLoomDir);
  await writeLoomFile(dir, "SUMMARY.md", content.endsWith("\n") ? content : `${content}\n`, expectedRevision);
  return join(dir, "SUMMARY.md");
}

export async function searchLoomNotes(rawLoomDir: string, query: string, limit = 6): Promise<LoomSearchHit[]> {
  const dir = resolveLoomDir(rawLoomDir);
  const keywords = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (keywords.length === 0) return [];

  const notes = await listLoomNotes(dir);
  const scored: Array<{ score: number; hit: LoomSearchHit }> = [];

  for (const note of notes) {
    let raw = "";
    try {
      raw = await readFile(note.path, "utf8");
    } catch {
      continue;
    }
    const hayTitle = note.title.toLowerCase();
    const hayTags = note.tags.join(" ").toLowerCase();
    const hayBody = raw.toLowerCase();
    let score = 0;

    for (const kw of keywords) {
      if (hayTitle.includes(kw)) score += 6;
      if (hayTags.includes(kw)) score += 4;
      if (hayBody.includes(kw)) score += 2;
    }
    if (score === 0) continue;

    const firstMatchIdx = hayBody.indexOf(keywords[0]);
    const snippetStart = firstMatchIdx >= 0 ? Math.max(0, firstMatchIdx - 40) : 0;
    const snippet = raw
      .slice(snippetStart, snippetStart + 200)
      .replace(/\s+/g, " ")
      .trim();

    scored.push({
      score,
      hit: {
        slug: note.slug,
        title: note.title,
        relativePath: note.relativePath,
        tags: note.tags,
        updatedAt: note.updatedAt,
        snippet,
      },
    });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.hit);
}

export async function scanLoomTodos(rawLoomDir?: string | null): Promise<LoomTodoItem[]> {
  const dir = resolveLoomDir(rawLoomDir);
  const items: LoomTodoItem[] = [];
  const targets: Array<{ relativePath: string; title: string }> = [
    { relativePath: "SUMMARY.md", title: "L3 总纲" },
  ];
  const notes = await listLoomNotes(dir);
  for (const n of notes) {
    targets.push({ relativePath: n.relativePath, title: n.title || n.slug });
  }
  for (const target of targets) {
    let content = "";
    try {
      content = (await readLoomFile(dir, target.relativePath)).content;
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);
    let inFence = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const match = /^\s*(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.+)$/.exec(line);
      if (!match) continue;
      const done = match[1].toLowerCase() === "x";
      const text = match[2].trim();
      if (!text) continue;
      items.push({
        id: `${target.relativePath}:${i + 1}`,
        text,
        done,
        relativePath: target.relativePath,
        noteTitle: target.title,
        lineNumber: i + 1,
      });
    }
  }
  return items;
}

export async function getLoomContextInjection(rawLoomDir?: string | null): Promise<string | null> {
  const dir = resolveLoomDir(rawLoomDir);
  try {
    const raw = (await readLoomFile(dir, "SUMMARY.md")).content.trim();
    if (!raw) return null;
    const truncated = raw.length > 3200 ? `${raw.slice(0, 3200)}\n…（已截断，完整内容请调用 veloom_loom_read_summary）` : raw;
    return [
      "<veloom_context_loom>",
      `用户已开启「脉络」个人记忆库（目录：${basename(dir)}）。以下是 L3 个人脉络总纲，请在回答与决策时自然遵循其中偏好；如需更多具体事实或历史背景，可调用 MCP 工具 veloom_loom_read_summary / veloom_loom_search / veloom_loom_read_note 按需查阅：`,
      "",
      truncated,
      "</veloom_context_loom>",
    ].join("\n");
  } catch {
    return null;
  }
}
