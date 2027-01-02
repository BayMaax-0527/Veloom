import type { Readable, Writable } from "node:stream";
import type { ActionJournal, MaterialResolver } from "../delivery/Index.js";
import {
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  DOMAIN_PRESET_IDS,
  type DomainPresetId,
  type LocaleCode,
  LoomError,
  SUPPORTED_LOCALES,
} from "../ldce/Index.js";
import type { LoomerModelInput } from "../memory/Index.js";
import { DEFAULT_NAMESPACE, type Namespace, normalizeNamespace } from "../storage/Index.js";
import {
  assertLoopbackHost,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MCP_HTTP_HOST,
  DEFAULT_MCP_HTTP_PORT,
  type McpHttpServerHandle,
  startMcpHttpServer,
} from "./McpHttpServer.js";
import { type McpStdioTransportHandle, startMcpStdioTransport } from "./McpStdioTransport.js";
import { createLoomerMcpServer, type LoomerMcpServer } from "./McpTools.js";

export interface McpCliHttpTarget {
  readonly host: string;
  readonly port: number;
}

export interface McpCliArgs {
  readonly dbPath: string;
  readonly namespace: Namespace;
  readonly principal?: string;
  readonly http?: McpCliHttpTarget;
  readonly token?: string;
  readonly allowLocalOnly: boolean;
  readonly allowPrincipalIngest: boolean;
  readonly locale: LocaleCode;
  readonly preset: DomainPresetId;
  readonly maxBodyBytes: number;
  readonly help: boolean;
}

export interface RunMcpCliOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly model?: LoomerModelInput;
  readonly actionJournal?: ActionJournal;
  readonly materialResolver?: MaterialResolver;
  readonly now?: () => number;
}

export type RunMcpCliResult =
  | {
      readonly mode: "help";
      readonly args: McpCliArgs;
      readonly exitCode: 0;
    }
  | {
      readonly mode: "stdio";
      readonly args: McpCliArgs;
      readonly server: LoomerMcpServer;
      readonly transport: McpStdioTransportHandle;
      close(): Promise<void>;
    }
  | {
      readonly mode: "http";
      readonly args: McpCliArgs;
      readonly server: LoomerMcpServer;
      readonly httpHandle: McpHttpServerHandle;
      close(): Promise<void>;
    };

function parseHostPort(spec: string): McpCliHttpTarget {
  const trimmed = spec.trim();
  if (!trimmed) {
    return { host: DEFAULT_MCP_HTTP_HOST, port: DEFAULT_MCP_HTTP_PORT };
  }

  let rawHost: string;
  let rawPort: string | undefined;

  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing < 0) {
      throw new LoomError("INVALID_INPUT", `Invalid IPv6 host:port specification: "${spec}"`);
    }
    rawHost = trimmed.slice(0, closing + 1);
    const rest = trimmed.slice(closing + 1);
    if (rest.startsWith(":")) {
      rawPort = rest.slice(1);
    } else if (rest.length > 0) {
      throw new LoomError("INVALID_INPUT", `Invalid host:port suffix in "${spec}"`);
    }
  } else {
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon > 0 && trimmed.indexOf(":") === lastColon) {
      rawHost = trimmed.slice(0, lastColon);
      rawPort = trimmed.slice(lastColon + 1);
    } else {
      rawHost = trimmed;
    }
  }

  const host = assertLoopbackHost(rawHost);
  const port = rawPort === undefined || rawPort === "" ? DEFAULT_MCP_HTTP_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new LoomError("INVALID_INPUT", `Invalid port in --http "${spec}"`);
  }
  return { host, port };
}

function readNextValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new LoomError("INVALID_INPUT", `Flag "${flag}" requires a value`);
  }
  return value;
}

/**
 * Parse CLI arguments for the Loomer MCP (`stdio` / loopback `--http`) server.
 */
