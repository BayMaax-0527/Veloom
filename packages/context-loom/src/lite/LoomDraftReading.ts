import { z } from "zod";
import { check } from "../core/Contracts.js";
import { byRef } from "./LoomDecisions.js";
import {
  decodePrepareStepRaw,
  type PrepareWorkContext,
  prepareWorkSignature,
} from "./LoomPrepareSignatures.js";
import { ReadingCoverage } from "./LoomReading.js";
import { compileSignatureRequest } from "./LoomSignature.js";
import type { LiteIO, Original } from "./LoomWork.js";

const position = z.number().int().nonnegative();
const page = z.object({ offset: position, length: position, next: position.nullish() });

function derivePrepareContext(
  ctxOrInstruction: PrepareWorkContext | string,
  files: Record<string, unknown>,
  body: { files: Record<string, unknown>; [key: string]: unknown }
): { ctx: PrepareWorkContext; extraInstruction?: string } {
  const fileValues = Object.values(files);
  const allFilesComplete = !fileValues.some((file) => {
    const bounds = page.safeParse(file).data;
    return bounds?.next != null;
  });
  const hasWorkbookFiles = fileValues.some((file) =>
    Boolean(file && typeof file === "object" && "sheets" in file && (file as { sheets?: unknown }).sheets)
  );
  const hasTextFiles = fileValues.some((file) =>
    Boolean(file && typeof file === "object" && !("sheets" in file && (file as { sheets?: unknown }).sheets))
  );
  if (typeof ctxOrInstruction !== "string") {
    return {
      ctx: {
        ...ctxOrInstruction,
        hasTextFiles: ctxOrInstruction.hasTextFiles || hasTextFiles,
        hasWorkbookFiles: ctxOrInstruction.hasWorkbookFiles || hasWorkbookFiles,
        allFilesComplete,
      },
    };
  }
  const rawFacets = Array.isArray(body.neededFacets)
    ? body.neededFacets.filter((v): v is string => typeof v === "string")
    : [];
  const rawTargets = Array.isArray(body.replyTargets) ? body.replyTargets : [];
  return {
    ctx: {
      neededFacets: new Set(rawFacets),
      hasTextFiles,
      hasWorkbookFiles,
      hasReplyTargets: rawTargets.length > 0,
      hasPrevious: Boolean(body.previous),
      hasRuleBudgetGap: Boolean(body.ruleBudgetGap),
      allFilesComplete,
    },
    extraInstruction: ctxOrInstruction.trim() || undefined,
  };
}

export async function askDraft(
  io: LiteIO,
  ctxOrInstruction: PrepareWorkContext | string,
  body: { files: Record<string, unknown>; [key: string]: unknown },
  originals: Original[],
  extraInstruction?: string
) {
  const files = { ...body.files };
  const coverage = new ReadingCoverage();
  for (const [id, file] of Object.entries(files)) {
    const bounds = page.safeParse(file).data;
    if (bounds) coverage.add(id, bounds.offset, bounds.next ?? bounds.length);
  }
  let readingNote: string | undefined;
  for (;;) {
    io.signal?.throwIfAborted();
    const derived = derivePrepareContext(ctxOrInstruction, files, body);
    const combinedExtra = [derived.extraInstruction, extraInstruction?.trim()].filter(Boolean).join("\n");
    const compiled = compileSignatureRequest(
      io,
      prepareWorkSignature,
      derived.ctx,
      {
        ...body,
        files,
        readingNote,
        remainingCalls: io.remainingCalls?.(),
      },
      combinedExtra ? { extraInstruction: combinedExtra } : {}
    );
    const rawText = await io.infer(compiled.request);
    io.signal?.throwIfAborted();
    const decoded = decodePrepareStepRaw(rawText);
    if (decoded.kind === "card") return decoded.rawCard;
    const more = decoded.request;
    check(io.readFile && (io.remainingCalls?.() ?? Infinity) > 0, "文件续读预算不足");
    let advanced = false;
    for (const { id, offset } of more.readMore) {
      const o = byRef(originals, "O", id);
      check(o.active && o.category === "workspace" && Object.hasOwn(files, id), "文件不在本次起草范围");
      const current = page.parse(files[id]);
      check(offset < current.length, "续读位置超出文件");
      const start = offset;
      if (coverage.next(id, offset) !== offset) continue;
      const raw = await io.readFile(o.original_id, start);
      io.signal?.throwIfAborted();
      const bounds = page.parse(raw);
      check(
        (bounds.offset === start || bounds.offset === start - 1) && bounds.length === current.length,
        "文件版本或续读位置已变化"
      );
      check(coverage.add(id, start, bounds.next ?? bounds.length), "文件续读未前进");
      const file = raw as Record<string, unknown>;
      files[id] = {
        ...file,
        fileRef: id,
        allowedIntent: file.sheets
          ? ["move_detail", "update_cells", "append_detail_row"]
          : ["replace_text", "replace_hunks"],
      };
      advanced = true;
    }
    check(advanced, "文件续读未前进");
    readingNote = more.readingNote;
  }
}
