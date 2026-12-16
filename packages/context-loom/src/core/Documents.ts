import type {
  CoreDecision,
  CoreDocument,
  CoreEdit,
  CorePreviewEdit,
  CoreRevision,
} from "../../../shared/src/LoomCoreTypes.js";
import {
  check,
  decideSchema,
  editSchema,
  hash,
  iso,
  key,
  requireItem,
  type Section,
  type StoredOriginal,
  type StoredRevision,
  unique,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { unresolvedDeliveryRevisions } from "./DeliveryTrail.js";
import { markDisclosures } from "./Disclosure.js";
import { clearDuties, currentDuties, pendingDuties, publishDuties } from "./Duties.js";
import { localCitation } from "./HandCommitments.js";
import type { Journal } from "./Journal.js";
import { entryHistory } from "./LibraryArchive.js";
import { libraryCatalog } from "./LibraryCatalog.js";
import { saveChoice } from "./LibraryChoices.js";
import { editDocument } from "./LibraryEdits.js";
import { currentReferences } from "./LibraryLinks.js";
import { libraryHistory, projectDocument, readableHeads } from "./LibraryStorage.js";
import { offerAfterEdit, readingForEdit, recheckOffer } from "./MatterRecheck.js";
import {
  markProposalRevisionRejected,
  projectProposalUserState,
  setProposalLocked,
} from "./NativeActionState.js";
import { merge } from "./ParagraphEdits.js";
import {
  activatePreview,
  checkedReplacement,
  holdForRetry,
  previewChangeSchema,
  projectPreviews,
  requestPlanReview,
} from "./Reprepare.js";
import { readableRevision } from "./RevisionAccess.js";
import { checkStoredRevision } from "./Snapshot.js";
import { windowState } from "./WindowAging.js";

const plain = (v: StoredRevision): CoreRevision => ({
  id: v.id,
  revision: v.revision,
  author: v.author,
  title: v.title,
  body: v.body,
  createdAt: v.createdAt,
  note: v.note,
  ...(v.editedPreview ? { editedPreview: v.editedPreview } : {}),
});
const joinSections = (items: Section[]) => items.map((s) => s.text).join("\n\n");
const revisions = (db: CoreDatabase, id: string) =>
  db.items<StoredRevision>("SELECT data FROM revisions WHERE matter=? ORDER BY revision", id);

function addRevision(db: CoreDatabase, v: StoredRevision) {
  checkStoredRevision(v);
  check(unique(v.sections.map((s) => s.id)).length === v.sections.length, "段落标识冲突，已保留上一版本");
  check(joinSections(v.sections) === v.body, "正文与段落版本不一致");
  db.run("INSERT INTO revisions VALUES(?,?,?)", v.id, v.revision, JSON.stringify(v));
}

export class Documents {
  readonly db: CoreDatabase;
  constructor(
    readonly journal: Journal,
    private readonly _memoryTime?: string
  ) {
    this.db = journal.db;
  }

  get(id: string) {
    return this.db.get<CoreDocument>("SELECT data FROM matters WHERE id=? AND state!='restricted'", id);
  }

  current(id: string) {
    return this.db.sql.prepare("SELECT revision,basis,state FROM matters WHERE id=?").get(id);
  }

  list(): CoreDocument[] {
    const rows = this.db.sql
      .prepare("SELECT state,basis,data FROM matters WHERE state!='restricted' ORDER BY rowid DESC")
      .all();
    const rules = this.db.auth.selection.rules;
    const now = this.journal.now();
    const projected: CoreDocument[] = rows.map((r) => {
      const doc: CoreDocument = JSON.parse(String(r.data));
      const stale = doc.documentRefs?.length && !currentReferences(this.db, doc.documentRefs);
      const status =
        r.state === "current"
          ? stale
            ? "pending"
            : windowState(doc, now)
          : (r.state as CoreDocument["status"]);
      projectPreviews(this.journal, doc, status === "current" ? String(r.basis) : "");
      projectProposalUserState(this.db, doc);
      markDisclosures(doc, rules);
      if (status === "current") return doc;
      if (status === "pending") {
        const ticket = recheckOffer(this.journal, doc);
        if (ticket) doc.recheck = ticket;
      }
      delete doc.insights;
      return {
        ...doc,
        status,
        conclusion: "",
        links: [],
        evidence: [],
        decisions: [],
        unknowns: [],
        reasons: [],
        proposals: doc.proposals.filter((p) => p.edited).map((p) => ({ ...p, state: "changed" as const })),
      };
    });
    const pending = pendingDuties(this.db, now).filter((p) => currentReferences(this.db, p.documentRefs));
    const staged = new Set(pending.map((p) => p.id));
    return [...pending, ...currentDuties(this.db, projected).filter((p) => !staged.has(p.id))];
  }

  catalog(contexts = this.list()) {
    return libraryCatalog(this.journal, contexts);
  }
  library() {
    return this.catalog().library;
  }
  tracked() {
    return this.catalog().matters;
  }

  history(id: string) {
    if (id.startsWith("backup:")) return requireItem(entryHistory(this.db, id), "备份历史不可用");
    if (id.startsWith("doc:")) return libraryHistory(this.db, id);
    check(this.get(id), "无权读取该事项");
    const pending = unresolvedDeliveryRevisions(this.db, id, this.journal.now());
    return revisions(this.db, id)
      .filter(readableRevision(this.db))
      .map((v) => {
        const entry = plain(v);
        if (pending.has(v.revision)) entry.unresolvedDelivery = true;
        return entry;
      });
  }

  inspect(id: string, ref: string) {
    const doc = id.startsWith("doc:")
      ? projectDocument(this.db, requireItem(readableHeads(this.db, id)[0], "文档已撤回或无权读取"))
      : this.list().find((d) => d.id === id);
    const citation = requireItem(
      doc?.evidence.find((e) => e.id === ref),
      "该依据已经失效"
    );
    if (doc && citation.origin.startsWith("hand:")) {
      const content = requireItem(localCitation(this.db, doc, citation), "本人记录已变化，请先更新");
      return { content, start: citation.start, end: citation.end, label: citation.locator };
    }
    const o = this.db.get<StoredOriginal>(
      "SELECT data FROM originals WHERE active=1 AND id=?",
      citation.origin
    );
    check(
      o &&
        this.db.auth.bindings.some((b) => b.source === o.source) &&
        o.domain === doc?.domain &&
        citation.version === o.version &&
        o.text.slice(citation.start, citation.end) === citation.quote,
      "原件过期或无权读取"
    );
    return { content: o.text, start: citation.start, end: citation.end, label: o.locator };
  }

  change(kind: "edit" | "decide" | "preview", raw: CoreEdit | CoreDecision | CorePreviewEdit) {
    const input =
      kind === "edit"
        ? editSchema.parse(raw)
        : kind === "decide"
          ? decideSchema.parse(raw)
          : previewChangeSchema.parse(raw);
    if ("title" in input && input.id.startsWith("doc:")) return editDocument(this.journal, input);
    const digest = hash(kind, input);
    return this.db.tx(() => {
      const doc = requireItem(this.get(input.id), "事项已撤回或授权变更");
      check(
        !this.db.sql.prepare("SELECT 1 FROM library_requests WHERE id=?").get(input.requestId),
        "请求编号已被其他内容使用"
      );
      const existing = this.db.sql.prepare("SELECT * FROM requests WHERE id=?").get(input.requestId);
      if (existing) {
        check(existing.hash === digest, "请求编号已被其他内容使用");
        return requireItem(this.history(input.id).find((v) => v.revision === existing.revision));
      }
      const all = revisions(this.db, doc.id);
      const head = requireItem(all.at(-1));
      const readable = readableRevision(this.db);
      const base = requireItem(
        all.find((v) => v.revision === input.revision && readable(v)),
        "编辑基线不存在或已撤回"
      );
      check(readable(head), "授权已撤回");
      if ("title" in input && input.resolutionBase !== undefined) {
        check(
          head.revision === input.revision && doc.revision === head.revision,
          "库中版本再次更新，请重新核对。输入已保留"
        );
        const original = all.find((v) => v.revision === input.resolutionBase && readable(v));
        check(original && original.revision < head.revision, "编辑基线不存在或已撤回");
        check(
          original.authorities.every((id) => head.authorities.includes(id)),
          "事项来源范围已变化，无法合并旧版本。输入已保留"
        );
      }
      const v: StoredRevision = {
        ...head,
        author: "human",
        createdAt: iso(this.journal.now()),
        note: "本人编辑",
        sections: head.sections.map((s) => ({ ...s, refs: [...s.refs] })),
      };
      delete v.decision;
      delete v.editedPreview;
      let changed = true;
      let state = String(this.current(doc.id)?.state ?? "current") as CoreDocument["status"];
      const readAt =
        "choice" in input || "title" in input || "adjustPlan" in input
          ? readingForEdit(this.journal, doc, state)
          : undefined;
      if ("title" in input) {
        const merged = merge(base, head, input);
        v.title = merged.title;
        v.sections = merged.sections;
        v.body = joinSections(merged.sections);
        changed = v.title !== head.title || v.body !== head.body;
        if (changed) {
          const touched = new Set(merged.modified.flatMap((s) => s.refs));
          if (touched.size || (v.body !== head.body && doc.proposals.some((p) => p.edited))) {
            if (state === "current") state = "pending";
            doc.proposals = doc.proposals.filter((p) => p.edited).map(holdForRetry);
          }
          if (v.body !== head.body) this.db.run("UPDATE matters SET basis='' WHERE id=?", doc.id);
        }
      } else {
        check(
          (!doc.documentRefs || currentReferences(this.db, doc.documentRefs)) &&
            head.revision === input.revision &&
            state === "current" &&
            windowState(doc, this.journal.now()) === "current",
          "依据或版本已更新，请重新核对"
        );
        const proposal = requireItem(doc.proposals.find((p) => p.id === input.proposal));
        if ("adjustPlan" in input) {
          check(readAt, "请更新脉络后再核对这份方案");
          requestPlanReview(this.journal, doc, proposal);
          state = "pending";
          v.note = "本人要求按手改内容联动调整方案";
        } else if ("reprepare" in input) {
          const body = checkedReplacement(this.journal, doc, proposal, String(this.current(doc.id)!.basis));
          check(body, "新预览或依据已变化，请更新脉络后核对");
          const before = proposal.body;
          activatePreview(proposal, body, input.accept);
          if (input.accept) {
            v.note = "本人逐项核对了方案变更";
            v.editedPreview = {
              id: proposal.id,
              title: proposal.title,
              target: proposal.target,
              body: proposal.body,
              before,
            };
          } else v.note = "本人选择了按当前依据重新准备的预览";
        } else if ("acceptDraftRevision" in input) {
          check(proposal.state !== "changed", "预览已失效，不能沿用");
          const rev = requireItem(proposal.draftRevision, "当前没有待采纳的修订版本");
          const before = proposal.body;
          proposal.body = rev.body;
          proposal.edited = true;
          delete proposal.draftRevision;
          setProposalLocked(this.db, proposal.id, true, iso(this.journal.now()));
          v.note = "本人采纳了基于新依据的草稿修订";
          v.editedPreview = {
            id: proposal.id,
            title: proposal.title,
            target: proposal.target,
            body: proposal.body,
            before,
          };
        } else if ("rejectDraftRevision" in input) {
          const rev = requireItem(proposal.draftRevision, "当前没有待处理的修订版本");
          markProposalRevisionRejected(this.db, proposal.id, rev.hash, iso(this.journal.now()));
          delete proposal.draftRevision;
          v.note = "本人保留了原草稿版本";
        } else if ("choice" in input) {
          check(proposal.state !== "changed", "预览已失效，不能沿用");
          check(proposal.kind === "decision", "只能采纳当前决策选项");
          const chosen = requireItem(proposal.options[input.choice], "该选项不存在");
          v.author = "decision";
          v.note = "本人拍板";
          v.decision = {
            proposal: proposal.id,
            basis: proposal.refs,
            text: chosen.text,
            request: proposal.request,
            owner: this.db.auth.selection.name,
            memory: saveChoice(this.journal, doc, proposal, chosen.text, input.requestId),
          };
          doc.decisions.push(chosen.text);
          v.sections.push({
            id: key(doc.id, "decision", input.requestId),
            human: false,
            text: "本人决定 · " + chosen.text,
            refs: proposal.refs,
          });
          v.body = joinSections(v.sections);
          state = "pending";
          doc.proposals = doc.proposals.filter((p) => p.id !== proposal.id);
        } else {
          check(proposal.state !== "changed", "预览已失效，不能沿用");
          check(proposal.state === "preview" && proposal.kind !== "patch", "此内容仅供对比");
          v.note = "本人修改了待审内容";
          changed = proposal.body !== input.body;
          const before = proposal.body;
          proposal.body = input.body;
          proposal.edited = true;
          delete proposal.draftRevision;
          setProposalLocked(this.db, proposal.id, true, iso(this.journal.now()));
          v.editedPreview = {
            id: proposal.id,
            title: proposal.title,
            target: proposal.target,
            body: input.body,
            before,
          };
        }
      }
      if (changed) {
        v.revision++;
        Object.assign(doc, plain(v), { status: state });
        delete doc.editedPreview;
        addRevision(this.db, v);
        if (state === "pending") offerAfterEdit(this.journal, doc, readAt);
        this.db.run(
          "UPDATE matters SET revision=?,state=?,data=? WHERE id=?",
          v.revision,
          state,
          JSON.stringify(doc),
          doc.id
        );
        if (state === "pending") clearDuties(this.db, doc.id);
        else publishDuties(this.db, doc, String(this.current(doc.id)?.basis ?? ""));
      }
      this.db.run("INSERT INTO requests VALUES(?,?,?,?)", input.requestId, digest, doc.id, v.revision);
      return plain(changed ? v : head);
    });
  }
}
