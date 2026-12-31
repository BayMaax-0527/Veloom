/**
 * ACP client-side filesystem brokerage (`fs/read_text_file` & `fs/write_text_file`).
 *
 * Extracted from `Client.ts` to keep `Client.ts` comfortably under the 950-line rule
 * while letting protocol-compliant ACP CLIs delegate file reads and writes back through
 * Veloom's workspace boundary and hard-deny guards.
 */
import * as acp from "@agentclientprotocol/sdk";

export interface AcpClientFsBroker {
  readonly readTextFile?: (
    params: acp.ReadTextFileRequest,
    signal?: AbortSignal
  ) => Promise<acp.ReadTextFileResponse>;
  readonly writeTextFile?: (
    params: acp.WriteTextFileRequest,
    signal?: AbortSignal
  ) => Promise<acp.WriteTextFileResponse>;
}

export function buildBrokeredFsCapabilities(
  fsBroker?: AcpClientFsBroker
): acp.FileSystemCapabilities | undefined {
  if (!fsBroker || (!fsBroker.readTextFile && !fsBroker.writeTextFile)) {
    return undefined;
  }
  return {
    readTextFile: Boolean(fsBroker.readTextFile),
    writeTextFile: Boolean(fsBroker.writeTextFile),
  };
}

export function attachClientFsBrokerage(
  builder: ReturnType<typeof acp.client>,
  fsBroker: AcpClientFsBroker | undefined,
  getLifecycleSignal: () => AbortSignal | undefined
): ReturnType<typeof acp.client> {
  let next = builder;
  if (fsBroker?.readTextFile) {
    const readHandler = fsBroker.readTextFile;
    next = next.onRequest(acp.methods.client.fs.readTextFile, async (context) => {
      const reqSignal = (context as { signal?: AbortSignal }).signal;
      const lifeSignal = getLifecycleSignal();
      const combined =
        reqSignal && lifeSignal ? AbortSignal.any([reqSignal, lifeSignal]) : (reqSignal ?? lifeSignal);
      return await readHandler(context.params, combined);
    });
  }
  if (fsBroker?.writeTextFile) {
    const writeHandler = fsBroker.writeTextFile;
    next = next.onRequest(acp.methods.client.fs.writeTextFile, async (context) => {
      const reqSignal = (context as { signal?: AbortSignal }).signal;
      const lifeSignal = getLifecycleSignal();
      const combined =
        reqSignal && lifeSignal ? AbortSignal.any([reqSignal, lifeSignal]) : (reqSignal ?? lifeSignal);
      return await writeHandler(context.params, combined);
    });
  }
  return next;
}
