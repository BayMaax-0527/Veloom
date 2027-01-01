import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { isMissingFile, readEditableText, resolveProjectPath } from "./ProjectFiles.js";
import { writeStateJson } from "./StateFiles.js";
import { sharedLogger } from "./StructuredLogger.js";
import type { ActiveCanvasState, CanvasDraftRecord } from "./Types.js";
import { pathsEqual } from "./WinFsHelpers.js";

export function projectCanvasFile(dataDir: string, projectRoot: string): string {
  const key = createHash("sha256").update(projectRoot).digest("hex");
  return join(dataDir, "canvas", `${key}.json`);
}

export async function readActiveCanvas(filePath: string | undefined): Promise<ActiveCanvasState | null> {
  if (!filePath) return null;
  try {
    const snapshot = JSON.parse(await readFile(filePath, "utf8")) as {
      activeCanvas?: ActiveCanvasState | null;
    };
    return snapshot.activeCanvas ?? null;
  } catch (error) {
    if (isMissingFile(error)) return null;
    throw error;
  }
}

export async function readCanvasDrafts(dir: string, legacyFile?: string): Promise<CanvasDraftRecord[]> {
  const drafts = new Map<string, CanvasDraftRecord>();
  if (legacyFile) {
    try {
      const legacy: unknown = JSON.parse(await readFile(legacyFile, "utf8"));
      if (Array.isArray(legacy)) {
        for (const item of legacy as CanvasDraftRecord[]) drafts.set(item.draftId, item);
      }
    } catch (error) {
      if (!isMissingFile(error) && !(error instanceof SyntaxError)) throw error;
      if (error instanceof SyntaxError)
        sharedLogger.error("canvas-state", "旧草稿文件格式有误，原文件已保留");
    }
  }
  const entries = await readdir(dir).catch((error: unknown) => {
    if (isMissingFile(error)) return [];
    throw error;
  });
  await Promise.all(
    entries
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => {
        try {
          const parsed = JSON.parse(
            await readFile(join(dir, name), "utf8")
          ) as Partial<CanvasDraftRecord> | null;
          if (parsed && typeof parsed.draftId === "string" && typeof parsed.createdAt === "string") {
            drafts.set(parsed.draftId, parsed as CanvasDraftRecord);
          } else {
            sharedLogger.warn("canvas-state", `跳过结构无效的草稿文件：${name}`);
          }
        } catch (error) {
          if (!isMissingFile(error)) {
            sharedLogger.warn("canvas-state", `跳过损坏的草稿文件 ${name}`, { error });
          }
        }
      })
  );
  return [...drafts.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function canvasDraftPath(dir: string, draftId: string): string {
  return join(dir, `${createHash("sha256").update(draftId).digest("hex")}.json`);
}

export async function writeCanvasDraft(dir: string, draft: CanvasDraftRecord): Promise<void> {
  await writeStateJson(canvasDraftPath(dir, draft.draftId), draft);
}

export async function makeCanvasDraft(params: {
  projectRoot: string;
  canvas: ActiveCanvasState | null;
  filePath?: string;
  targetId?: string;
  originalText?: string;
  replacement: string;
  rationale: string;
  kind?: CanvasDraftRecord["kind"];
}): Promise<CanvasDraftRecord> {
  const { projectRoot, canvas } = params;
  const target = params.filePath || canvas?.filePath || params.targetId;
  if (!target) throw new Error("没有可修订的工作台文件，请指定项目内文件");
  const filePath = await resolveProjectPath(projectRoot, target);
  const active = canvas && pathsEqual(canvas.filePath, filePath) ? canvas : null;
  const baseRevision = active?.revision ?? (await readEditableText(filePath)).revision;
  return {
    draftId: `draft-${randomUUID()}`,
    targetId: active?.targetId || relative(resolve(projectRoot), filePath),
    filePath,
    kind: params.kind,
    originalText: params.originalText ?? (params.kind === "mindmap" ? "" : (active?.selectedText ?? "")),
    replacement: params.replacement,
    rationale: params.rationale,
    status: "pending",
    createdAt: new Date().toISOString(),
    baseRevision,
    projectRoot,
  };
}
