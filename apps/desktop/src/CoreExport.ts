import { dialog, type BrowserWindow } from "electron";
import { t } from "@veloom/shared/I18nRuntime.js";
import { z } from "zod";
import { disclosure } from "../../../packages/context-loom/src/core/Disclosure.js";
import type { CoreDocument, CoreProposal, CoreState } from "../../../packages/shared/src/LoomCoreTypes.js";
import {
  accessibleLibrary,
  hasCredential,
  librarySensitive,
} from "../../../packages/shared/src/LibraryAccess.js";
import {
  exportableDocuments,
  exportableProposal,
  exportMarkdown,
  proposalMarkdown,
  type ExportItem,
  type ExportRequest,
  type ExportResult,
  type ExportSelection,
} from "../../../packages/shared/src/LoomExport.js";
import { exportFolder, writeMarkdown } from "./CoreExportFiles.js";
import type { RecordExport } from "./CoreExportOrigins.js";

interface Runtime {
  mainWindow: BrowserWindow | null;
  isQuitting: boolean;
}

const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim() === s && !/[\x00-\x1f]/.test(s));
const document = z.strictObject({ id: identifier, revision: z.number().int().positive() });
const request = z.strictObject({
  documents: z.union([z.array(document).min(1), z.tuple([document.extend({ proposal: identifier })])]),
});

const exporting = new WeakSet<Runtime>();
const generations = new WeakMap<Runtime, number>();
const epoch = (rt: Runtime) => generations.get(rt) ?? 0;

/** Optional fast fence for scope changes during filesystem awaits. Each copy also independently
 * rechecks the host projection, including external changes not announced by the application. */
export function invalidateCoreExports(rt: Runtime) {
  generations.set(rt, epoch(rt) + 1);
}

interface Copy {
  selection: ExportSelection;
  title: string;
  markdown: string;
  sensitive: boolean;
  basis?: string;
}

const failure = (item: ExportSelection, issue: "changed" | "unavailable" | "credentials"): ExportItem => ({
  ...item,
  status: "failed",
  issue,
});

// Resolve only this preview's citations in the authorized view. A partial or paused source cannot
// be silently substituted, even if another proposal is available on the same matter.
function previewBasis(state: CoreState, doc: CoreDocument, p: CoreProposal) {
  const evidence = new Map(doc.evidence.map((e) => [e.id, e]));
  if (!p.refs.length || evidence.size !== doc.evidence.length || new Set(p.refs).size !== p.refs.length)
    return;
  const refs = [];
  for (const id of p.refs) {
    const e = evidence.get(id);
    if (!e || state.options.selection.paused?.includes(e.source)) return;
    const sources = state.coverage.filter((c) => c.source === e.source);
    const [source] = sources;
    if (
      sources.length !== 1 ||
      source.status !== "complete" ||
      source.paused ||
      source.next ||
      source.gaps.length ||
      source.blocks !== source.processed
    )
      return;
    refs.push([id, e.source, e.origin, e.version, e.start, e.end]);
  }
  return JSON.stringify([p.kind, p.request, p.edited, refs]);
}

function view(state: CoreState) {
  const docs = exportableDocuments(state.documents);
  const library = new Map(accessibleLibrary(state, "export").map((d) => [d.id, d]));
  const { enabled, revision, selection } = state.options;
  return {
    revision,
    select(item: ExportSelection): Copy | ExportItem {
      const saved = library.get(item.id);
      const doc = /^(doc|track):/.test(item.id) ? saved : docs.get(item.id);
      if (!enabled || !doc || doc.revision !== item.revision) return failure(item, "changed");
      if (saved && item.proposal) return failure(item, "changed");
      const proposal = item.proposal ? exportableProposal(doc, item.proposal) : undefined;
      const basis = proposal
        ? previewBasis(state, doc, proposal)
        : saved
          ? JSON.stringify([
              saved.status,
              saved.paragraphs.map((p) => [p.id, p.revision, p.digest, p.refs]),
              saved.evidence.map((e) => [e.id, e.source, e.origin, e.version, e.start, e.end]),
            ])
          : undefined;
      if (item.proposal && !basis) return failure(item, "changed");
      const title = proposal ? proposal.title : doc.title;
      const markdown = proposal ? proposalMarkdown(proposal) : exportMarkdown(doc);
      // A handwritten address belongs to the saved body. Warn, never silently rewrite it.
      const material = proposal ? title + "\n" + markdown : markdown;
      if (!title.trim() || material.includes("\0") || /[\uD800-\uDFFF]/u.test(material))
        return failure(item, "unavailable");
      if (hasCredential(material)) return failure(item, "credentials");
      const caution = saved
        ? librarySensitive(saved)
        : !!proposal && (!!proposal.risk || /\S@\S/.test(material));
      return {
        selection: item,
        title,
        markdown,
        basis,
        sensitive:
          caution || !!doc.risk || doc.domain === "personal" || !!disclosure(material, selection.rules),
      };
    },
  };
}

