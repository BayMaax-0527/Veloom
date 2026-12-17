import { z } from "zod";
import type { LibraryDocument } from "../../../shared/src/LoomCoreTypes.js";
import {
  check,
  editSchema,
  FORMAT,
  hash,
  key,
  selectionSchema,
  type StoredRevision,
  unique,
} from "./Contracts.js";

type Paragraph = LibraryDocument["paragraphs"][number];
type Content = Omit<Paragraph, "revision" | "digest">;

const LIBRARY_VOLUME_LIMIT = 50_000;
const docId = (scope: string, slot: string, volume: number) => "doc:" + key("memory", scope, slot, volume);
const paragraphText = (p: readonly Pick<Content, "text">[]) => p.map((s) => s.text).join("\n\n");
function paragraphContent(p: Content): Content {
  return {
    id: p.id,
    text: p.text,
    human: p.human,
    refs: unique(p.refs).sort(),
    ...(p.period ? { period: p.period } : {}),
    ...(p.topic ? { topic: p.topic } : {}),
    ...(p.pattern ? { pattern: true } : {}),
    ...(p.members?.length ? { members: p.members } : {}),
  };
}
const paragraphSignature = (p: Content) => hash(paragraphContent(p));

const tag = z.string().regex(/^[0-9a-f]{32}$/);
const digestHex = z.string().regex(/^[0-9a-f]{64}$/);
const libraryDocId = z.string().regex(/^doc:[0-9a-f]{32}$/);
const label = z.string().max(256);
const positive = z.number().int().positive();
const pointer = z.strictObject({ id: tag, revision: positive, digest: digestHex });
const paragraph = pointer.extend({
  text: z.string().max(LIBRARY_VOLUME_LIMIT),
  refs: z.array(tag).max(5000),
  human: z.boolean(),
  period: label.optional(),
  topic: label.optional(),
  pattern: z.boolean().optional(),
  members: z.array(tag).max(5000).optional(),
});
const version = z.strictObject({
  id: libraryDocId,
  title: label.min(1).max(200),
  domain: z.enum(["work", "personal"]),
  group: label,
  topic: label,
  role: z.enum(["domain", "entity", "case", "matter", "playbook"]),
  note: label,
  author: z.enum(["model", "human", "decision"]),
  createdAt: z.iso.datetime(),
  revision: positive,
  parts: z.array(pointer).max(25001),
});
const record = z.strictObject({
  ref: tag,
  origin: tag,
  start: z.number().int().nonnegative(),
  end: positive.max(256000),
  seal: digestHex,
  source: label.min(1).optional(),
  when: z.iso.datetime().optional(),
});
const packed = z.strictObject({
  archived: z.strictObject({ asOf: z.iso.datetime(), owner: tag }).optional(),
  id: libraryDocId,
  slot: tag,
  scope: tag,
  physical: tag,
  source: label.min(1),
  volume: positive,
  members: z
    .array(z.strictObject({ source: label.min(1), authority: tag, physical: tag }))
    .min(1)
    .max(160),
  priority: z.number().int().min(0).max(100),
  state: z.enum(["current", "history"]),
  versions: z.array(version).min(1).max(105),
  nodes: z.array(paragraph),
  references: z.array(record).min(1),
  suppressed: z.array(z.strictObject({ anchor: tag, signature: digestHex })),
});
export const libraryPayload = z.array(packed);
export type Packed = z.infer<typeof packed>;
const pin = (p: { id: string; revision: number }) => key(p.id, p.revision);

