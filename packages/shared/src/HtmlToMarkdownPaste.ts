const RICH_HTML_TAG_RE =
  /<\s*(?:table|thead|tbody|tr|th|td|h[1-6]|ul|ol|li|pre|code|blockquote|strong|b|em|i)\b|<\s*a\b[^>]*\bhref\s*=/i;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_m, num: string) => {
      const code = Number.parseInt(num, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, "")).trim();
}

function isSafeLinkHref(rawHref: string): boolean {
  const trimmed = decodeHtmlEntities(rawHref).trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

function convertTableToMarkdown(tableHtml: string): string {
  const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const rows: string[][] = [];
  for (const rowMatch of rowMatches) {
    const cells = [...rowMatch[1]!.matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)].map((cell) =>
      stripTags(cell[1]!.replace(/<br\s*\/?>/gi, " "))
        .replaceAll("|", "\\|")
        .replace(/\s+/g, " ")
    );
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  const normalize = (row: string[]) => Array.from({ length: colCount }, (_, i) => row[i] ?? "").join(" | ");
  const header = `| ${normalize(rows[0]!)} |`;
  const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
  const body = rows.slice(1).map((r) => `| ${normalize(r)} |`);
  return [header, sep, ...body].join("\n");
}

/**
 * Pure, dependency-free clipboard HTML -> Markdown converter.
 * Returns `null` when the HTML carries no structural richness beyond plain text.
 */
export function convertClipboardHtmlToMarkdown(html: string): string | null {
  if (!html || typeof html !== "string") return null;
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<\s*(?:script|style|head|title|noscript)\b[^>]*>[\s\S]*?<\s*\/\s*(?:script|style|head|title|noscript)\s*>/gi,
      ""
    )
    .replace(/<\s*(?:meta|link|base)\b[^>]*\/?>/gi, "");

  if (!RICH_HTML_TAG_RE.test(cleaned)) return null;

  let out = cleaned;
  // Preserve code blocks first with temporary sentinel tokens
  const codeBlocks: string[] = [];
  out = out.replace(
    /<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi,
    (_m, body: string) => {
      const code = decodeHtmlEntities(body.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""));
      const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`;
      codeBlocks.push(`\n\`\`\`\n${code.replace(/\n$/, "")}\n\`\`\`\n`);
      return token;
    }
  );

  // Convert tables before generic block tags
  out = out.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (full) => {
    const md = convertTableToMarkdown(full);
    return md ? `\n\n${md}\n\n` : "";
  });

  // Ordered lists
  out = out.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_m, inner: string) => {
    let index = 0;
    const converted = inner.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_lm, item: string) => {
      index += 1;
      return `${index}. ${item.trim()}\n`;
    });
    return `\n\n${converted}\n`;
  });

  // Unordered lists
  out = out.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_m, inner: string) => {
    const converted = inner.replace(
      /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
      (_lm, item: string) => `- ${item.trim()}\n`
    );
    return `\n\n${converted}\n`;
  });

  // Headings h1-h6
  out = out.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, levelStr: string, inner: string) => {
    const level = Math.max(1, Math.min(6, Number(levelStr)));
    const text = stripTags(inner).replace(/\s+/g, " ");
    return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "";
  });

  // Blockquotes
  out = out.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const text = inner.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n");
    const stripped = decodeHtmlEntities(text.replace(/<[^>]*>/g, "")).trim();
    if (!stripped) return "";
    return `\n\n${stripped
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join("\n")}\n\n`;
  });

  // Safe links
  out = out.replace(
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, d: string, s: string, u: string, inner: string) => {
      const href = (d ?? s ?? u ?? "").trim();
      const label = stripTags(inner);
      if (!isSafeLinkHref(href)) return label;
      const cleanHref = decodeHtmlEntities(href).trim();
      return label && label !== cleanHref ? `[${label}](${cleanHref})` : cleanHref;
    }
  );

  // Inline formatting
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]*>/g, ""));
    return text ? `\`${text}\`` : "";
  });
  out = out.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
    const text = inner.trim();
    return text ? `**${text}**` : "";
  });
  out = out.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => {
    const text = inner.trim();
    return text ? `*${text}*` : "";
  });

  // Breaks & paragraphs
  out = out
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|header|footer)>/gi, "\n\n")
    .replace(/<[^>]*>/g, "");

  out = decodeHtmlEntities(out);
  for (let i = 0; i < codeBlocks.length; i += 1) {
    const block = codeBlocks[i]!;
    out = out.replace(`\u0000CODEBLOCK_${i}\u0000`, () => block);
  }
  const normalized = out
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return normalized || null;
}
