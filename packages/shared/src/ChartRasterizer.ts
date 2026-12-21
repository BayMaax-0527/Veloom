import type { ChartDataScheme } from "./charts/ChartColors.js";
import {
  prepareVeloomChartBlock,
  type FlexibleChartInput,
  type VeloomChartBlock,
} from "./charts/ChartSchema.js";
import { renderVeloomChartScene } from "./charts/ChartSvgRender.js";

export interface RasterizeVeloomChartOptions {
  scheme?: ChartDataScheme;
  /** Logical plot width in CSS pixels before card padding (default 640). */
  width?: number;
  /** Device pixel ratio scale factor (default 2 for crisp Retina Office/export PNGs). */
  scale?: number;
}

export interface RasterizedVeloomChartPng {
  pngBytes: Uint8Array;
  /** Logical display width in points/px (1x). */
  width: number;
  /** Logical display height in points/px (1x). */
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  alt: string;
  svg: string;
  block: VeloomChartBlock;
}

function parseSvgDimensions(fullSvg: string, fallbackW: number, fallbackH: number): { w: number; h: number } {
  const wm = /\bwidth="(\d+(?:\.\d+)?)"/.exec(fullSvg);
  const hm = /\bheight="(\d+(?:\.\d+)?)"/.exec(fullSvg);
  return {
    w: wm ? Math.round(Number(wm[1])) : fallbackW,
    h: hm ? Math.round(Number(hm[1])) : fallbackH,
  };
}

export async function rasterizeVeloomChartToPng(
  input: VeloomChartBlock | FlexibleChartInput,
  options: RasterizeVeloomChartOptions = {}
): Promise<RasterizedVeloomChartPng> {
  const block: VeloomChartBlock =
    "kind" in input &&
    input.kind === "chart" &&
    "data" in input &&
    Array.isArray(input.data?.fields) &&
    Array.isArray(input.data?.rows) &&
    "definition" in input &&
    Boolean(input.definition?.type) &&
    "categoryColors" in input &&
    Boolean(input.categoryColors)
      ? (input as VeloomChartBlock)
      : prepareVeloomChartBlock(input as FlexibleChartInput);

  const logicalPlotW = Math.max(320, Math.min(1200, Math.round(options.width ?? 640)));
  const scale = Math.max(1, Math.min(4, options.scale ?? 2));
  const scene = renderVeloomChartScene(block, {
    scheme: options.scheme ?? "light",
    width: logicalPlotW,
  });

  const { w: cardW, h: cardH } = parseSvgDimensions(scene.fullSvg, logicalPlotW + 40, scene.height + 64);
  const pixelWidth = Math.round(cardW * scale);
  const pixelHeight = Math.round(cardH * scale);

  // Rewrite root <svg width="..." height="..."> to 2x target pixels while keeping 1x viewBox so Resvg/Skia rasterizes vectors sharp!
  const scaledSvg = scene.fullSvg
    .replace(/\bwidth="\d+(?:\.\d+)?"/, `width="${pixelWidth}"`)
    .replace(/\bheight="\d+(?:\.\d+)?"/, `height="${pixelHeight}"`);

  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const canvas = createCanvas(pixelWidth, pixelHeight);
  const ctx = canvas.getContext("2d");
  const img = await loadImage(Buffer.from(scaledSvg, "utf8"));
  ctx.drawImage(img, 0, 0, pixelWidth, pixelHeight);
  const pngBuf = await canvas.encode("png");

  return {
    pngBytes: new Uint8Array(pngBuf.buffer, pngBuf.byteOffset, pngBuf.byteLength),
    width: cardW,
    height: cardH,
    pixelWidth,
    pixelHeight,
    alt: block.subtitle ? `${block.title} — ${block.subtitle}` : block.title,
    svg: scene.fullSvg,
    block,
  };
}
