import { z } from "zod";
import { check } from "../core/Contracts.js";
import { byRef } from "./LoomDecisions.js";
import { ReadingCoverage } from "./LoomReading.js";
import { ask, type LiteIO, type Original } from "./LoomWork.js";

const position = z.number().int().nonnegative();
const page = z.object({ offset: position, length: position, next: position.nullish() });
const request = z.object({
  readMore: z.array(z.object({ id: z.string(), offset: position })).min(1),
  readingNote: z.string().max(2400).optional(),
});
const readInstruction =
  "文件预览可按疑点定向续读。仅在需要时返回 {readMore:[{id:'O1',offset:起始位置}],readingNote?:本轮要保留的引文和疑点}，编号限 files 内的文件。文本位置为 UTF-16，工作簿为跨表的全局行序，均从 0 开始。length 是总长度，next 是续读起点。按证据和预算决定何时结束，不能把缺失片段当作已核实。";

export async function askDraft(
  io: LiteIO,
  instruction: string,
  body: { files: Record<string, unknown>; [key: string]: unknown },
  originals: Original[]
) {
  const files = { ...body.files };
  const coverage = new ReadingCoverage();
  for (const [id, file] of Object.entries(files)) {
    const bounds = page.safeParse(file).data;
    if (bounds) coverage.add(id, bounds.offset, bounds.next ?? bounds.length);
  }
  let readingNote: string | undefined;
  for (;;) {
    const result = await ask(io, "S3", instruction + readInstruction, {
      ...body,
      files,
      readingNote,
      remainingCalls: io.remainingCalls?.(),
    });
    const more = request.safeParse(result).data;
    if (!more) return result;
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
