import { getActiveLocale, t } from "@veloom/shared/I18n.js";
import {
  type MindMapDocument,
  type MindMapNode,
  sanitizeMindMapWebUrl,
  serializeMindMapToPlaybook,
} from "@veloom/shared/Mindmap.js";
import { getVeloomClient, tryGetVeloomClient } from "../../services/VeloomClient.js";
import {
  branchPath,
  branchStyle,
  labelBacking,
  crossPath,
  frameBounds,
  layoutMindMap,
  type MindMapBox,
  pathMidpoint,
} from "./Layout.js";

export type MindMapExportFormat = "png" | "pdf" | "html" | "markdown";

function escapeXml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function measureWidth(text: string, font: string): number {
  if (typeof document === "undefined") return text.length * 14;
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return text.length * 14;
  ctx.font = font;
  return ctx.measureText(text).width;
}

function renderPaintedTextSvg(node: MindMapNode, b: MindMapBox, defaultInk: string): string {
  const fontSize = b.depth === 0 ? 19 : b.depth === 1 ? 15 : 13.5;
  const weight = b.depth < 2 ? 600 : 400;
  const font = `${weight} ${fontSize}px -apple-system, 'PingFang SC', sans-serif`;
  const room = Math.max(60, b.w - 20 - (node.url || node.filePath ? 14 : 0));
  const lines: Array<Array<{ ch: string; w: number; color?: string; highlight?: string }>> = [[]];
  let curW = 0;
  let charIndex = 0;

  for (const ch of node.label) {
    const w = measureWidth(ch, font);
    if (curW + w > room && lines[lines.length - 1].length > 0) {
      lines.push([]);
      curW = 0;
    }
    const mark = node.marks?.[charIndex] ?? null;
    lines[lines.length - 1].push({
      ch,
      w,
      color: mark?.color,
      highlight: labelBacking(b.depth === 0, mark?.color, mark?.highlight),
    });
    curW += w;
    charIndex += ch.length;
  }

  return lines
    .map((line, lineIdx) => {
      let x = b.x - line.reduce((acc, item) => acc + item.w, 0) / 2;
      const y = b.y + (node.image ? 35 : 0) + (lineIdx - (lines.length - 1) / 2) * 21 + fontSize * 0.35;
      return line
        .map(({ ch, w, color, highlight }) => {
          const left = x;
          x += w;
          const bg = highlight
            ? `<rect x="${left}" y="${y - fontSize}" width="${w + 0.2}" height="${fontSize + 3}" fill="${escapeXml(highlight)}"/>`
            : "";
          const ink = color || (highlight ? "#22262b" : defaultInk);
          return `${bg}<text x="${left}" y="${y}" font-size="${fontSize}" font-weight="${weight}" fill="${escapeXml(ink)}">${escapeXml(ch)}</text>`;
        })
        .join("");
    })
    .join("");
}

export function resolveMindMapImageAbsPath(
  rawImage: string,
  filePath?: string | null,
  projectRoot?: string | null
): string | null {
  const trimmed = (rawImage || "").trim();
  if (!trimmed || !projectRoot) return null;
  if (/^(?:data:|https?:|veloom-media:|blob:)/i.test(trimmed)) return null;
  const clean = trimmed.split(/[?#]/)[0] || "";
  if (!clean || clean.includes("\\") || clean.startsWith("/")) return null;
  const normRoot = projectRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const isWinDrive = /^[A-Za-z]:(?:\/|$)/.test(normRoot);
  const preferDocDir = clean.startsWith("./") || clean.startsWith("../");
  const normFile = filePath?.replaceAll("\\", "/");
  const baseDir = preferDocDir && normFile ? normFile.replace(/\/[^/]+$/, "") : normRoot;
  const combined = `${baseDir}/${clean}`.split("/");
  const stack: string[] = [];
  for (const seg of combined) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > (isWinDrive ? 1 : 0)) stack.pop();
    } else stack.push(seg);
  }
  const resolved = isWinDrive ? stack.join("/") : `/${stack.join("/")}`;
  if (resolved !== normRoot && !resolved.startsWith(`${normRoot}/`)) return null;
  return resolved;
}

