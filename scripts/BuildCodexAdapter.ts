import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Make a separate build of the Apache-2.0 adapter. Its login, MCP and mode
// negotiation are unchanged. The installed package and client remain untouched.
export async function buildCodexAdapter(root: string) {
  const original = await readFile(
    join(root, "node_modules/@agentclientprotocol/codex-acp/dist/index.js"),
    "utf8"
  );
  const request = 'return await this.sendRequest({ method: "thread/start", params });';
  if (
    createHash("sha256").update(original).digest("hex") !==
      "df41d2b8fc9d1247c035adcaf73d639c610b579ed84dbe5e6e98f51cc2940827" ||
    original.split(request).length !== 2
  )
    throw new Error("Codex ACP 版本变化，需要重新验证临时对话支持。");
  const isolated = original.replace(
    request,
    [
      "// Modified by Veloom: only ephemeral threads are accepted.",
      'const response = await this.sendRequest({method:"thread/start", params:{...params, ephemeral:true}});',
      'if (response.thread?.ephemeral !== true) throw new Error("Codex 未确认临时会话，已停止发送。");',
      "return response;",
    ].join("\n")
  );
  await writeFile(join(root, "dist/desktop/CodexEphemeral.mjs"), isolated);
}
