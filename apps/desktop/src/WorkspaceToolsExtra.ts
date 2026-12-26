import { emptyAppendResult, officeEditPreview } from "@veloom/shared/OfficeEditPreview.js";
import { decodeHtmlEntities, safeSliceUtf16 } from "@veloom/shared/OfficeXmlHelpers.js";
import { guardDocumentEdit } from "@veloom/shared/DocumentReader.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  isPrivateOrReservedIp,
  pinPublicWebRoute,
  pinnedWebSocketOptions,
  type PublicWebRoute,
} from "./PublicWebDns.js";
export { isPrivateOrReservedIp };
import { relative } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "@veloom/acp-gateway";
import {
  documentReadSchema,
  documentToolDescription,
  readDocumentTool,
  type DocumentScope,
} from "@veloom/shared/DocumentReader.js";
import { z } from "zod";
import { readEditableText, resolveProjectPath, saveEditableText } from "@veloom/shared/ProjectFiles.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import type { WebSearchProviderId, WebSearchStoredConfig } from "@veloom/shared/WebSearchTypes.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { editDocxInPlace, editXlsxInPlace, type DocxEditOp, type XlsxEditOp } from "./OfficeInPlaceEditor.js";
import { applyMultiHunkTextEdits, applyTolerantTextEdit } from "./WorkspaceFileEdit.js";
import { searchProjectContent } from "./ProjectDevtools.js";
import { isProtectedSensitiveFile } from "./SecurityRules.js";
import {
  executeOfficeExtraWorkspaceTool,
  OFFICE_EXTRA_WORKSPACE_TOOLS,
} from "./WorkspaceToolsOfficeExtra.js";

const WEB_FETCH_TIMEOUT_MS = 15_000;
const WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const WEB_FETCH_MAX_REDIRECTS = 3;
const DEFAULT_WEB_FETCH_CHARS = 14_000;

const cellScalar = {
  anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }],
  description:
    "Preserve native JSON types: 7 for a quantity, true for boolean, string for text or zero-padded IDs. Use =FORMULA for a formula.",
};

