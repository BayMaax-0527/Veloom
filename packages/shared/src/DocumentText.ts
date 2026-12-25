import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { parseVeloomChartBlock, summarizeVeloomChartText } from "./charts/ChartSchema.js";
import type { DocumentContent, DocumentReadOptions } from "./DocumentReadContract.js";
import { linkedFigure } from "./DocumentVisual.js";
import {
  collectBranchIds,
  MIND_MAP_BRANCH_ERROR,
  parseMindMapJson,
  serializeMindMapToPlaybook,
  validMindMapBranch,
} from "./Mindmap.js";

function empty(kind: DocumentContent["kind"]): DocumentContent {
  return { kind, text: "", location: "", catalog: [], unavailable: [], figures: [] };
}

export async function readMap(opts: DocumentReadOptions) {
  const content = empty("mindmap");
  const raw = await readFile(opts.filePath, { encoding: "utf8", signal: opts.signal });
  const doc = parseMindMapJson(raw, basename(opts.filePath));
  if (opts.allowedNodeIds && !validMindMapBranch(doc, opts.allowedNodeIds))
    throw new Error(MIND_MAP_BRANCH_ERROR);
  const permitted = opts.allowedNodeIds ?? [doc.rootId];
  const accessible = collectBranchIds(doc, permitted);
  const selected = opts.nodeIds ?? permitted;
  if (!selected.length || selected.some((id) => !accessible.has(id))) throw new Error(MIND_MAP_BRANCH_ERROR);
  const visible = collectBranchIds(doc, selected);
  const stack = [...permitted].reverse();
  const visited = new Set<string>();
  const refs = new Set<string>();
  const imageNumbers = new Map<string, number>();
  let number = 0;
  while (stack.length) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = doc.nodes[id];
    stack.push(...[...node.children].reverse());
    const show = visible.has(id);
    if (show) content.catalog.push(`${node.id}: ${node.label}`);
    if (node.image) {
      number++;
      if (show) {
        imageNumbers.set(id, number);
        content.figures.push(
          linkedFigure(opts, number, node.image, `node:${node.id} ${node.imageName || node.label}`)
        );
      }
    }
    for (const path of [
      ...(node.refs ?? []).filter((r) => r.kind === "file").map((r) => r.target),
      node.filePath,
    ]) {
      if (!path || refs.has(path) || !isPicture(path)) continue;
      refs.add(path);
      number++;
      if (show) content.figures.push(linkedFigure(opts, number, path, `node:${node.id} ${node.label}`));
    }
  }
  content.location = "nodes:" + JSON.stringify(selected);
  content.text = serializeMindMapToPlaybook(doc, selected, {
    formatImageMarker: (n) => `[视觉图片 #${imageNumbers.get(n.id)}: ${n.imageName || n.label}]`,
  });
  return content;
}

