import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseRichMarkdownAst } from "./RichFormatting.js";
import { parseStreamingMarkdown, type MarkdownSnapshot } from "./StreamingMarkdown.js";
import { DocumentMarkdown } from "./DocumentMarkdown.js";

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
