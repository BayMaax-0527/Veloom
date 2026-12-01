import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { isExistingFile, isMissingFile, resolveProjectPath } from "../../shared/src/project-files.js";
import { writeFileAtomically } from "../../shared/src/state-files.js";
import type { LoomNoteMeta, LoomOverview, LoomSearchHit, LoomTodoItem } from "../../shared/src/types.js";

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

function parseNoteFrontmatter(raw: string, fallbackTitle: string): {
  title: string;
  tags: string[];
  summary: string;
  updatedAt: string;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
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
  const body = match[2] ?? "";
  const titleMatch = /^title:\s*(.+)$/m.exec(fm);
  const summaryMatch = /^summary:\s*(.+)$/m.exec(fm);
  const updatedMatch = /^updatedAt:\s*(.+)$/m.exec(fm);
  const tagsMatch = /^tags:\s*\[([^\]]*)\]/m.exec(fm);

  const clean = (s?: string) => (s ?? "").trim().replace(/^["']|["']$/g, "");
  const tags = tagsMatch
    ? tagsMatch[1]
        .split(",")
        .map((t) => clean(t))
        .filter(Boolean)
    : [];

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
      const excerpt =
        meta.summary ||
        meta.body
          .replace(/^#.*$/gm, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
      notes.push({
        slug,
        title: meta.title,
        tags: meta.tags,
        summary: excerpt,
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

export async function rebuildLoomIndex(rawLoomDir?: string | null): Promise<string> {
  const dir = resolveLoomDir(rawLoomDir);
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
      const [content, info] = await Promise.all([readFile(safePath, "utf8"), stat(safePath)]);
      return { path: p, content, updatedAt: info.mtime.toISOString(), chars: content.length };
    } catch {
      return { path: p, content: "", updatedAt: null, chars: 0 };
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

export async function readLoomFile(rawLoomDir: string, relativePath: string): Promise<{ path: string; content: string }> {
  const dir = resolveLoomDir(rawLoomDir);
  const safePath = await assertInsideLoom(dir, relativePath);
  const content = await readFile(safePath, "utf8");
  return { path: safePath, content };
}

export async function writeLoomFile(rawLoomDir: string, relativePath: string, content: string): Promise<void> {
  const dir = await ensureLoomInitialized(rawLoomDir);
  const safePath = await assertInsideLoom(dir, relativePath, true);
  await writeFileAtomically(safePath, content);
  if (relative(dir, safePath).startsWith(`notes${sep}`)) {
    await rebuildLoomIndex(dir);
  }
}

export async function upsertLoomNote(
  rawLoomDir: string,
  input: { slug?: string; title: string; tags?: string[]; summary?: string; content: string }
): Promise<LoomNoteMeta> {
  const dir = await ensureLoomInitialized(rawLoomDir);
  const slug = sanitizeSlug(input.slug || input.title);
  const fileName = `${slug}.md`;
  const relPath = `notes/${fileName}`;
  const fullPath = await assertInsideLoom(dir, relPath, true);
  const today = new Date().toISOString().slice(0, 10);
  const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
  const summary =
    (input.summary ?? "").trim() ||
    input.content
      .replace(/^#.*$/gm, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);

  const trimmedBody = input.content.trim();
  const hasFrontmatter = /^---\r?\n[\s\S]*?\r?\n---/.test(trimmedBody);
  const finalContent = hasFrontmatter
    ? `${trimmedBody}\n`
    : [
        "---",
        `title: ${input.title.trim()}`,
        `tags: [${tags.join(", ")}]`,
        `summary: ${summary}`,
        `updatedAt: ${today}`,
        "---",
        "",
        trimmedBody.startsWith("#") ? trimmedBody : `# ${input.title.trim()}\n\n${trimmedBody}`,
        "",
      ].join("\n");

  await writeFileAtomically(fullPath, finalContent);
  await rebuildLoomIndex(dir);
  const info = await stat(fullPath);

  return {
    slug,
    title: input.title.trim(),
    tags,
    summary,
    path: fullPath,
    relativePath: relPath,
    updatedAt: today,
    size: info.size,
  };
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
  await remove(safePath);
  await rebuildLoomIndex(dir);
}

export async function updateLoomSummary(rawLoomDir: string, content: string): Promise<string> {
  const dir = await ensureLoomInitialized(rawLoomDir);
  const summaryPath = await assertInsideLoom(dir, "SUMMARY.md", true);
  await writeFileAtomically(summaryPath, content.endsWith("\n") ? content : `${content}\n`);
  return summaryPath;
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