function isPicture(target: string) {
  return /\.(?:png|jpe?g|gif|webp)(?:[?#]|$)/i.test(target);
}
function destination(raw: string) {
  return /^<([^>]+)>/.exec(raw.trim())?.[1] ?? raw.trim().split(/\s/)[0];
}

function markdownScanner(opts: DocumentReadOptions, content: DocumentContent) {
  let fence = "";
  let number = 0;
  const references = new Set<string>();
  return (line: string, n: number, selected: boolean) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      return line;
    }
    if (fence) return line;
    if (selected && /^#{1,6}\s/.test(line)) content.catalog.push(`line:${n} ${line.trim()}`);
    function image(target: string, label: string) {
      number++;
      if (selected) content.figures.push(linkedFigure(opts, number, target, `line:${n} ${label}`));
    }
    for (const match of line.matchAll(/!\[([^\]]*)\]\(([^)\n]+)\)/g)) {
      image(destination(match[2]), match[1]);
    }
    for (const match of line.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(["'])([^"']+)\1[^>]*>/gi)) {
      const alt = /\balt\s*=\s*(["'])([^"']*)\1/i.exec(match[0])?.[2];
      image(match[2], alt ?? "img");
    }
    for (const match of line.matchAll(/(?<!!)\[([^\]]+)\]\(([^)\n]+)\)/g)) {
      const path = destination(match[2]);
      if (!references.has(path) && isPicture(path)) {
        references.add(path);
        image(path, match[1]);
      }
    }
    return line.replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[内嵌图片]");
  };
}

// Retain the caller's window plus one UTF-16 unit for safe surrogate boundaries.
// Keep counting through EOF so neither a full window nor a chunk boundary becomes a false endpoint.
export class DocumentTextWindow {
  private readonly offset: number;
  private readonly last: number;
  private readonly pieces: string[] = [];
  length = 0;
  constructor(opts: DocumentReadOptions) {
    this.offset = opts.offset ?? 0;
    this.last = this.offset + (opts.maxChars ?? Infinity);
  }
  write(text: string) {
    if (this.length < this.last && this.length + text.length > this.offset) {
      this.pieces.push(text.slice(Math.max(0, this.offset - this.length), this.last - this.length + 1));
    }
    this.length += text.length;
  }
  finish(content: DocumentContent) {
    content.totalChars = this.length;
    content.offset = this.offset;
    content.text = this.pieces.join("");
  }
}

class MidStreamTextEncodingFallbackError extends Error {
  constructor() {
    super("MID_STREAM_TEXT_GB18030_FALLBACK");
  }
}

function sniffBomEncoding(chunk: Uint8Array): "utf-16le" | "utf-16be" | "utf-8" | null {
  if (chunk.length >= 2) {
    if (chunk[0] === 0xff && chunk[1] === 0xfe) return "utf-16le";
    if (chunk[0] === 0xfe && chunk[1] === 0xff) return "utf-16be";
  }
  if (chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
    return "utf-8";
  }
  return null;
}

async function readTextWithEncoding(
  opts: DocumentReadOptions,
  markdown: boolean,
  forcedEncoding?: "gb18030"
) {
  const content = empty("text");
  const scan = markdown ? markdownScanner(opts, content) : undefined;
  let decode: TextDecoder | null = forcedEncoding ? new TextDecoder(forcedEncoding, { fatal: true }) : null;
  let optimisticUtf8 = false;
  let processedFirst = false;
  let sawAnyText = false;
  const output = new DocumentTextWindow(opts);
  const start = opts.startLine ?? 1;
  const isRead = opts.mode === "read" && opts.layer !== "image";
  let n = 0,
    chars = 0;
  let pendingCr = false;
  const lineParts: string[] = [];
  let partial = false;
  let tail = "";
  function consume(part: string, end: boolean) {
    if (!partial) n++;
    partial = !end;
    const selected = n >= start && (!opts.endLine || n <= opts.endLine);
    if (scan) {
      if (!end) {
        lineParts.push(part);
        return;
      }
      if (lineParts.length) {
        lineParts.push(part);
        part = lineParts.join("");
        lineParts.length = 0;
      }
      part = scan(part, n, selected);
    }
    if (!selected) return;
    if (isRead) output.write(part);
    if (opts.mode === "search" && opts.query) {
      const text = tail + part;
      let position = -1;
      while ((position = text.indexOf(opts.query, position + 1)) >= 0) {
        const offset = chars - tail.length + position;
        const previousLines =
          position >= tail.length ? 0 : (tail.slice(position).match(/\r\n|\r|\n/g)?.length ?? 0);
        output.write(`${output.length ? "\n" : ""}offset:${offset} line:${n - previousLines}`);
      }
      tail = opts.query.length > 1 ? text.slice(1 - opts.query.length) : "";
    }
    chars += part.length;
  }
  function processText(rawText: string, final = false) {
    let text = rawText;
    if (!sawAnyText && text.length > 0) {
      sawAnyText = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    if (text.includes("\0")) throw new Error("暂不支持按文本解析二进制内容");
    if (pendingCr) text = "\r" + text;
    pendingCr = !final && text.endsWith("\r");
    if (pendingCr) text = text.slice(0, -1);
    let begin = 0;
    for (const m of text.matchAll(/\r\n|\n|\r/g)) {
      const end = m.index + m[0].length;
      consume(text.slice(begin, end), true);
      begin = end;
    }
    if (begin < text.length || (final && partial)) consume(text.slice(begin), final);
  }
  for await (const rawChunk of createReadStream(opts.filePath, { signal: opts.signal })) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (!decode) {
      const sniffed = sniffBomEncoding(chunk);
      if (sniffed === "utf-16le" || sniffed === "utf-16be") {
        decode = new TextDecoder(sniffed, { fatal: false, ignoreBOM: false });
      } else if (sniffed === "utf-8") {
        decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
      } else {
        decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
        optimisticUtf8 = true;
      }
    }
    let decoded: string;
    try {
      decoded = decode.decode(chunk, { stream: true });
    } catch (e) {
      if (e instanceof TypeError && optimisticUtf8) {
        if (!processedFirst) {
          optimisticUtf8 = false;
          decode = new TextDecoder("gb18030", { fatal: true });
          decoded = decode.decode(chunk, { stream: true });
        } else {
          throw new MidStreamTextEncodingFallbackError();
        }
      } else {
        throw e;
      }
    }
    processedFirst = true;
    processText(decoded);
  }
  if (decode) {
    let tailText: string;
    try {
      tailText = decode.decode();
    } catch (e) {
      if (e instanceof TypeError && optimisticUtf8) {
        throw new MidStreamTextEncodingFallbackError();
      }
      throw e;
    }
    processText(tailText, true);
  }
  if ((opts.startLine && start > n) || (opts.endLine && (opts.endLine < start || opts.endLine > n)))
    throw new Error(`超出原文范围（共 ${n} 行）`);
  content.totalLines = n;
  content.location = n ? `lines:${start}-${opts.endLine ?? n}` : "empty";
  content.catalog.unshift(`${n} lines, selection: ${chars} UTF-16 characters`);
  if (isRead || opts.mode === "search") output.finish(content);
  return content;
}

// Keep physical endings, including a CRLF split across chunks. Plain text streams even when
// there are no line breaks. Markdown needs an entire logical line to resolve its inline links.
export async function readText(opts: DocumentReadOptions, markdown: boolean) {
  try {
    return await readTextWithEncoding(opts, markdown);
  } catch (err) {
    if (err instanceof MidStreamTextEncodingFallbackError) {
      return await readTextWithEncoding(opts, markdown, "gb18030");
    }
    throw err;
  }
}

export async function readChart(opts: DocumentReadOptions) {
  const content = empty("chart");
  const raw = await readFile(opts.filePath, { encoding: "utf8", signal: opts.signal });
  const parsed = parseVeloomChartBlock(raw);
  content.location = "chart:1";
  if (parsed) {
    content.catalog.push(
      `chart:${parsed.definition.type} ${parsed.title}`,
      ...parsed.data.fields.map((f) => `field:${f.id} ${f.name} (${f.type})`)
    );
    content.text = summarizeVeloomChartText(parsed);
  } else {
    content.catalog.push(`chart:raw ${basename(opts.filePath)}`);
    content.text = raw;
  }
  return content;
}
