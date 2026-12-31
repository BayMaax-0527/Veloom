import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ApiMaterialImage, ApiToolExecResult } from "@veloom/acp-gateway";
import { parseRequestedPages } from "./OfficeDocumentPaths.js";

export interface SnapshotOptions {
  pages?: number[];
  sheet?: string;
  range?: string;
  chart?: string;
  dpi: number;
  signal?: AbortSignal;
}
export interface SnapshotPage {
  page: number;
  width: number;
  height: number;
  html: string;
  label?: string;
  warnings?: string[];
  facts?: Record<string, unknown>;
}
export interface SnapshotDocument {
  pageCount: number;
  pages: SnapshotPage[];
  warnings?: string[];
}

function selector(value: unknown) {
  if (typeof value === "string") return value.trim() || undefined;
  return typeof value === "number" ? String(value) : undefined;
}

export async function renderOfficeSnapshot(
  file: { path: string; relativePath: string },
  args: Record<string, unknown>,
  dpi: number,
  signal?: AbortSignal
): Promise<ApiToolExecResult> {
  signal?.throwIfAborted();
  const sheet = [".xlsx", ".xlsm"].includes(extname(file.path).toLowerCase());
  const snapshot = sheet
    ? (await import("./OfficeSnapshotSheet.js")).snapshotSheet
    : (await import("./OfficeSnapshotPages.js")).snapshotPages;
  const { captureSnapshotPage } = await import("./IsolatedPdfPrint.js");
  const info = await stat(file.path);
  const options: SnapshotOptions = {
    dpi,
    signal,
    sheet: selector(args.sheet),
    chart: selector(args.chart),
    range: selector(args.range),
  };
  const pages = args.pages != null ? parseRequestedPages(args.pages, 9999) : sheet ? [] : [1, 2, 3];
  const sourceId =
    file.relativePath + "#" + createHash("sha256").update(file.path).digest("hex").slice(0, 12);
  const revision = [info.size, info.mtimeMs].join("-");
  const images: ApiMaterialImage[] = [];
  const warnings = new Set<string>();
  const renderedPages = [];
  let totalPages: number | undefined;
  for (let offset = 0; offset < Math.max(pages.length, 1); offset += 4) {
    signal?.throwIfAborted();
    const batch = pages.slice(offset, offset + 4);
    if (totalPages !== undefined && batch[0] > totalPages) break;
    const result = await snapshot(file.path, { ...options, pages: batch.length ? batch : undefined });
    totalPages = result.pageCount;
    for (const message of result.warnings ?? []) warnings.add(message);
    for (const page of result.pages) {
      signal?.throwIfAborted();
      const png = await captureSnapshotPage(page, dpi, signal);
      const label = basename(file.path) + " · " + (page.label ?? "p" + page.page);
      const imageId =
        sourceId +
        ":" +
        revision +
        ":" +
        [page.page, options.sheet, options.range, options.chart, dpi].join(":");
      images.push({
        source: "document",
        sourceId,
        revision,
        imageId,
        label,
        page: page.page,
        imageNumber: images.length + 1,
        mimeType: "image/png",
        dataBase64: png.toString("base64"),
      });
      renderedPages.push({
        page: page.page,
        label,
        bytes: png.byteLength,
        renderer: "builtin",
        facts: page.facts,
      });
      for (const message of page.warnings ?? []) warnings.add(label + " · " + message);
    }
  }
  if (args.pages != null && totalPages !== undefined && pages.some((page) => page > totalPages)) {
    warnings.add("部分请求页超出文件范围，文档共 " + totalPages + " 页。");
  }
  if (!images.length) warnings.add("请求的位置没有可显示的页面。");
  return {
    outputText: JSON.stringify({
      ok: Boolean(images.length),
      path: file.relativePath,
      sourceId,
      dpi,
      totalPages,
      requestedPages: pages,
      renderedPages,
      warnings: [...warnings],
    }),
    ...(images.length ? { images } : { isError: true }),
    locations: [{ path: file.path }],
  };
}