export function parseMcpCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): McpCliArgs {
  let dbPath = ":memory:";
  let namespace: Namespace = DEFAULT_NAMESPACE;
  let principal: string | undefined;
  let http: McpCliHttpTarget | undefined;
  let token: string | undefined = env.LOOMER_HTTP_TOKEN?.trim() || undefined;
  let allowLocalOnly = false;
  let allowPrincipalIngest = false;
  let locale: LocaleCode = DEFAULT_LOCALE;
  let preset: DomainPresetId = DEFAULT_DOMAIN_PRESET;
  let maxBodyBytes = DEFAULT_MAX_BODY_BYTES;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (raw === "--help" || raw === "-h") {
      help = true;
      continue;
    }
    if (raw === "--allow-local-only") {
      allowLocalOnly = true;
      continue;
    }
    if (raw === "--allow-principal-ingest") {
      allowPrincipalIngest = true;
      continue;
    }

    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case "--db": {
        const val = inlineVal ?? readNextValue(argv, i, flag);
        if (inlineVal === undefined) i += 1;
        if (!val.trim()) throw new LoomError("INVALID_INPUT", "--db path must be non-empty");
        dbPath = val.trim();
        break;
      }
      case "--namespace": {
        const val = inlineVal ?? readNextValue(argv, i, flag);
        if (inlineVal === undefined) i += 1;
        try {
          namespace = normalizeNamespace(val);
        } catch (err) {
          throw new LoomError("INVALID_INPUT", err instanceof Error ? err.message : "Invalid namespace");
        }
        break;
      }
      case "--principal": {
        const val = inlineVal ?? readNextValue(argv, i, flag);
        if (inlineVal === undefined) i += 1;
        if (!val.trim()) throw new LoomError("INVALID_INPUT", "--principal must be non-empty");
        principal = val.trim();
        break;
      }
      case "--http": {
        if (inlineVal !== undefined) {
          http = parseHostPort(inlineVal);
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith("-")) {
            http = parseHostPort(next);
            i += 1;
          } else {
            http = { host: DEFAULT_MCP_HTTP_HOST, port: DEFAULT_MCP_HTTP_PORT };
          }
        }
        break;
      }
      case "--token": {
        const val = inlineVal ?? readNextValue(argv, i, flag);
        if (inlineVal === undefined) i += 1;
        if (!val.trim()) throw new LoomError("INVALID_INPUT", "--token must be non-empty");
        token = val.trim();
        break;
      }
      case "--locale": {
        const val = inlineVal ?? readNextValue(argv, i, flag);
        if (inlineVal === undefined) i += 1;
        if (!(SUPPORTED_LOCALES as readonly string[]).includes(val)) {
          throw new LoomError(
            "INVALID_INPUT",
            `Unsupported --locale "${val}". Supported: ${SUPPORTED_LOCALES.join(", ")}`
          );
        }
        locale = val as LocaleCode;
        break;
      }
      case "--preset": {
        const val = inlineVal ?? readNextValue(argv, i, flag);
        if (inlineVal === undefined) i += 1;
        if (!(DOMAIN_PRESET_IDS as readonly string[]).includes(val)) {
          throw new LoomError(
            "INVALID_INPUT",
            `Unsupported --preset "${val}". Supported: ${DOMAIN_PRESET_IDS.join(", ")}`
          );
        }
        preset = val as DomainPresetId;
        break;
      }
      case "--max-body-bytes": {
        const val = inlineVal ?? readNextValue(argv, i, flag);
        if (inlineVal === undefined) i += 1;
        const parsedBytes = Number(val);
        if (!Number.isInteger(parsedBytes) || parsedBytes <= 0) {
          throw new LoomError("INVALID_INPUT", `--max-body-bytes must be a positive integer (got "${val}")`);
        }
        maxBodyBytes = parsedBytes;
        break;
      }
      default:
        throw new LoomError("INVALID_INPUT", `Unknown CLI argument: "${raw}"`);
    }
  }

  return {
    dbPath,
    namespace,
    ...(principal !== undefined ? { principal } : {}),
    ...(http !== undefined ? { http } : {}),
    ...(token !== undefined ? { token } : {}),
    allowLocalOnly,
    allowPrincipalIngest,
    locale,
    preset,
    maxBodyBytes,
    help,
  };
}