export function checkLibraryPayload(items: Packed[]) {
  check(unique(items.map((h) => h.id)).length === items.length, "记忆文档标识重复");
  for (const h of items) {
    check(
      h.id === docId(h.scope, h.slot, h.volume) &&
        unique(h.members.map((m) => m.source)).length === h.members.length,
      "文档恢复身份无效"
    );
    check(
      h.references.every((r) => !r.source || h.members.some((m) => m.source === r.source)) &&
        (!h.archived || (h.state === "history" && h.source === "backup:" + h.scope)),
      "备份来源与文档归属不一致"
    );
    const nodes = new Map(h.nodes.map((p) => [pin(p), p]));
    const sources = new Set(h.references.map((r) => r.ref));
    const used = new Set<string>();
    check(
      nodes.size === h.nodes.length &&
        sources.size === h.references.length &&
        h.references.every((r) => r.end > r.start),
      "文档段落或引文重复"
    );
    for (const p of nodes.values())
      check(
        paragraphSignature(p) === p.digest &&
          (p.human || p.refs.length > 0) &&
          p.refs.length === unique(p.refs).length &&
          p.refs.every((r) => sources.has(r)),
        "段落校验或来源定位不匹配"
      );
    const first = h.versions[0];
    for (const [i, v] of h.versions.entries()) {
      check(
        v.id === h.id &&
          v.domain === first.domain &&
          (!i || v.revision > h.versions[i - 1].revision) &&
          unique(v.parts.map((p) => p.id)).length === v.parts.length,
        "文档修订号或归属不一致"
      );
      const parts = v.parts.map((r) => {
        const p = nodes.get(pin(r));
        check(p && r.revision <= v.revision && p.digest === r.digest, "缺少文档段落版本");
        used.add(pin(p));
        return p;
      });
      check(paragraphText(parts).length <= LIBRARY_VOLUME_LIMIT, "恢复文档超过单篇上限");
    }
    check(used.size === nodes.size, "存在无法定位的文档片段");
  }
}

const id = z.string().min(1).max(256);
const line = z.string().max(2000);
const body = editSchema.shape.body;
const ids = z.array(id).max(5000);
const domain = z.enum(["work", "personal"]);
export const snapshotRevisionSchema = z.strictObject({
  id,
  revision: z.number().int().positive(),
  title: line,
  body,
  author: z.enum(["model", "human", "decision"]),
  createdAt: z.iso.datetime(),
  note: line,
  sections: z.array(z.strictObject({ id, text: body, human: z.boolean(), refs: ids })),
  sources: ids,
  authorities: z.array(z.string().regex(/^[a-f0-9]{32}$/)).max(5000),
  decision: z
    .strictObject({
      proposal: id,
      text: line,
      basis: ids,
      request: id,
      owner: line,
      memory: z
        .strictObject({
          id: id.regex(/^doc:[a-f0-9]{32}$/),
          anchor: id.regex(/^[a-f0-9]{32}$/),
          revision: z.number().int().positive(),
          digest: id.regex(/^[a-f0-9]{64}$/),
          refs: ids,
        })
        .optional(),
    })
    .optional(),
  editedPreview: z.strictObject({ id, title: line, target: line, body, before: body.optional() }).optional(),
});

export type LedgerRevision = StoredRevision & { fromSnapshot?: true };
export function logicalHistory(rows: LedgerRevision[]) {
  return [...rows.filter((v) => v.fromSnapshot), ...rows.filter((v) => !v.fromSnapshot)];
}

export function checkStoredRevision({ fromSnapshot, ...v }: LedgerRevision) {
  check(body.safeParse(v.body).success, "合并后的正文超过长度上限，已保留上一版本，请精简正文后重试");
  check(snapshotRevisionSchema.safeParse(v).success, "版本无法完整备份，已保留上一版本");
}

const dateField = z
  .string()
  .max(80)
  .refine((value) => Number.isFinite(Date.parse(value)))
  .nullable();