export const EXTRA_WORKSPACE_TOOLS: ApiToolDefinition[] = [
  {
    name: "veloom_read_document",
    kind: "read",
    description: documentToolDescription,
    inputSchema: z.toJSONSchema(documentReadSchema, { target: "draft-7" }),
  },
  {
    name: "edit_project_file",
    kind: "edit",
    description:
      "Perform targeted in-place text replacement(s) inside an existing UTF-8 project file without overwriting unrelated content. Supports either single {oldText, newText} or atomic multi-hunk {edits: [{oldText, newText, replaceAll?}]}. Uses tolerant line-ending/whitespace/indentation matching and fails safely if ambiguous.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path inside the current project" },
        oldText: {
          type: "string",
          description: "Existing text snippet to find and replace (single edit mode)",
        },
        newText: { type: "string", description: "Replacement text (single edit mode)" },
        replaceAll: {
          type: "boolean",
          description: "Replace all occurrences (default false; requires unique match when false)",
        },
        edits: {
          type: "array",
          description: "Optional atomic batch of sequential replacements applied in memory before saving",
          items: {
            type: "object",
            properties: {
              oldText: { type: "string" },
              newText: { type: "string" },
              replaceAll: { type: "boolean" },
            },
            required: ["oldText", "newText"],
          },
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_project_files",
    kind: "search",
    description:
      "Search for keywords or regular expressions across text, Markdown, code, and office files in the current project workspace.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword or regex pattern to search for" },
        regex: { type: "boolean", description: "Treat query as regular expression (default false)" },
        caseSensitive: { type: "boolean", description: "Case-sensitive matching (default false)" },
        glob: { type: "string", description: "Optional glob filter (e.g. '*.ts, !*.test.ts')" },
        subdir: { type: "string", description: "Optional subdirectory to scope the search" },
        contextLines: { type: "number", description: "Optional context lines around each match (0-5)" },
        filesOnly: { type: "boolean", description: "When true, return only matching files (1 hit/file)" },
        maxResults: {
          type: "number",
          description: "Maximum number of matches to return (default 40, max 100)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "web_fetch",
    kind: "read",
    description:
      "Read a public HTTP/HTTPS web page or text/JSON resource and return clean extracted readable text (read-only; blocks local/private network addresses). If blocked, report the failure. Never bypass it with a shell command or advise disabling security checks. A TLS failure alone does not establish interception.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public http:// or https:// URL to fetch" },
        maxChars: {
          type: "number",
          description: "Maximum readable text characters to return (default 14000, max 24000)",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "veloom_edit_xlsx",
    kind: "edit",
    description:
      "Edit an existing Excel (.xlsx) workbook in place inside the current project while preserving existing formatting, styles, formulas, and untouched sheets.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative or absolute path to an existing .xlsx file inside the project",
        },
        ops: {
          type: "array",
          description:
            "Ordered edit operations: set_cell, append_rows, insert_rows, add_sheet, rename_sheet, delete_rows",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: ["set_cell", "append_rows", "insert_rows", "add_sheet", "rename_sheet", "delete_rows"],
              },
              sheet: {
                type: "string",
                description: "Worksheet tab name (defaults to first sheet when omitted)",
              },
              name: { type: "string", description: "Alias of sheet for add_sheet" },
              from: { type: "string", description: "Alias of sheet for rename_sheet" },
              to: { type: "string", description: "Alias of newName for rename_sheet" },
              cell: { type: "string", description: "Cell coordinate like B5 (for set_cell)" },
              value: cellScalar,
              formula: {
                type: "string",
                description: "Optional explicit Excel formula without or with leading '='",
              },
              headers: { type: "array", items: { type: "string" } },
              rows: { type: "array", items: { type: "array", items: cellScalar } },
              newName: { type: "string", description: "New worksheet name (for rename_sheet)" },
              beforeRow: {
                type: "number",
                description: "1-based row before which rows are inserted (for insert_rows)",
              },
              startRow: { type: "number", description: "1-based start row (for delete_rows or insert_rows)" },
              count: {
                type: "number",
                description:
                  "Number of blank rows to insert when rows is omitted, or rows to delete (default 1)",
              },
            },
            required: ["op"],
          },
        },
      },
      required: ["path", "ops"],
    },
  },
  {
    name: "veloom_edit_docx",
    kind: "edit",
    description:
      "Edit an existing Word (.docx) document in place inside the current project while preserving original layout, styles, tables, headers, and footers (supports replace_text, append_paragraph, replace_block_text, insert_paragraph_after, delete_paragraph, update_table_cell).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative or absolute path to an existing .docx file inside the project",
        },
        ops: {
          type: "array",
          description:
            "Ordered edit operations: replace_text, append_paragraph, replace_block_text, insert_paragraph_after, delete_paragraph, update_table_cell",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: [
                  "replace_text",
                  "append_paragraph",
                  "replace_block_text",
                  "insert_paragraph_after",
                  "delete_paragraph",
                  "update_table_cell",
                ],
              },
              find: {
                type: "string",
                description: "Exact text or placeholder to replace (for replace_text)",
              },
              replace: { type: "string", description: "Replacement text (for replace_text)" },
              replaceAll: { type: "boolean", description: "Replace all occurrences (default true)" },
              includeHeadersFooters: {
                type: "boolean",
                description: "Also replace in headers/footers (default true)",
              },
              text: {
                type: "string",
                description:
                  "Paragraph or cell text (for append_paragraph, insert_paragraph_after, update_table_cell)",
              },
              headingLevel: {
                type: "integer",
                description: "Optional heading level (0 for body paragraph, or 1, 2, 3)",
              },
              heading: { type: "string", description: "Optional heading alias (e.g. h1, h2, h3, Heading1)" },
              matchText: {
                type: "string",
                description: "Existing paragraph text to match (for replace_block_text, delete_paragraph)",
              },
              newText: { type: "string", description: "Replacement paragraph text (for replace_block_text)" },
              afterMatchText: {
                type: "string",
                description: "Anchor paragraph text after which to insert (for insert_paragraph_after)",
              },
              afterTableIndex: {
                type: "integer",
                description: "0-based table index after which to insert (for insert_paragraph_after)",
              },
              atStart: {
                type: "boolean",
                description: "Insert at the beginning of the document body (for insert_paragraph_after)",
              },
              occurrence: {
                type: "integer",
                description: "0-based occurrence index when multiple paragraphs match",
              },
              tableIndex: { type: "integer", description: "0-based table index (for update_table_cell)" },
              rowIndex: { type: "integer", description: "0-based row index (for update_table_cell)" },
              colIndex: { type: "integer", description: "0-based column index (for update_table_cell)" },
            },
            required: ["op"],
          },
        },
      },
      required: ["path", "ops"],
    },
  },
  ...OFFICE_EXTRA_WORKSPACE_TOOLS,
];

