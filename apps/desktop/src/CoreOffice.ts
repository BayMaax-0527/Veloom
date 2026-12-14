import { Worker } from "node:worker_threads";
import { extname } from "node:path";

export const officeTypes = /\.(?:docx|xlsx|pptx|pdf)$/i;
export const maxOfficeBytes = 8 * 1024 * 1024;
export const officeStamp = "office-v1:";
const incomplete = "只读取了可提取的正文，图像、隐藏区域、复杂版式或超限内容未核实";

export function officeWarning(path: string) {
  return path + " · " + incomplete;
}

import { nativeCaptureRead } from "./CoreCaptureVision.js";

/** Pass the checked snapshot, never a pathname. A decoder cannot follow a moved file or fetch remote parts. */
export async function readOfficeText(path: string, bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!officeTypes.test(path) || bytes.length > maxOfficeBytes) throw new Error("文档格式或大小不在范围内");
  const ext = extname(path).toLowerCase();
  const isPdfHeader = ext === ".pdf" && bytes.length >= 5 && bytes.toString("ascii", 0, 5) === "%PDF-";
  const source = import.meta.url.endsWith(".ts") ? "./CoreOfficeWorker.ts" : "./CoreOfficeWorker.js";
  const data = Uint8Array.from(bytes);
  const worker = new Worker(new URL(source, import.meta.url), {
    name: "VeloomOfficeRead",
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
    workerData: { type: ext, bytes: data },
    transferList: [data.buffer],
  });
  const timed = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
  let abort: () => void;
  let workerError: unknown;
  let extracted: { text: string; partial: boolean } | undefined;
  try {
    extracted = await new Promise<{ text: string; partial: boolean }>((resolve, reject) => {
      const fail = () => reject(new Error("文档无法安全解码"));
      abort = () => reject(timed.reason);
      worker.once("error", fail);
      worker.once("exit", fail);
      worker.once("message", (result) => {
        if (timed.aborted) return abort();
        if (
          typeof result?.text !== "string" ||
          !result.text.trim() ||
          result.text.includes("\0") ||
          result.text.length > 128000 ||
          typeof result.partial !== "boolean"
        )
          return fail();
        resolve({ text: result.text, partial: result.partial });
      });
      timed.addEventListener("abort", abort, { once: true });
    });
  } catch (err) {
    workerError = err;
  } finally {
    timed.removeEventListener("abort", abort!);
    await worker.terminate();
  }
  signal.throwIfAborted();
  if (extracted && (!isPdfHeader || !extracted.partial || extracted.text.trim().length >= 40)) {
    return extracted;
  }
  if (isPdfHeader && process.platform === "darwin") {
    try {
      const ocr = await nativeCaptureRead(bytes, true, signal);
      if (ocr.text.trim() && !ocr.text.includes("\0")) {
        return { text: ocr.text.slice(0, 128000), partial: true };
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  if (extracted) return extracted;
  throw workerError instanceof Error ? workerError : new Error("文档无法安全解码");
}