export const personalSchema = z.strictObject({
  id: id.regex(/^manual:[a-f0-9-]{36}$/),
  title: z.string().trim().min(1).max(500),
  notes: body,
  dueAt: dateField,
  domain,
  status: z.enum(["pending", "done", "deleted", "dismissed"]),
  snooze: dateField,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Personal = z.infer<typeof personalSchema>;

const entry = z.strictObject({
  id,
  domain,
  period: line,
  group: line,
  topic: line,
  clearScopes: z
    .array(z.string().regex(/^[a-f0-9]{32}$/))
    .max(160)
    .optional(),
  history: z.array(snapshotRevisionSchema).min(1),
  references: z.array(
    z.strictObject({
      id,
      origin: id,
      source: id,
      version: id,
      start: z.number().int().nonnegative(),
      end: z.number().int().positive(),
      locator: line,
    })
  ),
  links: z.array(z.strictObject({ left: id, right: id, relation: line, why: line })),
  edits: z.array(z.strictObject({ id, title: line, body, target: line })),
});
const omittedLibrary = z
  .strictObject({
    documents: z.number().int().positive(),
    versions: z.number().int().positive(),
  })
  .refine((c) => c.documents <= c.versions);
export const snapshotPayloadSchema = z.strictObject({
  lite: z.record(z.string(), z.unknown()).optional(),
  library: libraryPayload.optional(),
  takenAt: z.iso.datetime().optional(),
  archivedEntries: z
    .array(z.strictObject({ asOf: z.iso.datetime(), owner: z.string().regex(/^[a-f0-9]{32}$/), entry }))
    .optional(),
  deliveryGuards: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  format: z.literal(FORMAT),
  entries: z.array(entry),
  personal: z.array(personalSchema),
  profile: selectionSchema.pick({ name: true, role: true, rules: true }),
  withheld: z
    .strictObject({
      sealed: z.number().int().nonnegative(),
      restricted: z.number().int().nonnegative(),
      library: omittedLibrary.optional(),
    })
    .optional(),
});
export type SnapshotBody = z.infer<typeof snapshotPayloadSchema>;
export interface CoreBackup {
  data: SnapshotBody;
  digest: string;
}
export interface SnapshotPort {
  snapshot(): Promise<CoreBackup>;
  restore(data: CoreBackup): Promise<string>;
}

export function parseSnapshot(raw: unknown): CoreBackup {
  const value = z.strictObject({ data: snapshotPayloadSchema, digest: z.string() }).parse(raw);
  check(value.digest === hash(value.data), "脉络快照校验失败");
  checkLibraryPayload(value.data.library ?? []);
  check(unique(value.data.entries.map((x) => x.id)).length === value.data.entries.length, "事项重复");
  check(unique(value.data.personal.map((x) => x.id)).length === value.data.personal.length, "待办重复");
  for (const e of [...value.data.entries, ...(value.data.archivedEntries ?? []).map((v) => v.entry)]) {
    check(e.references.length > 0, "事项缺少来源定位");
    const refs = new Set(e.references.map((r) => r.id));
    const latest = e.history.at(-1)!;
    check(
      e.references.every(
        (r) => r.start < r.end && r.end <= 256000 && r.locator && latest.sources.includes(r.source)
      ) && refs.size === e.references.length,
      "快照包含无效引用或来源"
    );
    check(unique(e.edits.map((v) => v.id)).length === e.edits.length, "快照中的手改预览重复");
    for (const edit of e.edits) {
      const prior = e.history.findLast(
        (v) => v.editedPreview?.id === edit.id && v.editedPreview.target === edit.target
      );
      check(prior?.editedPreview?.body === edit.body, "快照预览与手改记录不一致");
    }
    check(
      e.links.every((l) => refs.has(l.left) && refs.has(l.right) && l.left !== l.right),
      "快照缺少关系端点"
    );
    e.history.forEach((v, i) => {
      check(
        v.id === e.id && v.revision === i + 1 && v.sections.map((p) => p.text).join("\n\n") === v.body,
        "快照的事项版本缺失或正文不一致"
      );
      check(
        v.sources.length &&
          unique(v.sources).length === v.sources.length &&
          v.authorities.length === v.sources.length &&
          unique(v.authorities).length === v.authorities.length,
        "快照的授权标签缺失或重复"
      );
      check(unique(v.sections.map((s) => s.id)).length === v.sections.length, "快照的段落标识重复");
      check((v.author === "decision") === !!v.decision, "快照决定缺失或作者不符");
      if (v.decision) check(v.decision.basis.length > 0 && v.decision.owner.trim(), "快照决定依据无效");
      if (v.editedPreview) check(v.author === "human", "快照编辑记录无效");
    });
  }
  return value;
}
