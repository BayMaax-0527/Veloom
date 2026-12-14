import type { CoreDocument, CoreProposal } from "./LoomCoreTypes.js";

/** Only committed revisions cross from a renderer to the export host. The user picks a directory
 * in the native dialog. Even "all" is an explicit set of versions, never a wildcard. */
export interface ExportSelection {
  id: string;
  revision: number;
  /** A manuscript is always selected individually. Omission selects only the matter itself. */
  proposal?: string;
}
export interface ExportRequest {
  documents: ExportSelection[];
}

export type ExportIssue = "changed" | "credentials" | "unavailable" | "destination" | "unverified";
export type ExportItem = ExportSelection &
  (
    | { status: "written"; file: string; sha256: string }
    | { status: "failed"; issue: ExportIssue; file?: string }
  );
export type ExportResult =
  { canceled: true; items: [] } | { canceled: false; folder: string; items: ExportItem[] };

/** A revision must resolve to exactly one visible document, in both list and host views. */
export function exportableDocuments(documents: CoreDocument[]) {
  const seen = new Set<string>();
  const visible = new Map<string, CoreDocument>();
  for (const d of documents) {
    if (seen.has(d.id) || !["current", "pending", "history"].includes(d.status)) visible.delete(d.id);
    else visible.set(d.id, d);
    seen.add(d.id);
  }
  return visible;
}

/** A single, current saved preview. Never export a reply, a patch, or a proposed replacement. */
export function exportableProposal(doc: CoreDocument, id: string) {
  if (!id || doc.status !== "current" || doc.pendingStage) return;
  const matches = doc.proposals.filter((p) => p.id === id);
  const [p] = matches;
  if (
    matches.length !== 1 ||
    p.state !== "preview" ||
    (p.kind !== "document" && p.kind !== "plan") ||
    p.target !== "" ||
    p.targetRef !== undefined ||
    p.replacement !== undefined ||
    !p.title.trim() ||
    !p.body.trim()
  )
    return;
  return p;
}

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

/** The short document already includes its own title. A handwritten preview is always verbatim,
 * including its first line, spacing and line endings. The card title still names the copy. */
export function proposalMarkdown(p: CoreProposal) {
  if (p.edited || p.kind === "document") return p.body;
  const first = p.body.trimStart().split(/\r?\n/, 1)[0].trim();
  return first === p.title.trim() || /^#{1,6}\s/.test(first) ? p.body : exportMarkdown(p);
}