export function formatMcpCliHelp(): string {
  return [
    "Loomer MCP & Loopback HTTP Memory Server (@loomer/core/mcp)",
    "",
    "Usage:",
    "  loomer-mcp [options]",
    "",
    "Options:",
    "  --db <path>               SQLite database path or ':memory:' (default: ':memory:')",
    "  --namespace <name>        Default memory namespace (default: 'work')",
    "  --principal <id>          Authoritative principal identity",
    "  --http [host:port]        Serve Streamable HTTP (/mcp) + REST (/v1/*) on loopback only",
    "                            (127.0.0.1, ::1, or localhost; default: 127.0.0.1:4318)",
    "  --token <secret>          Bearer auth token for --http (or env LOOMER_HTTP_TOKEN)",
    "  --allow-local-only        Reveal local_only facts/originals (trusted local models ONLY)",
    "  --allow-principal-ingest  Enable owner-grade ingest & loomer_correct_fact (trusted principal ONLY)",
    "  --locale <en|zh-CN>       Cognitive locale policy pack (default: 'en')",
    `  --preset <id>             Domain preset (${DOMAIN_PRESET_IDS.join(" | ")})`,
    "  --max-body-bytes <n>      Max HTTP request body bytes (default: 2097152)",
    "  -h, --help                Show this help text",
    "",
    "Privacy default: externalModel=true (local_only records are physically blocked).",
  ].join("\n");
}

/**
 * Run the Loomer MCP CLI in either `stdio` or loopback `--http` mode.
 */
export async function runMcpCli(
  argv: readonly string[],
  options: RunMcpCliOptions = {}
): Promise<RunMcpCliResult> {
  const args = parseMcpCliArgs(argv, options.env ?? process.env);
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  if (args.help) {
    stdout.write(`${formatMcpCliHelp()}\n`);
    return { mode: "help", args, exitCode: 0 };
  }

  if (args.http && !args.token) {
    throw new LoomError(
      "INVALID_INPUT",
      "HTTP mode requires --token <secret> or LOOMER_HTTP_TOKEN environment variable."
    );
  }

  const server = createLoomerMcpServer({
    memoryConfig: {
      dbPath: args.dbPath,
      namespace: args.namespace,
      principal: args.principal,
      locale: args.locale,
      domainPreset: args.preset,
      externalModel: !args.allowLocalOnly,
      model: options.model,
      now: options.now,
    },
    model: options.model,
    namespace: args.namespace,
    principal: args.principal,
    allowLocalOnly: args.allowLocalOnly,
    allowPrincipalIngest: args.allowPrincipalIngest,
    actionJournal: options.actionJournal,
    materialResolver: options.materialResolver,
    now: options.now,
  });

  if (args.http) {
    try {
      const httpHandle = await startMcpHttpServer(server, {
        host: args.http.host,
        port: args.http.port,
        token: args.token!,
        maxBodyBytes: args.maxBodyBytes,
      });
      stderr.write(
        `${JSON.stringify({
          service: "loomer-mcp",
          mode: "http",
          url: httpHandle.url,
          namespace: server.namespace,
          externalModel: server.externalModel,
        })}\n`
      );
      return {
        mode: "http",
        args,
        server,
        httpHandle,
        async close(): Promise<void> {
          await httpHandle.close();
          server.close();
        },
      };
    } catch (err) {
      server.close();
      throw err;
    }
  }

  const transport = startMcpStdioTransport(server.dispatcher, {
    input: options.stdin,
    output: stdout,
    onError: (err) => {
      stderr.write(`loomer-mcp stdio error: ${err.message}\n`);
    },
  });

  return {
    mode: "stdio",
    args,
    server,
    transport,
    async close(): Promise<void> {
      await transport.close();
      server.close();
    },
  };
}