export type LookupAddressesFn = (hostname: string) => Promise<Array<{ address: string }>>;

export function hasProxyEnvVars(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.HTTPS_PROXY?.trim() ||
      env.HTTP_PROXY?.trim() ||
      env.ALL_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.http_proxy?.trim() ||
      env.all_proxy?.trim()
  );
}

export function resolveWebSearchProbeUrl(
  provider: WebSearchProviderId,
  config?: WebSearchStoredConfig
): string {
  switch (provider) {
    case "brave":
      return "https://api.search.brave.com/res/v1/web/search";
    case "tavily":
      return "https://api.tavily.com/search";
    case "exa":
      return "https://api.exa.ai/search";
    case "google_cse":
      return "https://www.googleapis.com/customsearch/v1";
    case "duckduckgo":
      return "https://html.duckduckgo.com/html/";
    case "searxng": {
      const rawBase = config?.providers?.searxng?.baseUrl?.trim();
      if (!rawBase) return "";
      const cleanBase = rawBase.replace(/\/+$/, "");
      return cleanBase.endsWith("/search") ? cleanBase : `${cleanBase}/search`;
    }
  }
}

async function detectElectronSystemProxy(targetUrl: string): Promise<boolean | null> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  } catch {
    return false;
  }
  try {
    const electronMod = await import("electron");
    if (typeof electronMod.app?.isReady === "function" && !electronMod.app.isReady()) return null;
    const resolveProxy = electronMod.session?.defaultSession?.resolveProxy;
    if (typeof resolveProxy !== "function") return null;
    const pac = await resolveProxy(parsed.href);
    if (typeof pac !== "string") return false;
    const firstDirective = pac
      .split(";")
      .map((part) => part.trim())
      .find(Boolean);
    return Boolean(firstDirective && !/^DIRECT(?:\s|$)/i.test(firstDirective));
  } catch {
    return null;
  }
}

export async function resolveEffectiveProxyActive(params: {
  targetUrl: string;
  proxyEnabled?: boolean;
  resolveProxyActive?: (targetUrl: string) => Promise<boolean>;
  allowEnvFallback?: boolean;
}): Promise<boolean> {
  if (params.proxyEnabled) return true;
  const trimmed = params.targetUrl.trim();
  if (!trimmed) return false;
  const electronProxy = await detectElectronSystemProxy(trimmed);
  if (electronProxy !== null) {
    if (electronProxy) return true;
    // Never let stale shell HTTP_PROXY env vars override Electron's DIRECT route and disable SSRF IP pinning.
    if (params.resolveProxyActive && !hasProxyEnvVars()) {
      return Boolean(await params.resolveProxyActive(trimmed).catch(() => false));
    }
    return false;
  }
  if (params.resolveProxyActive) {
    if (hasProxyEnvVars() && !params.allowEnvFallback) {
      return false;
    }
    return Boolean(await params.resolveProxyActive(trimmed).catch(() => false));
  }
  return Boolean(params.allowEnvFallback && hasProxyEnvVars());
}

const defaultLookup: LookupAddressesFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((item) => ({ address: item.address }));
};

/**
 * Validates that a URL uses http/https and resolves exclusively to public
 * internet IP addresses (blocks localhost, RFC1918, link-local, metadata IPs).
 */