export function buildMindMapSvg(
  doc: MindMapDocument,
  resolvedImages?: Map<string, string>
): { w: number; h: number; xml: string } {
  const geo = layoutMindMap(doc);
  const all = Array.from(geo.boxes.values());
  const bounds = frameBounds(
    all.map((b) => b.node.id),
    geo.boxes
  ) ?? { x: -120, y: -60, w: 240, h: 120 };
  const pad = 80;
  let leftEdge = bounds.x;
  let rightEdge = bounds.x + bounds.w;
  const edgeLabels: string[] = [];

  const addLabel = (pathD: string, text?: string) => {
    if (!text) return;
    const pt = pathMidpoint(pathD);
    const half = measureWidth(text, "12px -apple-system, 'PingFang SC', sans-serif") / 2 + 6;
    leftEdge = Math.min(leftEdge, pt.x - half);
    rightEdge = Math.max(rightEdge, pt.x + half);
    edgeLabels.push(
      `<text x="${pt.x}" y="${pt.y}" text-anchor="middle" dominant-baseline="central" fill="#25282d" font-size="12" stroke="white" stroke-width="4" paint-order="stroke">${escapeXml(text)}</text>`
    );
  };

  const drawPath = (d: string, stroke: string, width: number, dash = "") =>
    `<path d="${d}" stroke="${stroke}" stroke-width="${width}" fill="none" stroke-linecap="round" stroke-linejoin="round"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`;

  const parts: string[] = [];

  // Frames
  for (const frame of doc.frames) {
    if (frame.ids.filter((id) => geo.boxes.has(id)).length < 2) continue;
    const b = frameBounds(frame.ids, geo.boxes);
    if (!b) continue;
    if (frame.name) {
      rightEdge = Math.max(
        rightEdge,
        b.x + measureWidth(frame.name, "11px -apple-system, 'PingFang SC', sans-serif") + 8
      );
    }
    parts.push(
      `<rect x="${b.x - 16}" y="${b.y - 14}" width="${b.w + 32}" height="${b.h + 28}" rx="12" fill="#f4f7fe" stroke="#b9ccf6" stroke-dasharray="5 4"/>`
    );
    if (frame.name) {
      parts.push(
        `<text x="${b.x + 2}" y="${b.y - 18}" fill="#3565d6" font-size="11">${escapeXml(frame.name)}</text>`
      );
    }
  }

  // Branches
  for (const edge of geo.branches) {
    const d = branchPath(edge, doc.edgeStyle);
    parts.push(drawPath(d, branchStyle(doc, edge.b.branch).exportInk, edge.b.depth === 1 ? 2.2 : 1.6));
    addLabel(d, edge.b.node.branchLabel);
  }

  // Timeline spine
  if (geo.decorations.length > 0) {
    const last = geo.decorations[geo.decorations.length - 1];
    parts.push(drawPath(`M${geo.root.w / 2},0 H${last.x + 20}`, "#94a3b8", 2));
    for (const dec of geo.decorations) {
      const decStyle = branchStyle(doc, dec.branch);
      parts.push(
        `<circle cx="${dec.x}" cy="0" r="4" fill="${decStyle.exportBg}" stroke="${decStyle.exportInk}" stroke-width="2"/>`
      );
    }
  }

  // Cross-node links
  for (const l of doc.links) {
    const a = geo.boxes.get(l.from);
    const b = geo.boxes.get(l.to);
    if (a && b) {
      const d = crossPath(a, b, doc.edgeStyle);
      parts.push(drawPath(d, "#62686f", 1.7, "5 5"));
      addLabel(d, l.label);
    }
  }

  parts.push(...edgeLabels);

  const x = Math.floor(leftEdge - pad);
  const y = Math.floor(bounds.y - pad);
  const w = Math.ceil(rightEdge - leftEdge + pad * 2);
  const h = Math.ceil(bounds.h + pad * 2);
  parts.unshift(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="white"/>`);

  // Nodes
  for (const b of all) {
    const n = b.node;
    const left = b.x - b.w / 2;
    const top = b.y - b.h / 2;
    const isRoot = b.depth === 0;
    const style = branchStyle(doc, b.branch);
    const fill = isRoot ? "#3565d6" : b.depth === 1 ? style.exportBg : "#ffffff";
    const stroke = isRoot ? "#3565d6" : b.depth === 1 ? style.exportInk : style.exportBorder;
    parts.push(
      `<rect x="${left}" y="${top}" width="${b.w}" height="${b.h}" rx="${isRoot ? 14 : b.depth === 1 ? 10 : 7}" fill="${fill}" stroke="${stroke}" stroke-width="${b.depth === 1 ? 1.5 : 1.1}"/>`
    );
    if (n.image) {
      const href = (resolvedImages?.get(n.image) ?? n.image).trim();
      if (
        /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif|x-icon);base64,/i.test(href) ||
        /^https?:\/\//i.test(href)
      ) {
        parts.push(
          `<image x="${left + 6}" y="${top + 5}" width="${b.w - 12}" height="64" href="${escapeXml(href)}" preserveAspectRatio="xMidYMid meet"/>`
        );
      }
    }
    parts.push(renderPaintedTextSvg(n, b, isRoot ? "#ffffff" : b.depth === 1 ? style.exportInk : "#0f1115"));
    if (n.collapsed && b.count > 0) {
      parts.push(
        `<text x="${left + b.w - 8}" y="${top + 11}" font-size="10" fill="#646970">${b.count}</text>`
      );
    }
  }

  const xml =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}" font-family="-apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif">` +
    `<title>${escapeXml(geo.root.node.label)}</title>${parts.join("")}</svg>`;

  return { w, h, xml };
}

async function rasterizeSvg(svg: { w: number; h: number; xml: string }): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(new Blob([svg.xml], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    const scale = Math.min(
      2,
      7200 / Math.max(svg.w, svg.h),
      Math.sqrt(18_000_000 / Math.max(1, svg.w * svg.h))
    );
    canvas.width = Math.max(1, Math.ceil(svg.w * scale));
    canvas.height = Math.max(1, Math.ceil(svg.h * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(t("ms.mm.export.noCanvas2d"));
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error(t("ms.mm.export.canvasBlobFailed")))),
      type,
      quality
    );
  });
}

