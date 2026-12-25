export type ExportIssue = "changed" | "credentials" | "unavailable" | "destination" | "unverified";

export const exportPrefix = "脉络导出·";

/** Also used before enumerating workspace changes. No invisible tags or sidecar files. */
export function isLoomExport(path: string) {
  const file = path.normalize("NFKC").split(/[\\/]/).at(-1) ?? "";
  return file.startsWith(exportPrefix) && /\.md$/i.test(file);
}

/** A revision is an independent Markdown copy. Never serialize the whole document projection. */
export function exportMarkdown(document: { title: string; body: string }) {
  const title = document.title.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").trim();
  return "# " + title + "\n\n" + document.body;
}
