import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseRichMarkdownAst } from "./RichFormatting.js";
import { parseStreamingMarkdown, type MarkdownSnapshot } from "./StreamingMarkdown.js";
import { DocumentMarkdown, splitDocumentSections } from "./DocumentMarkdown.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("keeps the GFM tree and source positions across partial lists, code, tables and late references", () => {
  const chunks = [
    "# Title\n\n**Hello**\n\n- a\n",
    "- b\n\n",
    "Contents\n\n## Next\n\n",
    "plain\n\nA|B\n",
    "-|- \n1|2\n\n",
    "```ts\n\n",
    "## not heading\n\n```\n\n",
    "more\n\n- done\n\n[details][ref]\n",
    "\n[ref]: https://example.test\n\n",
    "<div>\n\naligned\n\n</div>\n",
  ];
  let result: MarkdownSnapshot | undefined;
  let source = "";
  for (const chunk of chunks) {
    source += chunk;
    result = parseStreamingMarkdown(source, result);
    expect(result.blocks).toEqual(parseRichMarkdownAst(source).children);
  }
  const reset = parseStreamingMarkdown("replacement\n\nbody", result);
  expect(reset.blocks).toEqual(parseRichMarkdownAst(reset.source).children);
});

it("keeps selection offsets in the last part of a large preview, including immediate outline jumps", () => {
  vi.useFakeTimers();
  const section = (i: number) => "## Section " + i + "\n\n" + ("Paragraph " + i + " ").repeat(100) + "\n\n";
  const content = Array.from({ length: 55 }, (_, i) => section(i)).join("");
  const view = render(
    <div className="mde-preview">
      <DocumentMarkdown content={content} trackSourcePositions documentFilePath="/demo.md" />
    </div>
  );
  const pane = view.container.firstElementChild!;
  expect(pane.querySelector("h2")?.textContent).toBe("Section 0");
  act(() => {
    pane.dispatchEvent(new Event("markdown:reveal"));
  });
  expect(pane.querySelectorAll("h2")).toHaveLength(55);
  const end = Array.from(pane.querySelectorAll("h2 span")).at(-1)!;
  expect(
    content.slice(Number(end.getAttribute("data-md-start")), Number(end.getAttribute("data-md-end")))
  ).toBe("Section 54");
});

it("does not split a long fenced example into headings", () => {
  const source = "```md\n" + "## Example\n\n".repeat(4200) + "```\n\n## End";
  const view = render(<DocumentMarkdown content={source} />);
  expect(view.container.querySelectorAll("h2")).toHaveLength(1);
  expect(view.container.querySelector("h2")?.textContent).toBe("End");
});

it("keeps incremental streaming active with inline links, citations, checkboxes, code brackets and CRLF", () => {
  const chunks = [
    "# Report\r\n\r\nSee [Summary](Report.md) and citation [1] where a < b.\r\n\r\n",
    "- [x] First item with arr[0]\r\n- [ ] Second item with <https://example.test>\r\n\r\n",
    "```ts\r\nconst xs: Array<number> = [1, 2];\r\n```\r\n\r\n",
    "Final paragraph with `x[i] < n`.",
  ];
  let result: MarkdownSnapshot | undefined;
  let source = "";
  let firstBlockRef: unknown;
  for (const chunk of chunks) {
    source += chunk;
    result = parseStreamingMarkdown(source, result);
    expect(result.blocks).toEqual(parseRichMarkdownAst(source).children);
    if (!firstBlockRef) firstBlockRef = result.blocks[0];
    else expect(result.blocks[0]).toBe(firstBlockRef);
  }
});

it("splits large docs containing inline links, timestamps, fenced code blocks and CRLF while preserving section DOM identity", () => {
  const mkSection = (i: number) =>
    `## Section ${i}\r\n\r\nSee [Doc ${i}](doc-${i}.md) at [00:${String(i % 60).padStart(2, "0")}].\r\n\r\n` +
    "```md\r\n## Fake Heading Inside Fence\r\n\r\nconst a = [1, 2];\r\n```\r\n\r\n" +
    `Body ${i} `.repeat(150) +
    "\r\n\r\n";
  const content = Array.from({ length: 45 }, (_, i) => mkSection(i)).join("");
  const offsets = splitDocumentSections(content);
  expect(offsets.length).toBeGreaterThan(2);

  const view = render(
    <DocumentMarkdown
      content={content}
      className="custom-doc"
      trailingCursor
      trackSourcePositions
      documentFilePath="/large.md"
    />
  );
  const root = view.container.querySelector(".vl-markdown.custom-doc")!;
  expect(root).not.toBeNull();
  expect(root.querySelector(".stream-caret")).not.toBeNull();

  // Editing 1 char near the top must NOT unmount/remount trailing sections (key={i})
  act(() => {
    root.parentElement?.dispatchEvent(new Event("markdown:reveal"));
  });
  const lastHeadingBefore = Array.from(root.querySelectorAll("h2")).at(-1)!;
  expect(lastHeadingBefore.textContent).toBe("Section 44");

  view.rerender(
    <DocumentMarkdown
      content={"!" + content}
      className="custom-doc"
      trailingCursor
      trackSourcePositions
      documentFilePath="/large.md"
    />
  );
  const lastHeadingAfter = Array.from(root.querySelectorAll("h2")).at(-1)!;
  expect(lastHeadingAfter).toBe(lastHeadingBefore);
});