function buildSinglePagePdfBytes(jpeg: Uint8Array, width: number, height: number): Uint8Array {
  const encode = (s: string) => new TextEncoder().encode(s);
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let length = 0;

  const write = (bytes: string | Uint8Array) => {
    const arr = typeof bytes === "string" ? encode(bytes) : bytes;
    chunks.push(arr);
    length += arr.byteLength;
  };
  const writeObj = (id: number, payload: Array<string | Uint8Array>) => {
    offsets[id] = length;
    write(`${id} 0 obj\n`);
    for (const part of payload) write(part);
    write("\nendobj\n");
  };

  const scale = Math.min(1, 1100 / Math.max(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);

  write("%PDF-1.4\n");
  writeObj(1, ["<< /Type /Catalog /Pages 2 0 R >>"]);
  writeObj(2, ["<< /Type /Pages /Count 1 /Kids [3 0 R] >>"]);
  writeObj(3, [
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Map 4 0 R >> >> /Contents 5 0 R >>`,
  ]);
  writeObj(4, [
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
    jpeg,
    "\nendstream",
  ]);
  const paint = `q ${w} 0 0 ${h} 0 0 cm /Map Do Q\n`;
  writeObj(5, [`<< /Length ${paint.length} >>\nstream\n${paint}endstream`]);

  const xref = length;
  write("xref\n0 6\n0000000000 65535 f \n");
  for (const pos of offsets.slice(1)) {
    write(`${String(pos).padStart(10, "0")} 00000 n \n`);
  }
  write(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function exportMindMapToFile(
  doc: MindMapDocument,
  format: MindMapExportFormat,
  opts?: { projectRoot?: string | null; filePath?: string | null }
): Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }> {
  const defaultTitle = t("ms.mm.layout.mind");
  const rootTitle = doc.nodes[doc.rootId]?.label || doc.title || defaultTitle;
  const safeBase = rootTitle.replace(/[\\/:*?"<>|]/g, "_").slice(0, 60) || defaultTitle;

  if (format === "markdown") {
    const md = serializeMindMapToPlaybook(doc, undefined, true);
    return getVeloomClient().files.saveExportFile({
      defaultFileName: `${safeBase}.md`,
      filters: [{ name: t("ms.mm.export.filterMarkdown"), extensions: ["md"] }],
      textContent: md,
    });
  }

  const resolvedImages = new Map<string, string>();
  const MAX_REMOTE_EXPORT_IMAGES = 24;
  const MAX_REMOTE_EXPORT_CHARS = 32_000_000;
  let remoteFetchedCount = 0;
  let remoteFetchedChars = 0;
  const fetchRemoteImageDataUrl = tryGetVeloomClient()?.files?.fetchRemoteImageDataUrl;
  const readImageDataUrl = tryGetVeloomClient()?.files?.readImageDataUrl;
  for (const node of Object.values(doc.nodes)) {
    const rawImg = node.image;
    if (!rawImg || resolvedImages.has(rawImg)) continue;
    const trimmed = rawImg.trim();
    if (/^data:/i.test(trimmed)) continue;
    if (/^https?:\/\//i.test(trimmed)) {
      if (
        remoteFetchedCount < MAX_REMOTE_EXPORT_IMAGES &&
        remoteFetchedChars < MAX_REMOTE_EXPORT_CHARS &&
        typeof fetchRemoteImageDataUrl === "function"
      ) {
        remoteFetchedCount += 1;
        try {
          const remoteRes = await fetchRemoteImageDataUrl(trimmed);
          if (
            remoteRes?.dataUrl &&
            remoteFetchedChars + remoteRes.dataUrl.length <= MAX_REMOTE_EXPORT_CHARS
          ) {
            remoteFetchedChars += remoteRes.dataUrl.length;
            resolvedImages.set(rawImg, remoteRes.dataUrl);
          }
        } catch {
          // ignore unreachable remote image during export
        }
      }
      continue;
    }
    if (opts?.projectRoot && typeof readImageDataUrl === "function") {
      const absPath = resolveMindMapImageAbsPath(rawImg, opts.filePath, opts.projectRoot);
      if (!absPath) continue;
      try {
        const res = await readImageDataUrl(absPath, opts.projectRoot);
        if (res?.dataUrl) {
          resolvedImages.set(rawImg, res.dataUrl);
        }
      } catch {
        // ignore unreadable asset during export
      }
    }
  }

  const svg = buildMindMapSvg(doc, resolvedImages);

  if (format === "html") {
    const sources = Object.values(doc.nodes)
      .filter((n) => n.url || n.filePath || (n.refs && n.refs.length > 0))
      .map((n) => {
        const items: string[] = [];
        if (n.url) {
          const safeUrl = sanitizeMindMapWebUrl(n.url);
          if (safeUrl) {
            items.push(
              `<a target="_blank" rel="noopener noreferrer" href="${escapeXml(safeUrl)}">${escapeXml(safeUrl)}</a>`
            );
          } else {
            items.push(`<code>${escapeXml(n.url)}</code>`);
          }
        }
        if (n.filePath) {
          items.push(`<code>${escapeXml(n.filePath)}</code>`);
        }
        for (const ref of n.refs ?? []) {
          if (ref.target === n.url || ref.target === n.filePath) continue;
          if (ref.kind === "url") {
            const safeRefUrl = sanitizeMindMapWebUrl(ref.target);
            if (safeRefUrl) {
              items.push(
                `<a target="_blank" rel="noopener noreferrer" href="${escapeXml(safeRefUrl)}">${escapeXml(ref.label || safeRefUrl)}</a>`
              );
            } else {
              items.push(
                `<code>${escapeXml(ref.label ? `${ref.label} (${ref.target})` : ref.target)}</code>`
              );
            }
          } else {
            items.push(`<code>${escapeXml(ref.label ? `${ref.label} (${ref.target})` : ref.target)}</code>`);
          }
        }
        return items.length > 0
          ? `<li><strong>${escapeXml(n.label)}</strong> · ${items.join(" · ")}</li>`
          : "";
      })
      .filter(Boolean)
      .join("");

    const html =
      `<!doctype html><html lang="${getActiveLocale()}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeXml(rootTitle)}</title>` +
      `<style>body{max-width:1200px;margin:32px auto;padding:0 24px;color:#18181b;font:15px/1.65 -apple-system,'PingFang SC',sans-serif}svg{display:block;width:100%;height:auto;border:1px solid #e4e4e7;border-radius:12px}details{margin-top:20px}summary{cursor:pointer;font-weight:600}pre{white-space:pre-wrap;background:#f7f7f7;padding:14px;border-radius:8px}a{color:#2563eb;overflow-wrap:anywhere}</style>` +
      `<main><h1>${escapeXml(rootTitle)}</h1>${svg.xml}` +
      `<details><summary>${escapeXml(t("ms.mm.export.fullOutline"))}</summary><pre>${escapeXml(serializeMindMapToPlaybook(doc))}</pre></details>` +
      (sources ? `<h2>${escapeXml(t("ms.mm.export.sources"))}</h2><ul>${sources}</ul>` : "") +
      `</main></html>`;

    return getVeloomClient().files.saveExportFile({
      defaultFileName: `${safeBase}.html`,
      filters: [{ name: t("ms.mm.export.filterHtml"), extensions: ["html"] }],
      textContent: html,
    });
  }

  const canvas = await rasterizeSvg(svg);
  if (format === "png") {
    const blob = await canvasToBlob(canvas, "image/png");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return getVeloomClient().files.saveExportFile({
      defaultFileName: `${safeBase}.png`,
      filters: [{ name: t("ms.mm.export.filterPng"), extensions: ["png"] }],
      dataBase64: bytesToBase64(bytes),
    });
  }

  const jpegBlob = await canvasToBlob(canvas, "image/jpeg", 0.94);
  const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
  const pdfBytes = buildSinglePagePdfBytes(jpegBytes, canvas.width, canvas.height);
  return getVeloomClient().files.saveExportFile({
    defaultFileName: `${safeBase}.pdf`,
    filters: [{ name: t("ms.mm.export.filterPdf"), extensions: ["pdf"] }],
    dataBase64: bytesToBase64(pdfBytes),
  });
}
