import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { relative } from "node:path";
import type { ApiToolDefinition, ApiToolExecResult } from "../../../packages/acp-gateway/src/Index.js";
import { readStructuredDocument, resolveAuthorizedReadTarget } from "@veloom/shared/DocumentReader.js";
import {
  readEditableText,
  resolveProjectPath,
  saveEditableText,
} from "../../../packages/shared/src/ProjectFiles.js";
import type { PermissionPolicy } from "../../../packages/shared/src/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { editDocxInPlace, editXlsxInPlace, type DocxEditOp, type XlsxEditOp } from "./OfficeInPlaceEditor.js";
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

export const EXTRA_WORKSPACE_TOOLS: ApiToolDefinition[] = [
  {
    name: "veloom_read_document",
    kind: "read",
    description:
      "Read structured plain text from PDF (.pdf), Word (.docx/.doc), PowerPoint (.pptx), Excel/CSV (.xlsx/.csv/.tsv), MindMap (.vmap), or long UTF-8 text files inside the project or user-attached chat files, supporting page/slide ranges, worksheet selection, and character offset pagination.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative project path or absolute path of a user-attached local file",
        },
        startPage: {
          type: "number",
          description: "Optional 1-based start page/slide number (for .pdf and .pptx)",
        },
        endPage: {
          type: "number",
          description: "Optional 1-based end page/slide number (for .pdf and .pptx)",
        },
        sheet: {
          type: "string",
          description: "Optional worksheet tab name (for .xlsx)",
        },
        offset: {
          type: "number",
          description: "Optional 0-based character offset for reading subsequent chunks of long files",
        },
        maxChars: {
          type: "number",
          description: "Maximum characters to return in this chunk (default 16000, max 32000)",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_project_file",
    kind: "edit",
    description:
      "Perform a targeted in-place text replacement inside an existing UTF-8 project file without overwriting unrelated content. Fails safely if oldText is missing or ambiguous (unless replaceAll=true).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute path inside the current project" },
        oldText: { type: "string", description: "Exact existing text snippet to find and replace" },
        newText: { type: "string", description: "Replacement text" },
        replaceAll: {
          type: "boolean",
          description: "Replace all occurrences (default false; requires unique match when false)",
        },
      },
      required: ["path", "oldText", "newText"],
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
      "Read a public HTTP/HTTPS web page or text/JSON resource and return clean extracted readable text (read-only; blocks local/private network addresses).",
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
              value: { type: "string", description: "Cell value (string, number, boolean, or '=FORMULA')" },
              formula: {
                type: "string",
                description: "Optional explicit Excel formula without or with leading '='",
              },
              headers: { type: "array", items: { type: "string" } },
              rows: { type: "array", items: { type: "array", items: { type: "string" } } },
              newName: { type: "string", description: "New worksheet name (for rename_sheet)" },
              beforeRow: {
                type: "number",
                description: "1-based row before which rows are inserted (for insert_rows)",
              },
              startRow: { type: "number", description: "1-based start row (for delete_rows or insert_rows)" },
              count: { type: "number", description: "Row count to delete (default 1)" },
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
      "Edit an existing Word (.docx) document in place inside the current project while preserving original layout, styles, tables, headers, and footers (supports cross-run text replacement and appending paragraphs).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative or absolute path to an existing .docx file inside the project",
        },
        ops: {
          type: "array",
          description: "Ordered edit operations: replace_text or append_paragraph",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["replace_text", "append_paragraph"] },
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
              text: { type: "string", description: "Paragraph text to append (for append_paragraph)" },
              headingLevel: { type: "integer", description: "Optional heading level (1, 2, or 3)" },
              heading: { type: "string", description: "Optional heading alias (e.g. h1, h2, h3, Heading1)" },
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

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    const octets = v4Part.split(".").map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4String(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const zoneIdx = ip.indexOf("%");
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const kind = isIP(clean);
  if (kind === 4) return isPrivateOrReservedIpv4(clean);
  if (kind === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // Unspecified :: and loopback ::1
    if (allZeroPrefix6 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-compatible ::a.b.c.d
    if (allZeroPrefix6 && (g[6] !== 0 || g[7] !== 0)) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
    }
    // IPv4-mapped ::ffff:a.b.c.d / ::ffff:7f00:1
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
    }
    // IPv4-translated ::ffff:0:a.b.c.d
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
    }
    // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 1) return true;
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateOrReservedIpv4(groupsToIpv4String(g[6]!, g[7]!));
      }
    }
    // 6to4 2002::/16 (embeds IPv4 in g[1], g[2])
    if (g[0] === 0x2002) {
      return isPrivateOrReservedIpv4(groupsToIpv4String(g[1]!, g[2]!));
    }
    // Teredo 2001:0000::/32 and documentation 2001:db8::/32
    if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;
    // Unique local fc00::/7
    if ((g[0]! & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((g[0]! & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export type LookupAddressesFn = (hostname: string) => Promise<Array<{ address: string }>>;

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
  allowProxyDnsFallback = false
): Promise<{ url: URL; pinnedAddress?: string }> {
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
  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(`出于安全限制，域名「${host}」解析到内网/保留地址 (${entry.address})，已拒绝访问`);
    }
  }
  return { url: parsed, pinnedAddress: resolved[0]!.address };
}

export async function assertSafePublicHttpUrl(
  rawUrl: string,
  lookupImpl: LookupAddressesFn = defaultLookup
): Promise<URL> {
  return (await resolveSafePublicHttpTarget(rawUrl, lookupImpl, false)).url;
}

async function pinnedDirectHttpGet(
  targetUrl: URL,
  pinnedAddress: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number
): Promise<{ status: number; headers: Headers; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const family = isIP(pinnedAddress) === 6 ? 6 : 4;
    const req = reqFn(
      targetUrl,
      {
        method: "GET",
        headers,
        family,
        ...(isHttps ? { servername: targetUrl.hostname.replace(/^\[|\]$/g, "") } : {}),
        lookup: ((
          _hostname: string,
          opts: { all?: boolean } | number | undefined,
          cb: (...args: unknown[]) => void
        ) => {
          if (typeof opts === "object" && opts?.all) {
            cb(null, [{ address: pinnedAddress, family }]);
          } else {
            cb(null, pinnedAddress, family);
          }
        }) as NonNullable<Parameters<typeof httpsRequest>[1]["lookup"]>,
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
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (total + buf.byteLength > maxBytes) {
            const slice = buf.subarray(0, Math.max(0, maxBytes - total));
            if (slice.byteLength > 0) chunks.push(slice);
            total = maxBytes;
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
          if (total >= maxBytes) return;
          reject(err);
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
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
  if (!oldText) {
    return { ok: false, error: "oldText 不能为空" };
  }
  const occurrences = content.split(oldText).length - 1;
  if (occurrences === 0) {
    return {
      ok: false,
      error: "未在文件中找到完全匹配的 oldText，请先用 read_project_file 核对原文（含缩进与换行）后重试。",
    };
  }
  if (occurrences > 1 && !replaceAll) {
    return {
      ok: false,
      error: `oldText 在文件中匹配到 ${occurrences} 处，为避免误改已中止。请提供更长的上下文使匹配唯一，或显式设置 replaceAll: true。`,
    };
  }
  const nextContent = replaceAll
    ? content.split(oldText).join(newText)
    : content.replace(oldText, () => newText);
  return { ok: true, nextContent, replacements: replaceAll ? occurrences : 1 };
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
  allowProxyDnsFallback?: boolean;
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
    let target = await resolveSafePublicHttpTarget(
      params.url,
      params.lookupImpl,
      Boolean(params.allowProxyDnsFallback)
    );
    let status = 0;
    let respHeaders: Headers | null = null;
    let rawText = "";
    const usePinnedSocket = Boolean(params.pinResolvedIp && !params.allowProxyDnsFallback);

    for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop += 1) {
      if (usePinnedSocket && target.pinnedAddress) {
        const pinnedRes = await pinnedDirectHttpGet(
          target.url,
          target.pinnedAddress,
          reqHeaders,
          combinedSignal,
          WEB_FETCH_MAX_BYTES
        );
        status = pinnedRes.status;
        respHeaders = pinnedRes.headers;
        if (status >= 300 && status < 400) {
          const location = respHeaders.get("location");
          if (!location || hop === WEB_FETCH_MAX_REDIRECTS) {
            throw new Error(`重定向次数过多或缺少目标地址 (${status})`);
          }
          const nextUrl = new URL(location, target.url).href;
          target = await resolveSafePublicHttpTarget(
            nextUrl,
            params.lookupImpl,
            Boolean(params.allowProxyDnsFallback)
          );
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
        if (!location || hop === WEB_FETCH_MAX_REDIRECTS) {
          throw new Error(`重定向次数过多或缺少目标地址 (${res.status})`);
        }
        const nextUrl = new URL(location, target.url).href;
        target = await resolveSafePublicHttpTarget(
          nextUrl,
          params.lookupImpl,
          Boolean(params.allowProxyDnsFallback)
        );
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
    const finalText = truncated ? `${readable.slice(0, maxChars)}\n…（网页正文已截断）` : readable;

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
  dataDir?: string | null;
  permissionPolicy?: PermissionPolicy;
  fetchImpl?: typeof fetch;
  proxyEnabled?: boolean;
  signal?: AbortSignal;
  permit: (request: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onWrite: (path: string) => void;
}

export async function executeExtraWorkspaceTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ExtraWorkspaceToolContext
): Promise<ApiToolExecResult | null> {
  if (name === "veloom_read_document") {
    const targetPath = await resolveAuthorizedReadTarget({
      rawPath: String(args.path ?? ""),
      projectRoot: ctx.projectRoot,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      trustedExternalReadDirs: ctx.permissionPolicy?.trustedExternalReadDirs,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      dataDir: ctx.dataDir,
    });
    const docRes = await readStructuredDocument({
      filePath: targetPath,
      startPage: typeof args.startPage === "number" ? args.startPage : undefined,
      endPage: typeof args.endPage === "number" ? args.endPage : undefined,
      sheet: typeof args.sheet === "string" ? args.sheet : undefined,
      offset: typeof args.offset === "number" ? args.offset : undefined,
      maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
    });
    return {
      outputText: JSON.stringify(docRes, null, 2),
      locations: [{ path: targetPath }],
    };
  }

  if (name === "edit_project_file") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const oldText = typeof args.oldText === "string" ? args.oldText : "";
    const newText = typeof args.newText === "string" ? args.newText : "";
    const replaceAll = Boolean(args.replaceAll);
    if (!rawPath || !oldText) {
      return { outputText: "请提供有效的文件路径 path 与要替换的原文 oldText", isError: true };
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
    const applied = applyTargetedTextEdit(current.content, oldText, newText, replaceAll);
    if (!applied.ok) {
      return { outputText: applied.error, isError: true };
    }
    const label = relative(ctx.projectRoot, targetPath);
    if (
      !(await ctx.permit({
        kind: "edit",
        title: `局部修改文件：${label}`,
        summary: `在「${label}」中替换 ${applied.replacements} 处文本`,
        permKey: `edit::${label}`,
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();
    await saveEditableText(ctx.projectRoot, targetPath, applied.nextContent, current.revision);
    ctx.onWrite(targetPath);
    return {
      outputText: JSON.stringify({
        ok: true,
        path: targetPath,
        relativePath: label,
        replacements: applied.replacements,
      }),
      locations: [{ path: targetPath }],
      diffs: [{ path: targetPath, oldText: oldText.slice(0, 3000), newText: newText.slice(0, 3000) }],
    };
  }

  if (name === "search_project_files") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { outputText: "请提供搜索关键词 query", isError: true };
    const maxResults = Math.max(1, Math.min(100, Number(args.maxResults) || 40));
    const res = await searchProjectContent(ctx.projectRoot, query, {
      regex: Boolean(args.regex),
      caseSensitive: Boolean(args.caseSensitive),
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
    const proxyActive = Boolean(
      ctx.proxyEnabled || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY
    );
    const result = await fetchPublicWebPage({
      url,
      maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
      fetchImpl: ctx.fetchImpl,
      pinResolvedIp: !proxyActive,
      allowProxyDnsFallback: proxyActive,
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
    const formatLabel = name === "veloom_edit_xlsx" ? "Excel (.xlsx)" : "Word (.docx)";
    if (
      !(await ctx.permit({
        kind: "edit",
        title: `原地修改 ${formatLabel}：${label}`,
        summary: `对现有文件「${label}」执行 ${ops.length} 项定向修改（保留原版式）`,
        permKey: `office_edit::${label}`,
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();
    const res =
      name === "veloom_edit_xlsx"
        ? await editXlsxInPlace(targetPath, ops as XlsxEditOp[])
        : await editDocxInPlace(targetPath, ops as DocxEditOp[]);
    ctx.onWrite(targetPath);
    return {
      outputText: JSON.stringify({ ...res, relativePath: label }, null, 2),
      locations: [{ path: targetPath }],
    };
  }

  return executeOfficeExtraWorkspaceTool(name, args, ctx);
}
