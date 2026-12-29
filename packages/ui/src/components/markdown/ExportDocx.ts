import { t } from "@veloom/shared/I18n.js";
import { stripDocAudioComments } from "@veloom/shared/DocDictationHelpers.js";
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type IRunOptions,
} from "docx";
import type {
  Code as MdastCode,
  Heading as MdastHeading,
  Image as MdastImage,
  Link as MdastLink,
  List as MdastList,
  Nodes,
  Table as MdastTable,
} from "mdast";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import {
  parseAlignmentStyle,
  parseDocumentImageSize,
  parseRichMarkdownAst,
  sanitizeInlineTextStyle,
  type MdAlignment,
} from "./RichFormattingPure.js";

function getJsxAttr(node: MdxJsxFlowElement | MdxJsxTextElement, name: string): string {
  const attr = node.attributes.find((a) => a.type === "mdxJsxAttribute" && a.name === name);
  return typeof attr?.value === "string" ? attr.value : "";
}

const DOCX_FONT = {
  ascii: "Microsoft YaHei",
  hAnsi: "Microsoft YaHei",
  eastAsia: "Microsoft YaHei",
};
const DOCX_LANG = { value: "zh-CN", eastAsia: "zh-CN" };
const DOCX_HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;
const DOCX_BORDER_EDGE = { style: BorderStyle.SINGLE, size: 4, color: "C9CDD4" };
const DOCX_CELL_BORDERS = {
  top: DOCX_BORDER_EDGE,
  bottom: DOCX_BORDER_EDGE,
  left: DOCX_BORDER_EDGE,
  right: DOCX_BORDER_EDGE,
};
const ORDERED_LIST_REF = "veloom-ordered";

const ORDERED_NUMBERING_CONFIG = {
  reference: ORDERED_LIST_REF,
  levels: Array.from({ length: 9 }, (_, level) => ({
    level,
    format: LevelFormat.DECIMAL,
    text: `%${level + 1}.`,
    alignment: AlignmentType.START,
    style: { paragraph: { indent: { left: 480 + 360 * level, hanging: 300 } } },
  })),
};

type DocxInline = TextRun | ExternalHyperlink | ImageRun;

function toDocxAlign(align?: string | null) {
  switch (align) {
    case "center":
      return AlignmentType.CENTER;
    case "right":
      return AlignmentType.RIGHT;
    case "justify":
      return AlignmentType.JUSTIFIED;
    case "left":
      return AlignmentType.LEFT;
    default:
      return undefined;
  }
}

