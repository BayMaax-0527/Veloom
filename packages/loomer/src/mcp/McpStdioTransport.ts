import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { McpJsonRpcDispatcher } from "./McpProtocol.js";

export interface McpStdioTransportOptions {
  readonly input?: Readable;
  readonly output?: Writable;
  readonly onError?: (error: Error) => void;
}

export interface McpStdioTransportHandle {
  /** Resolves once input hits EOF and every queued request/response has been flushed. */
  readonly closed: Promise<void>;
  /** Stops reading further lines and waits for any in-flight work to finish. */
  close(): Promise<void>;
}

function writeLineWithBackpressure(output: Writable, line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (output.writableEnded || output.destroyed) {
      resolve();
      return;
    }

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      output.off("error", onError);
      output.off("drain", onDrain);
      output.off("close", onClose);
    };

    output.once("error", onError);
    const canContinue = output.write(`${line}\n`);
    if (canContinue) {
      cleanup();
      resolve();
      return;
    }
    output.once("drain", onDrain);
    output.once("close", onClose);
  });
}

/**
 * Zero-dependency newline-delimited JSON-RPC 2.0 transport over `Readable`/`Writable` streams.
 *
 * Processes incoming lines strictly in FIFO order, honors Writable backpressure (`drain`),
 * emits JSON-RPC `-32700` Parse Error frames on malformed input without crashing, and drains
 * in-flight requests cleanly on EOF.
 */
export function startMcpStdioTransport(
  dispatcher: McpJsonRpcDispatcher,
  options: McpStdioTransportOptions = {}
): McpStdioTransportHandle {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const rl = createInterface({
    input,
    crlfDelay: Number.POSITIVE_INFINITY,
    terminal: false,
  });

  let queue: Promise<void> = Promise.resolve();
  let stopped = false;

  const reportError = (err: unknown): void => {
    const error = err instanceof Error ? err : new Error(String(err));
    options.onError?.(error);
  };

  rl.on("line", (rawLine) => {
    if (stopped) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    queue = queue
      .then(async () => {
        const response = await dispatcher.handleLine(trimmed);
        if (response !== null) {
          await writeLineWithBackpressure(output, JSON.stringify(response));
        }
      })
      .catch(reportError);
  });

  const closed = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      void queue.finally(() => resolve());
    };
    rl.once("close", finish);
    input.once("error", (err) => {
      reportError(err);
      rl.close();
      finish();
    });
  });

  return {
    closed,
    async close(): Promise<void> {
      stopped = true;
      rl.close();
      await closed;
    },
  };
}
