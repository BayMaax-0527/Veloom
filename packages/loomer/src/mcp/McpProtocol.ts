import { z } from "zod";
import { LoomError } from "../ldce/Index.js";

export const JSON_RPC_VERSION = "2.0" as const;

export const MCP_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];
export const DEFAULT_MCP_PROTOCOL_VERSION: McpProtocolVersion = "2025-03-26";

export const JSON_RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const);

export type JsonRpcErrorCode = (typeof JSON_RPC_ERROR_CODES)[keyof typeof JSON_RPC_ERROR_CODES];

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface McpServerInfo {
  readonly name: string;
  readonly version: string;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolCallResult {
  readonly content: McpTextContent[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export interface McpInitializeParams {
  readonly protocolVersion?: string;
  readonly capabilities?: Record<string, unknown>;
  readonly clientInfo?: {
    readonly name?: string;
    readonly version?: string;
  };
}

export interface McpInitializeResult {
  readonly protocolVersion: McpProtocolVersion;
  readonly capabilities: {
    readonly tools: {
      readonly listChanged: false;
    };
  };
  readonly serverInfo: McpServerInfo;
  readonly instructions?: string;
}

export interface McpToolsListResult {
  readonly tools: McpToolDefinition[];
}

export interface McpToolsCallParams {
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
}

export interface McpServerSurface {
  readonly serverInfo: McpServerInfo;
  readonly instructions?: string;
  listTools(): McpToolDefinition[];
  hasTool(name: string): boolean;
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
}

export interface McpJsonRpcDispatcher {
  handlePayload(payload: unknown): Promise<JsonRpcResponse | null>;
  handleLine(rawLine: string): Promise<JsonRpcResponse | null>;
}

const mcpInitializeParamsSchema = z
  .object({
    protocolVersion: z.string().min(1).max(64).optional(),
    capabilities: z.record(z.string(), z.unknown()).optional(),
    clientInfo: z
      .object({
        name: z.string().max(128).optional(),
        version: z.string().max(64).optional(),
      })
      .optional(),
  })
  .optional();

const mcpToolsCallParamsSchema = z.object({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidRpcId(value: unknown): value is JsonRpcId {
  return (
    (typeof value === "string" && value.length > 0) || (typeof value === "number" && Number.isFinite(value))
  );
}

export function isJsonRpcRequest(message: JsonRpcMessage): message is JsonRpcRequest {
  return "id" in message;
}

export function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: JSON_RPC_VERSION,
    id,
    result,
  };
}

export function jsonRpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcErrorResponse {
  return {
    jsonrpc: JSON_RPC_VERSION,
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

export function negotiateProtocolVersion(requested?: string): McpProtocolVersion {
  if (requested && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested as McpProtocolVersion;
  }
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

export type ParsedJsonRpcResult =
  | { readonly ok: true; readonly message: JsonRpcMessage }
  | { readonly ok: false; readonly errorResponse: JsonRpcErrorResponse };

export function parseJsonRpcPayload(payload: unknown): ParsedJsonRpcResult {
  if (!isPlainRecord(payload)) {
    return {
      ok: false,
      errorResponse: jsonRpcError(
        null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        "JSON-RPC payload must be an object"
      ),
    };
  }

  const hasId = Object.hasOwn(payload, "id");
  const rawId = payload.id;
  const responseId: JsonRpcId | null = hasId && isValidRpcId(rawId) ? rawId : null;

  if (payload.jsonrpc !== JSON_RPC_VERSION) {
    return {
      ok: false,
      errorResponse: jsonRpcError(
        responseId,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Field "jsonrpc" must be "2.0"'
      ),
    };
  }

  if (hasId && !isValidRpcId(rawId)) {
    return {
      ok: false,
      errorResponse: jsonRpcError(
        null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Field "id" must be a non-empty string or finite number when present'
      ),
    };
  }

  if (typeof payload.method !== "string" || payload.method.trim().length === 0) {
    return {
      ok: false,
      errorResponse: jsonRpcError(
        responseId,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Field "method" must be a non-empty string'
      ),
    };
  }

  if (payload.params !== undefined && !isPlainRecord(payload.params)) {
    return {
      ok: false,
      errorResponse: jsonRpcError(
        responseId,
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'Field "params" must be a JSON object when provided'
      ),
    };
  }

  const params = payload.params as Record<string, unknown> | undefined;
  if (hasId) {
    return {
      ok: true,
      message: {
        jsonrpc: JSON_RPC_VERSION,
        id: rawId as JsonRpcId,
        method: payload.method,
        ...(params !== undefined ? { params } : {}),
      },
    };
  }

  return {
    ok: true,
    message: {
      jsonrpc: JSON_RPC_VERSION,
      method: payload.method,
      ...(params !== undefined ? { params } : {}),
    },
  };
}

export function parseJsonRpcLine(rawLine: string): ParsedJsonRpcResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch (err) {
    return {
      ok: false,
      errorResponse: jsonRpcError(
        null,
        JSON_RPC_ERROR_CODES.PARSE_ERROR,
        `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`
      ),
    };
  }
  return parseJsonRpcPayload(parsed);
}

export function formatMcpToolResult(
  payload: Record<string, unknown>,
  options?: { isError?: boolean }
): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(options?.isError ? { isError: true } : {}),
  };
}

export function createMcpDispatcher(server: McpServerSurface): McpJsonRpcDispatcher {
  const dispatchMessage = async (message: JsonRpcMessage): Promise<JsonRpcResponse | null> => {
    const requestId = isJsonRpcRequest(message) ? message.id : null;
    const isNotification = !isJsonRpcRequest(message);

    try {
      switch (message.method) {
        case "initialize": {
          if (isNotification) return null;
          const parsed = mcpInitializeParamsSchema.safeParse(message.params);
          if (!parsed.success) {
            return jsonRpcError(
              requestId,
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              `Invalid initialize params: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`
            );
          }
          const result: McpInitializeResult = {
            protocolVersion: negotiateProtocolVersion(parsed.data?.protocolVersion),
            capabilities: {
              tools: {
                listChanged: false,
              },
            },
            serverInfo: server.serverInfo,
            ...(server.instructions ? { instructions: server.instructions } : {}),
          };
          return jsonRpcResult(requestId!, result);
        }

        case "notifications/initialized":
        case "notifications/cancelled": {
          return null;
        }

        case "ping": {
          if (isNotification) return null;
          return jsonRpcResult(requestId!, {});
        }

        case "tools/list": {
          if (isNotification) return null;
          const result: McpToolsListResult = {
            tools: server.listTools(),
          };
          return jsonRpcResult(requestId!, result);
        }

        case "tools/call": {
          if (isNotification) return null;
          const parsed = mcpToolsCallParamsSchema.safeParse(message.params);
          if (!parsed.success) {
            return jsonRpcError(
              requestId,
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              `Invalid tools/call params: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`
            );
          }
          if (!server.hasTool(parsed.data.name)) {
            return jsonRpcError(
              requestId,
              JSON_RPC_ERROR_CODES.INVALID_PARAMS,
              `Unknown tool: ${parsed.data.name}`
            );
          }
          const callResult = await server.callTool(parsed.data.name, parsed.data.arguments ?? {});
          return jsonRpcResult(requestId!, callResult);
        }

        default: {
          if (isNotification) return null;
          return jsonRpcError(
            requestId,
            JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
            `Method not found: ${message.method}`
          );
        }
      }
    } catch (err) {
      if (isNotification) return null;
      if (err instanceof LoomError && err.code === "INVALID_INPUT") {
        return jsonRpcError(requestId, JSON_RPC_ERROR_CODES.INVALID_PARAMS, err.message, err.details);
      }
      return jsonRpcError(
        requestId,
        JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err)
      );
    }
  };

  return {
    async handlePayload(payload: unknown): Promise<JsonRpcResponse | null> {
      const parsed = parseJsonRpcPayload(payload);
      if (!parsed.ok) return parsed.errorResponse;
      return dispatchMessage(parsed.message);
    },
    async handleLine(rawLine: string): Promise<JsonRpcResponse | null> {
      const parsed = parseJsonRpcLine(rawLine);
      if (!parsed.ok) return parsed.errorResponse;
      return dispatchMessage(parsed.message);
    },
  };
}