async function confirm(owner: BrowserWindow, copies: Copy[]) {
  const risky = copies.filter((d) => d.sensitive);
  if (!risky.length) return true;
  const sample = risky
    .slice(0, 3)
    .map((d) => "《" + d.title.replace(/\s+/g, " ").slice(0, 50) + "》")
    .join("、");
  const response = await dialog.showMessageBox(owner, {
    type: "warning",
    title: t("rt.dialog.coreExportRiskTitle"),
    buttons: [t("rt.dialog.cancel"), t("rt.dialog.coreExportContinue")],
    cancelId: 0,
    defaultId: 0,
    message: t("rt.dialog.coreExportRiskMsg", { count: risky.length }),
    detail: t("rt.dialog.coreExportRiskDetail", {
      sample,
      more: risky.length > 3 ? t("rt.dialog.coreExportRiskMore") : "",
    }),
  });
  return response.response === 1;
}

const canceled = (): ExportResult => ({ canceled: true, items: [] });

/** Called only by the guarded renderer IPC. read() resolves the same authorized view used in
 * the editor, never a raw SQLite snapshot from the renderer. Only an opaque file identity
 * returns to the worker. No document, approval or source is changed. */
export async function exportDocuments(
  rt: Runtime,
  input: ExportRequest,
  read: () => Promise<CoreState>,
  record: RecordExport
): Promise<ExportResult> {
  const parsed = request.safeParse(input);
  if (
    !parsed.success ||
    new Set(parsed.data.documents.map((d) => d.id)).size !== parsed.data.documents.length
  ) {
    throw new Error("请选择需要导出的文档和当前版本");
  }
  const selected: ExportSelection[] = parsed.data.documents;
  const preview = !!selected[0].proposal;
  const owner = rt.mainWindow;
  if (!owner || owner.isDestroyed() || rt.isQuitting) return canceled();
  const frame = owner.webContents.mainFrame;
  const active = () => {
    try {
      return (
        owner === rt.mainWindow &&
        !rt.isQuitting &&
        !owner.isDestroyed() &&
        !owner.webContents.isDestroyed() &&
        owner.webContents.mainFrame === frame
      );
    } catch {
      return false;
    }
  };
  if (exporting.has(rt)) throw new Error("已有导出正在进行");
  exporting.add(rt);
  try {
    const started = epoch(rt);
    const pick = await dialog.showOpenDialog(owner, {
      title: preview
        ? t("rt.dialog.coreExportPickPreviewTitle")
        : t("rt.dialog.coreExportPickDocsTitle", { count: selected.length }),
      buttonLabel: t("rt.dialog.coreExportButton"),
      properties: ["openDirectory", "createDirectory", "dontAddToRecent"],
      message: preview ? t("rt.dialog.coreExportPreviewMsg") : t("rt.dialog.coreExportDocsMsg"),
    });
    if (pick.canceled || !active() || pick.filePaths.length !== 1) return canceled();
    const dir = await exportFolder(pick.filePaths[0]).catch(() => undefined);
    if (!dir) throw new Error("请选择可访问的文件夹，不要选择链接");
    const snapshot = await read()
      .then(view)
      .catch(() => {
        throw new Error("无法核对文档和当前授权，请刷新后重试");
      });
    const fenced = (s: ExportSelection) => preview || s.id.startsWith("doc:");
    const batch = selected.map((s) =>
      fenced(s) && epoch(rt) !== started ? failure(s, "changed") : snapshot.select(s)
    );
    const ready = batch.filter((d): d is Copy => "selection" in d);
    if (!active() || !(await confirm(owner, ready)) || !active()) return canceled();
    const items: ExportItem[] = [];
    for (const entry of batch) {
      if (!("selection" in entry)) {
        items.push(entry);
        continue;
      }
      const { selection, title, markdown, sensitive } = entry;
      if (!active()) {
        items.push(failure(selection, "changed"));
        continue;
      }
      // The frozen bytes always come from the first snapshot. A changed entry never silently
      // substitutes a newer revision or gains a new grant while the picker is open.
      try {
        const checked = fenced(selection) ? started : epoch(rt);
        let valid = true;
        const allowed = () => valid && active() && checked === epoch(rt);
        const matches = async () => {
          const latest = view(await read());
          const current = latest.select(selection);
          return (
            allowed() &&
            latest.revision === snapshot.revision &&
            "selection" in current &&
            current.title === title &&
            current.markdown === markdown &&
            current.sensitive === sensitive &&
            current.basis === entry.basis
          );
        };
        if (!(await matches())) {
          items.push(failure(selection, "changed"));
          continue;
        }
        // A worker round trip is required after reserving the empty file. Recheck the saved
        // manuscript before publishing bytes, even if an edit notification has not arrived yet.
        const register: RecordExport = fenced(selection)
          ? async (digest) => {
              await record(digest);
              valid = await matches();
            }
          : record;
        const written = await writeMarkdown(dir, title, markdown, allowed, register);
        items.push({ ...selection, ...written });
      } catch {
        items.push(failure(selection, "unavailable"));
      }
    }
    return { canceled: false, folder: dir.folder, items };
  } finally {
    exporting.delete(rt);
  }
}
