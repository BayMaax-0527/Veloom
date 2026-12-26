import { extname } from "node:path";
import { Worker } from "node:worker_threads";
import { nativeCaptureRead } from "./CoreCaptureVision.js";
import { veloomLogger } from "./VeloomLogger.js";
import { type WorkerHealthSnapshot, WorkerSupervisor } from "./WorkerSupervisor.js";
import { officeWorkerSemaphore } from "./LocalMediaLimiter.js";

export const officeTypes = /\.(?:docx|xlsx|pptx|pdf)$/i;
export const maxOfficeBytes = 8 * 1024 * 1024;
export const officeStamp = "office-v1:";
const incomplete = "只读取了可提取的正文，图像、隐藏区域、复杂版式或超限内容未核实";

const OFFICE_CIRCUIT_COOLDOWN_MS = 60_000;
let circuitOpenedAt: number | null = null;

function createOfficeSupervisor(): WorkerSupervisor {
  return new WorkerSupervisor({
    name: "CoreOfficeWorker",
    baseDelayMs: 50,
    maxDelayMs: 500,
    maxRestarts: 4,
    windowMs: 60_000,
    // Per-file decode errors are not fatal unless module loading itself fails
    isFatalFault: (reason) =>
      /Cannot find module|MODULE_NOT_FOUND|ERR_WORKER_INVALID_EXEC_ARGV/i.test(reason),
    restart: async () => {
      // Ephemeral worker threads spawn on demand per document; recovery re-arms supervisor state.
    },
    onPermanentFault: (reason) => {
      circuitOpenedAt = Date.now();
      veloomLogger.error("office-worker", "Office 解码 Worker 异常崩溃达阈值，触发熔断保护", {
        reason,
        cooldownMs: OFFICE_CIRCUIT_COOLDOWN_MS,
      });
    },
  });
}

let officeSupervisor = createOfficeSupervisor();
officeSupervisor.markRunning();

export function getOfficeWorkerHealth(): WorkerHealthSnapshot {
  if (
    circuitOpenedAt !== null &&
    Date.now() - circuitOpenedAt >= OFFICE_CIRCUIT_COOLDOWN_MS &&
    officeSupervisor.getSnapshot().circuitOpen
  ) {
    resetOfficeWorkerSupervisor();
  }
  return officeSupervisor.getSnapshot();
}

export function resetOfficeWorkerSupervisor(): void {
  officeSupervisor.stop();
  circuitOpenedAt = null;
  officeSupervisor = createOfficeSupervisor();
  officeSupervisor.markRunning();
}

export function reportOfficeWorkerCrash(reason: string): WorkerHealthSnapshot {
  officeSupervisor.reportCrash(reason);
  return officeSupervisor.getSnapshot();
}

export function officeWarning(path: string) {
  return path + " · " + incomplete;
}

/** Pass the checked snapshot, never a pathname. A decoder cannot follow a moved file or fetch remote parts. */
export async function readOfficeText(
  path: string,
  bytes: Buffer,
  signal: AbortSignal,
  options?: { skipPdfOcr?: boolean }
) {
  signal.throwIfAborted();
  if (!officeTypes.test(path) || bytes.length > maxOfficeBytes) throw new Error("文档格式或大小不在范围内");
  const health = getOfficeWorkerHealth();
  if (health.circuitOpen) {
    throw new Error("Office 安全解码服务已触发熔断保护，请稍后重试");
  }
  const ext = extname(path).toLowerCase();
  const isPdfHeader = ext === ".pdf" && bytes.length >= 5 && bytes.toString("ascii", 0, 5) === "%PDF-";
  return await officeWorkerSemaphore.run(async () => {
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
    let crashedUncleanly = false;
    let extracted: { text: string; partial: boolean } | undefined;
    try {
      extracted = await new Promise<{ text: string; partial: boolean }>((resolve, reject) => {
        let settled = false;
        const fail = (reason?: unknown, isCrash = false) => {
          if (settled) return;
          settled = true;
          if (isCrash) {
            crashedUncleanly = true;
            const detail = reason instanceof Error ? reason.message : String(reason ?? "worker-crash");
            officeSupervisor.reportCrash(detail);
          }
          reject(new Error("文档无法安全解码"));
        };
        abort = () => {
          if (settled) return;
          settled = true;
          if (!signal.aborted) {
            crashedUncleanly = true;
            officeSupervisor.reportCrash("Office 解码超时 (12s)");
          }
          reject(timed.reason);
        };
        worker.once("error", (err) => fail(err, true));
        worker.once("exit", (code) => {
          if (!settled) fail(`exit:${code}`, code !== 0);
        });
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
          settled = true;
          officeSupervisor.markRunning();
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
    if (!options?.skipPdfOcr && isPdfHeader && process.platform === "darwin" && !crashedUncleanly) {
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
  }, signal);
}
