import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpGatewaySession, detectProviders } from "../packages/acp-gateway/src/index.js";
import type { ProviderInfo } from "../packages/shared/src/types.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mcpServerPath = join(repoRoot, "dist/workspace-mcp/server.js");

function parseArgs(argv: string[]) {
  const args = { detectOnly: false, provider: "all", timeoutMs: 90000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--detect-only") args.detectOnly = true;
    else if (argv[i] === "--provider" && argv[i + 1]) args.provider = argv[++i];
    else if (argv[i] === "--timeout-ms" && argv[i + 1]) args.timeoutMs = Number(argv[++i]);
  }
  return args;
}

async function verifyProvider(provider: ProviderInfo, timeoutMs: number) {
  const tempDir = await mkdtemp(join(tmpdir(), `veloom-m0-${provider.id}-`));
  const stateFile = join(tempDir, "mcp-draft.json");
  let textOutput = "";
  let thoughtChars = 0;
  const toolCalls: Array<{ title: string; kind: string; status: string }> = [];
  const permissions: Array<{ title: string; options: string[] }> = [];
  const stderrLines: string[] = [];

  const session = new AcpGatewaySession({
    command: provider.launchCommand!,
    args: provider.launchArgs,
    cwd: repoRoot,
    onStderr: (chunk) => {
      for (const line of chunk.split("\n").map((s) => s.trim()).filter(Boolean)) {
        if (stderrLines.length < 20) stderrLines.push(line);
      }
    },
    onEvent: (ev) => {
      if (ev.type === "text_delta") textOutput += ev.text;
      else if (ev.type === "thought_delta") thoughtChars += ev.text.length;
      else if (ev.type === "tool_call") toolCalls.push({ title: ev.title, kind: ev.kind, status: ev.status });
      else if (ev.type === "permission_request") {
        permissions.push({
          title: ev.params.toolCall?.title || ev.params.toolCall?.kind || "unknown",
          options: ev.params.options.map((o) => `${o.kind}:${o.name}`),
        });
      }
    },
  });

  const startedAt = Date.now();
  try {
    const init = await Promise.race([
      session.connect(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("initialize timeout")), 20000)),
    ]);

    const created = await Promise.race([
      session.createSession({
        cwd: repoRoot,
        mcpServers: [
          {
            name: "veloom-workspace",
            command: process.execPath,
            args: [mcpServerPath],
            env: [
              { name: "VELOOM_MCP_STATE_FILE", value: stateFile },
              { name: "VELOOM_WORKSPACE_NAME", value: "Veloom-M0" },
            ],
          },
        ],
      }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("session/new timeout")), 25000)),
    ]);

    const promptText =
      "请执行以下测试步骤：1) 调用 MCP 工具 veloom_get_canvas_selection 读取当前画布选区；2) 调用 veloom_propose_edit 提交一条更专业简练的替代文案草稿；3) 用一句中文回复确认你读取到的 targetId 和已提交的 draftId。";

    const promptResult = await Promise.race([
      session.prompt(promptText),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("session/prompt timeout")), timeoutMs)),
    ]);

    let mcpDraft: Record<string, unknown> | null = null;
    try {
      mcpDraft = JSON.parse(await readFile(stateFile, "utf8")) as Record<string, unknown>;
    } catch {
      mcpDraft = null;
    }

    return {
      provider: provider.id,
      ok: true,
      elapsedMs: Date.now() - startedAt,
      agentInfo: init.agentInfo ?? null,
      protocolVersion: init.protocolVersion,
      sessionId: created.sessionId,
      stopReason: promptResult.stopReason,
      textPreview: textOutput.trim().slice(0, 300),
      thoughtChars,
      toolCallsCount: toolCalls.length,
      permissionsCount: permissions.length,
      mcpRoundTripVerified: Boolean(mcpDraft?.draftId && mcpDraft?.targetId === "doc-welcome-001"),
      mcpDraft,
    };
  } finally {
    await session.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
const providers = await detectProviders(repoRoot);
console.log(JSON.stringify(providers, null, 2));
if (args.detectOnly) process.exit(0);

const targets = providers.filter((p) => p.ready && (args.provider === "all" || p.id === args.provider));
if (targets.length === 0) {
  console.error(`No ready providers matched --provider=${args.provider}`);
  process.exit(1);
}

const reports = [];
for (const target of targets) {
  const report = await verifyProvider(target, args.timeoutMs);
  reports.push(report);
  console.log(JSON.stringify(report, null, 2));
}
process.exit(reports.every((r) => r.ok && r.mcpRoundTripVerified) ? 0 : 1);