export async function resolveSafePublicHttpTarget(
  rawUrl: string,
  lookupImpl: LookupAddressesFn = defaultLookup,
  allowProxyDnsFallback = false,
  pinnedReaderSignal?: AbortSignal
): Promise<{ url: URL } & Partial<PublicWebRoute>> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("无效的网页 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅支持 http/https 协议，已拒绝：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("拒绝包含内嵌凭据的 URL");
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error(`出于安全限制，拒绝访问本地或内网地址：${host || rawUrl}`);
  }

  const strippedHost = host.replace(/^\[|\]$/g, "");
  if (isIP(strippedHost) !== 0) {
    if (isPrivateOrReservedIp(strippedHost)) {
      throw new Error(`出于安全限制，拒绝访问内网/保留 IP 地址：${strippedHost}`);
    }
    return { url: parsed, pinnedAddress: strippedHost };
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookupImpl(host);
  } catch (error) {
    if (allowProxyDnsFallback) {
      return { url: parsed };
    }
    throw new Error(`域名解析失败 (${host})：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!resolved.length) {
    if (allowProxyDnsFallback) return { url: parsed };
    throw new Error(`域名未解析出有效地址：${host}`);
  }
  const verification =
    !allowProxyDnsFallback && lookupImpl === defaultLookup ? pinnedReaderSignal : undefined;
  return { url: parsed, ...(await pinPublicWebRoute(parsed, resolved, verification)) };
}

export async function assertSafePublicHttpUrl(
  rawUrl: string,
  lookupImpl: LookupAddressesFn = defaultLookup
): Promise<URL> {
  return (await resolveSafePublicHttpTarget(rawUrl, lookupImpl, false)).url;
}

async function pinnedDirectHttpGet(
  targetUrl: URL,
  route: PublicWebRoute,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number
): Promise<{ status: number; headers: Headers; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const req = reqFn(
      targetUrl,
      {
        method: "GET",
        ...pinnedWebSocketOptions(targetUrl, route),
        headers,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) respHeaders.set(k, v.join(", "));
          else if (typeof v === "string") respHeaders.set(k, v);
        }
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, headers: respHeaders, bodyText: "" });
          return;
        }
        const effectiveCap = status >= 400 ? Math.min(maxBytes, 16_384) : maxBytes;
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (total + buf.byteLength > effectiveCap) {
            const slice = buf.subarray(0, Math.max(0, effectiveCap - total));
            if (slice.byteLength > 0) chunks.push(slice);
            total = effectiveCap;
            res.destroy();
            resolve({ status, headers: respHeaders, bodyText: Buffer.concat(chunks).toString("utf8") });
            return;
          }
          chunks.push(buf);
          total += buf.byteLength;
        });
        res.on("end", () => {
          resolve({ status, headers: respHeaders, bodyText: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => {
          if (total >= effectiveCap) return;
          reject(err);
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

export function extractReadableTextFromHtml(html: string): { title: string; text: string } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  let work = bodyMatch ? bodyMatch[1] : html;
  work = work
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|main|header|footer|li|tr|h[1-6]|blockquote|pre)>/gi, "\n")
    .replace(/<(td|th)\b[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, " ");

  const text = decodeHtmlEntities(work)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text };
}

export function applyTargetedTextEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll = false
): { ok: true; nextContent: string; replacements: number } | { ok: false; error: string } {
  const res = applyTolerantTextEdit(content, oldText, newText, replaceAll);
  if (!res.ok) return res;
  return { ok: true, nextContent: res.nextContent, replacements: res.replacements };
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, maxBytes - total)));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function fetchPublicWebPage(params: {
  url: string;
  maxChars?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupAddressesFn;
  pinResolvedIp?: boolean;
  allowRedirects?: boolean;
  verifyProxyDns?: boolean;
  allowProxyDnsFallback?: boolean;
  resolveProxyActive?: (targetUrl: string) => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<{
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string;
  text: string;
  truncated: boolean;
}> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const maxChars = Math.max(500, Math.min(24_000, Number(params.maxChars) || DEFAULT_WEB_FETCH_CHARS));
  const reqHeaders = {
    "User-Agent": "Veloom/1.0 (Local Workspace Reader)",
    Accept: "text/html,text/plain,application/json,application/xml;q=0.9,*/*;q=0.1",
  };

  const timeoutController = new AbortController();
  const timer = setTimeout(
    () => timeoutController.abort(new Error("网页读取超时 (15s)")),
    WEB_FETCH_TIMEOUT_MS
  );
  const combinedSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    const resolveHopProxy = async (href: string): Promise<boolean> => {
      if (params.allowProxyDnsFallback) return true;
      if (params.resolveProxyActive) {
        return Boolean(await params.resolveProxyActive(href).catch(() => false));
      }
      return false;
    };
    const resolveTarget = (url: string, hopProxy: boolean) => {
      const hopPinned = Boolean(params.pinResolvedIp && !hopProxy);
      return resolveSafePublicHttpTarget(
        url,
        params.lookupImpl,
        hopProxy,
        hopPinned && params.verifyProxyDns ? combinedSignal : undefined
      );
    };
    let hopProxyActive = await resolveHopProxy(params.url);
    let target = await resolveTarget(params.url, hopProxyActive);
    const redirectTarget = async (location: string) => {
      const next = new URL(location, target.url);
      if (next.origin !== target.url.origin) throw new Error("出于安全限制，网页读取不自动跟随跨来源重定向");
      hopProxyActive = await resolveHopProxy(next.href);
      return resolveTarget(next.href, hopProxyActive);
    };
    let status = 0;
    let respHeaders: Headers | null = null;
    let rawText = "";
    for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop += 1) {
      const usePinnedSocket = Boolean(params.pinResolvedIp && !hopProxyActive);
      if (usePinnedSocket && target.pinnedAddress) {
        const pinnedRes = await pinnedDirectHttpGet(
          target.url,
          { pinnedAddress: target.pinnedAddress, localAddress: target.localAddress },
          reqHeaders,
          combinedSignal,
          WEB_FETCH_MAX_BYTES
        );
        status = pinnedRes.status;
        respHeaders = pinnedRes.headers;
        if (status >= 300 && status < 400) {
          if (params.allowRedirects === false) throw new Error("本次读取不允许重定向");
          const location = respHeaders.get("location");
          if (!location || hop === WEB_FETCH_MAX_REDIRECTS) {
            throw new Error(`重定向次数过多或缺少目标地址 (${status})`);
          }
          target = await redirectTarget(location);
          continue;
        }
        rawText = pinnedRes.bodyText;
        break;
      }

      const res = await fetchImpl(target.url.href, {
        method: "GET",
        redirect: "manual",
        headers: reqHeaders,
        signal: combinedSignal,
      });
      status = res.status;
      respHeaders = res.headers;

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel?.().catch(() => {});
        if (params.allowRedirects === false) throw new Error("本次读取不允许重定向");
        if (!location || hop === WEB_FETCH_MAX_REDIRECTS) {
          throw new Error(`重定向次数过多或缺少目标地址 (${res.status})`);
        }
        target = await redirectTarget(location);
        continue;
      }
      if (res.ok) {
        const ct = (res.headers.get("content-type") || "text/plain").split(";")[0].trim().toLowerCase();
        if (!/^(text\/|application\/(json|xml|xhtml\+xml|javascript|ld\+json|rss\+xml|atom\+xml))/.test(ct)) {
          await res.body?.cancel?.().catch(() => {});
          throw new Error(`不支持的网页内容类型：${ct}（仅支持网页 HTML / 纯文本 / JSON / XML）`);
        }
        rawText = await readBoundedResponseText(res, WEB_FETCH_MAX_BYTES);
      } else {
        await res.body?.cancel?.().catch(() => {});
      }
      break;
    }

    if (!respHeaders) throw new Error("未收到网页响应");
    if (status < 200 || status >= 300) {
      throw new Error(`网页请求失败 (HTTP ${status})`);
    }

    const contentType = (respHeaders.get("content-type") || "text/plain").split(";")[0].trim().toLowerCase();
    if (
      !/^(text\/|application\/(json|xml|xhtml\+xml|javascript|ld\+json|rss\+xml|atom\+xml))/.test(contentType)
    ) {
      throw new Error(`不支持的网页内容类型：${contentType}（仅支持网页 HTML / 纯文本 / JSON / XML）`);
    }

    let title = "";
    let readable = rawText.trim();
    if (contentType.includes("html")) {
      const parsed = extractReadableTextFromHtml(rawText);
      title = parsed.title;
      readable = parsed.text;
    }

    const truncated = readable.length > maxChars;
    const finalText = truncated ? `${safeSliceUtf16(readable, 0, maxChars)}\n…（网页正文已截断）` : readable;

    return {
      url: params.url,
      finalUrl: target.url.href,
      status,
      contentType,
      title,
      text: finalText,
      truncated,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ExtraWorkspaceToolContext {
  projectRoot: string;
  authorizedLocalPaths?: ReadonlySet<string>;
  documentScopes?: ReadonlyMap<string, DocumentScope>;
  dataDir?: string | null;
  permissionPolicy?: PermissionPolicy;
  fetchImpl?: typeof fetch;
  proxyEnabled?: boolean;
  resolveProxyActive?: (targetUrl: string) => Promise<boolean>;
  verifyProxyDns?: boolean;
  signal?: AbortSignal;
  permit: (request: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onBeforeWrite?: (path: string) => Promise<void>;
  onWrite: (path: string) => void;
}

export async function executeExtraWorkspaceTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ExtraWorkspaceToolContext
): Promise<ApiToolExecResult | null> {
  if (name === "veloom_read_document") {
    return readDocumentTool(args, {
      projectRoot: ctx.projectRoot,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      documentScopes: ctx.documentScopes,
      trustedExternalReadDirs: ctx.permissionPolicy?.trustedExternalReadDirs,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      dataDir: ctx.dataDir,
      signal: ctx.signal,
    });
  }

  if (name === "edit_project_file") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const batchEdits = Array.isArray(args.edits)
      ? (args.edits as Array<{ oldText: string; newText: string; replaceAll?: boolean }>)
      : null;
    const oldText = typeof args.oldText === "string" ? args.oldText : "";
    const newText = typeof args.newText === "string" ? args.newText : "";
    const replaceAll = Boolean(args.replaceAll);
    if (!rawPath || (!batchEdits && !oldText)) {
      return { outputText: "请提供有效的文件路径 path 以及 oldText/newText 或 edits 数组", isError: true };
    }
    const rawProt = isProtectedSensitiveFile(rawPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (rawProt.protected) {
      return { outputText: `拒绝修改受保护敏感文件（命中规则「${rawProt.matchedRule}」）`, isError: true };
    }
    const targetPath = await resolveProjectPath(ctx.projectRoot, rawPath);
    const resolvedProt = isProtectedSensitiveFile(targetPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (resolvedProt.protected) {
      return {
        outputText: `拒绝修改受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`,
        isError: true,
      };
    }
    const current = await readEditableText(targetPath);
    const applied = batchEdits
      ? applyMultiHunkTextEdits(current.content, batchEdits)
      : applyTolerantTextEdit(current.content, oldText, newText, replaceAll);
    if (!applied.ok) {
      return { outputText: applied.error, isError: true };
    }
    const label = relative(ctx.projectRoot, targetPath);
    if (
      !(await ctx.permit({
        kind: "edit",
        title: t("rt.perm.editFileTitle", { label }),
        summary: t("rt.perm.editFileSummary", { label, count: applied.replacements }),
        file: { path: targetPath, create: false },
        permKey: `edit::${label}`,
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();
    await ctx.onBeforeWrite?.(targetPath);
    await saveEditableText(ctx.projectRoot, targetPath, applied.nextContent, current.revision);
    ctx.onWrite(targetPath);
    const diffs = batchEdits
      ? batchEdits.slice(0, 8).map((h) => ({
          path: targetPath,
          oldText: safeSliceUtf16(String(h.oldText ?? ""), 0, 1500),
          newText: safeSliceUtf16(String(h.newText ?? ""), 0, 1500),
        }))
      : [
          {
            path: targetPath,
            oldText: safeSliceUtf16(oldText, 0, 3000),
            newText: safeSliceUtf16(newText, 0, 3000),
          },
        ];
    return {
      outputText: JSON.stringify({
        ok: true,
        path: targetPath,
        relativePath: label,
        replacements: applied.replacements,
      }),
      locations: [{ path: targetPath }],
      diffs,
    };
  }

  if (name === "search_project_files") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { outputText: "请提供搜索关键词 query", isError: true };
    const maxResults = Math.max(1, Math.min(100, Number(args.maxResults) || 40));
    const res = await searchProjectContent(ctx.projectRoot, query, {
      regex: Boolean(args.regex),
      caseSensitive: Boolean(args.caseSensitive),
      ...(typeof args.glob === "string" && args.glob.trim() ? { glob: args.glob.trim() } : {}),
      ...(typeof args.subdir === "string" && args.subdir.trim() ? { subdir: args.subdir.trim() } : {}),
      ...(typeof args.contextLines === "number" ? { contextLines: args.contextLines } : {}),
      ...(args.filesOnly === true ? { filesOnly: true } : {}),
      maxMatches: maxResults + 20,
    });
    const safeMatches: Array<{ path: string; line: number; preview: string; location?: unknown }> = [];
    for (const file of res.files) {
      if (
        isProtectedSensitiveFile(file.relativePath, ctx.permissionPolicy?.protectedFilePatterns).protected
      ) {
        continue;
      }
      for (const m of file.matches) {
        safeMatches.push({
          path: file.relativePath,
          line: m.line,
          preview: m.text,
          location: m.location,
        });
        if (safeMatches.length >= maxResults) break;
      }
      if (safeMatches.length >= maxResults) break;
    }
    return {
      outputText: JSON.stringify(
        {
          query,
          engine: res.engine,
          totalReturned: safeMatches.length,
          truncated: res.truncated || safeMatches.length >= maxResults,
          matches: safeMatches,
        },
        null,
        2
      ),
    };
  }

  if (name === "web_fetch") {
    const url = typeof args.url === "string" ? args.url.trim() : "";
    if (!url) return { outputText: "请提供有效的 http/https URL", isError: true };
    const resolveHopProxyActive = (targetUrl: string) =>
      resolveEffectiveProxyActive({
        targetUrl,
        proxyEnabled: ctx.proxyEnabled,
        resolveProxyActive: ctx.resolveProxyActive,
      });
    const result = await fetchPublicWebPage({
      url,
      maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
      fetchImpl: ctx.fetchImpl,
      pinResolvedIp: true,
      verifyProxyDns: ctx.verifyProxyDns,
      allowProxyDnsFallback: false,
      resolveProxyActive: resolveHopProxyActive,
      signal: ctx.signal,
    });
    return {
      outputText: JSON.stringify(result, null, 2),
    };
  }

  if (name === "veloom_edit_xlsx" || name === "veloom_edit_docx") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const ops = Array.isArray(args.ops) ? args.ops : [];
    if (!rawPath || ops.length === 0) {
      return { outputText: "请提供有效的文件路径 path 与非空的 ops 操作列表", isError: true };
    }
    const rawProt = isProtectedSensitiveFile(rawPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (rawProt.protected) {
      return { outputText: `拒绝修改受保护敏感文件（命中规则「${rawProt.matchedRule}」）`, isError: true };
    }
    const targetPath = await resolveProjectPath(ctx.projectRoot, rawPath);
    const resolvedProt = isProtectedSensitiveFile(targetPath, ctx.permissionPolicy?.protectedFilePatterns);
    if (resolvedProt.protected) {
      return {
        outputText: `拒绝修改受保护敏感文件（命中规则「${resolvedProt.matchedRule}」）`,
        isError: true,
      };
    }
    const label = relative(ctx.projectRoot, targetPath);
    const grant = ctx.documentScopes?.get(targetPath);
    const recheck = await guardDocumentEdit(ctx.projectRoot, rawPath, targetPath, grant, ctx.signal);
    const empty = name === "veloom_edit_xlsx" && emptyAppendResult(ops);
    if (empty) return { isError: true, outputText: JSON.stringify({ ...empty, relativePath: label }) };
    const formatLabel = name === "veloom_edit_xlsx" ? "Excel (.xlsx)" : "Word (.docx)";
    if (
      !(await ctx.permit({
        kind: "edit",
        title: `原地修改 ${formatLabel}：${label}`,
        summary: [label, await officeEditPreview(targetPath, ops)].filter(Boolean).join("\n"),
        file: { path: targetPath, create: false },
        permKey: `office_edit::${label}`,
        onceOnly: true,
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();
    await ctx.onBeforeWrite?.(targetPath);
    const res =
      name === "veloom_edit_xlsx"
        ? await editXlsxInPlace(targetPath, ops as XlsxEditOp[], recheck)
        : await editDocxInPlace(targetPath, ops as DocxEditOp[], recheck);
    if (!res.written)
      return {
        isError: true,
        outputText: JSON.stringify({ ...res, ok: false, relativePath: label, changed: false }),
      };
    if (grant && ctx.documentScopes?.get(targetPath) === grant) Object.assign(grant, res.written);
    ctx.onWrite(targetPath);
    return {
      outputText: JSON.stringify({ ...res, relativePath: label }, null, 2),
      locations: [{ path: targetPath }],
    };
  }

  return executeOfficeExtraWorkspaceTool(name, args, ctx);
}