function cssRuleValue(cssText: string, prop: string): string | undefined {
  const prefix = `${prop.toLowerCase()}:`;
  for (const raw of cssText.split(";")) {
    const trimmed = raw.trim();
    if (trimmed.toLowerCase().startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return undefined;
}

function hex6(color?: string): string | undefined {
  const m = /^#([\da-f]{6})$/i.exec((color || "").trim());
  return m ? m[1].toUpperCase() : undefined;
}

function decodeDataUrlImage(url: string): {
  type: "png" | "jpg" | "gif" | "bmp";
  bytes: Uint8Array;
} | null {
  const m = /^data:image\/(png|jpeg|jpg|gif|bmp);base64,([A-Za-z0-9+/=]+)$/i.exec(url.trim());
  if (!m) return null;
  const rawType = m[1].toLowerCase();
  const type = rawType === "jpeg" ? "jpg" : (rawType as "png" | "jpg" | "gif" | "bmp");
  try {
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return { type, bytes };
  } catch {
    return null;
  }
}

function astInlineToDocx(
  nodes: Nodes[],
  style: IRunOptions = { font: DOCX_FONT, language: DOCX_LANG }
): DocxInline[] {
  return nodes.flatMap<DocxInline>((node) => {
    switch (node.type) {
      case "text":
        return node.value ? [new TextRun({ ...style, text: node.value })] : [];
      case "break":
        return [new TextRun({ ...style, break: 1 })];
      case "strong":
        return astInlineToDocx(node.children as Nodes[], { ...style, bold: true });
      case "emphasis":
        return astInlineToDocx(node.children as Nodes[], { ...style, italics: true });
      case "delete":
        return astInlineToDocx(node.children as Nodes[], { ...style, strike: true });
      case "inlineCode":
        return [
          new TextRun({
            ...style,
            text: node.value,
            font: "Courier New",
            shading: style.shading ?? { type: ShadingType.CLEAR, fill: "F4F5F7" },
          }),
        ];
      case "link": {
        const link = node as MdastLink;
        const inner = astInlineToDocx(link.children as Nodes[], { ...style, underline: {} });
        if (/^(?:https?:\/\/|mailto:)/i.test(link.url)) {
          return [new ExternalHyperlink({ link: link.url, children: inner })];
        }
        return inner;
      }
      case "image": {
        const img = node as MdastImage;
        const decoded = decodeDataUrlImage(img.url);
        if (!decoded) {
          return img.alt
            ? [new TextRun({ ...style, text: t("mr.export.imageAltFallback", { alt: img.alt }) })]
            : [];
        }
        const sized = parseDocumentImageSize(img.title);
        const width = Math.min(sized?.width || 480, 580);
        const height = sized
          ? Math.max(1, Math.round((sized.height * width) / sized.width))
          : Math.round(width * 0.62);
        const fallbackAlt = img.alt || t("mr.export.image");
        return [
          new ImageRun({
            type: decoded.type,
            data: decoded.bytes,
            transformation: { width, height },
            altText: {
              title: fallbackAlt,
              description: fallbackAlt,
              name: fallbackAlt,
            },
          }),
        ];
      }
      case "html":
        return node.value ? [new TextRun({ ...style, text: node.value })] : [];
      default: {
        if ((node as { type: string }).type === "highlight") {
          const children = ((node as { children?: Nodes[] }).children ?? []) as Nodes[];
          return astInlineToDocx(children, {
            ...style,
            shading: { type: ShadingType.CLEAR, fill: "FAE399" },
          });
        }
        if (node.type === "mdxJsxTextElement") {
          const el = node as MdxJsxTextElement;
          let next: IRunOptions = style;
          if (el.name === "u") next = { ...style, underline: {} };
          else if (el.name === "sub") next = { ...style, subScript: true };
          else if (el.name === "sup") next = { ...style, superScript: true };
          else if (el.name === "mark") {
            next = { ...style, shading: { type: ShadingType.CLEAR, fill: "FAE399" } };
          } else if (el.name === "span") {
            const safeStyle = sanitizeInlineTextStyle(getJsxAttr(el, "style"));
            const fontSize = cssRuleValue(safeStyle, "font-size");
            const px = fontSize ? parseFloat(fontSize) : NaN;
            const col = hex6(cssRuleValue(safeStyle, "color"));
            const bg = hex6(cssRuleValue(safeStyle, "background-color"));
            next = {
              ...style,
              ...(px > 0 ? { size: Math.round(px * 1.5) } : {}),
              ...(col ? { color: col } : {}),
              ...(bg ? { shading: { type: ShadingType.CLEAR, fill: bg } } : {}),
            };
          }
          return astInlineToDocx(el.children as Nodes[], next);
        }
        if ("children" in node && Array.isArray(node.children)) {
          return astInlineToDocx(node.children as Nodes[], style);
        }
        return [];
      }
    }
  });
}

function astBlocksToDocx(
  nodes: Nodes[],
  inheritedAlign?: MdAlignment,
  listDepth = 0,
  nextInstance?: () => number
): (Paragraph | Table)[] {
  let localInstance = 0;
  const allocateInstance = nextInstance ?? (() => ++localInstance);

  return nodes.flatMap<Paragraph | Table>((node) => {
    switch (node.type) {
      case "heading": {
        const h = node as MdastHeading;
        const levelIdx = Math.min(6, Math.max(1, h.depth)) - 1;
        return [
          new Paragraph({
            alignment: toDocxAlign(inheritedAlign),
            heading: DOCX_HEADINGS[levelIdx],
            keepNext: true,
            children: astInlineToDocx(h.children as Nodes[]),
          }),
        ];
      }
      case "paragraph":
        return [
          new Paragraph({
            alignment: toDocxAlign(inheritedAlign),
            children: astInlineToDocx(node.children as Nodes[]),
          }),
        ];
      case "blockquote": {
        const innerBlocks = astBlocksToDocx(
          node.children as Nodes[],
          inheritedAlign,
          listDepth,
          allocateInstance
        );
        return innerBlocks.length > 0
          ? (node.children as Nodes[]).flatMap((child) => {
              if (child.type === "paragraph") {
                return [
                  new Paragraph({
                    alignment: toDocxAlign(inheritedAlign),
                    indent: { left: 360 },
                    border: { left: DOCX_BORDER_EDGE },
                    children: astInlineToDocx(child.children as Nodes[], {
                      font: DOCX_FONT,
                      language: DOCX_LANG,
                      color: "525966",
                    }),
                  }),
                ];
              }
              return astBlocksToDocx([child], inheritedAlign, listDepth, allocateInstance);
            })
          : [];
      }
      case "thematicBreak":
        return [
          new Paragraph({
            border: { bottom: DOCX_BORDER_EDGE },
            children: [new TextRun({ text: "" })],
          }),
        ];
      case "code": {
        const c = node as MdastCode;
        const lines = (c.value || "").split("\n");
        return lines.map(
          (line) =>
            new Paragraph({
              shading: { type: ShadingType.CLEAR, fill: "F4F5F7" },
              indent: { left: 200, right: 200 },
              spacing: { before: 40, after: 40, line: 280 },
              children: [
                new TextRun({
                  text: line || " ",
                  font: "Courier New",
                  size: 19,
                }),
              ],
            })
        );
      }
      case "list": {
        const list = node as MdastList;
        const ordered = Boolean(list.ordered);
        const instance = ordered ? allocateInstance() : 0;
        const level = Math.min(listDepth, 8);
        return list.children.flatMap<Paragraph | Table>((item) => {
          const nestedLists = item.children.filter((c) => c.type === "list") as Nodes[];
          const nonList = item.children.filter((c) => c.type !== "list") as Nodes[];
          const inlineNodes: Nodes[] = nonList.flatMap((c) =>
            c.type === "paragraph" ? (c.children as Nodes[]) : [c]
          );
          const taskPrefix =
            typeof item.checked === "boolean"
              ? [new TextRun({ font: DOCX_FONT, language: DOCX_LANG, text: item.checked ? "☑ " : "☐ " })]
              : [];
          const listProps =
            typeof item.checked === "boolean"
              ? { indent: { left: 360 + level * 320 } }
              : ordered
                ? { numbering: { reference: ORDERED_LIST_REF, level, instance } }
                : { bullet: { level } };

          return [
            new Paragraph({
              alignment: toDocxAlign(inheritedAlign),
              ...listProps,
              children: [...taskPrefix, ...astInlineToDocx(inlineNodes)],
            }),
            ...astBlocksToDocx(nestedLists, inheritedAlign, listDepth + 1, allocateInstance),
          ];
        });
      }
      case "table": {
        const tbl = node as MdastTable;
        const aligns = tbl.align ?? [];
        const rows = tbl.children.map((row, rIdx) => {
          const isHeader = rIdx === 0;
          return new TableRow({
            tableHeader: isHeader,
            cantSplit: true,
            children: row.children.map(
              (cell, cIdx) =>
                new TableCell({
                  borders: DOCX_CELL_BORDERS,
                  shading: isHeader ? { type: ShadingType.CLEAR, fill: "F4F5F7" } : undefined,
                  children: [
                    new Paragraph({
                      alignment: toDocxAlign(aligns[cIdx]),
                      children: astInlineToDocx(cell.children as Nodes[], {
                        font: DOCX_FONT,
                        language: DOCX_LANG,
                        bold: isHeader,
                      }),
                    }),
                  ],
                })
            ),
          });
        });
        return rows.length > 0 ? [new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } })] : [];
      }
      case "mdxJsxFlowElement": {
        const el = node as MdxJsxFlowElement;
        const nextAlign = parseAlignmentStyle(getJsxAttr(el, "style")) ?? inheritedAlign;
        return astBlocksToDocx(el.children as Nodes[], nextAlign, listDepth, allocateInstance);
      }
      case "html":
        return [
          new Paragraph({
            alignment: toDocxAlign(inheritedAlign),
            children: [new TextRun({ font: DOCX_FONT, language: DOCX_LANG, text: node.value })],
          }),
        ];
      default:
        return [];
    }
  });
}

export async function renderMarkdownDocxBase64(title: string, markdown: string): Promise<string> {
  const root = parseRichMarkdownAst(stripDocAudioComments(markdown));
  const blocks = astBlocksToDocx(root.children as Nodes[]);
  const docTitle = title || t("mr.doc.untitled");
  const doc = new Document({
    title: docTitle,
    creator: "Veloom",
    styles: {
      default: {
        document: {
          run: { font: DOCX_FONT, language: DOCX_LANG, size: 21 },
          paragraph: { spacing: { after: 120, line: 340 } },
        },
      },
    },
    numbering: { config: [ORDERED_NUMBERING_CONFIG] },
    sections: [
      {
        properties: {
          page: { size: { width: 11906, height: 16838 } },
        },
        children: [
          new Paragraph({
            heading: HeadingLevel.TITLE,
            children: [new TextRun({ font: DOCX_FONT, language: DOCX_LANG, text: docTitle })],
          }),
          ...blocks,
        ],
      },
    ],
  });
  return Packer.toBase64String(doc);
}
