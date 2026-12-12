import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  CoreProgress, CoreRevision, CoreSelection, CoreStage, LoomDomain, SourceKind, SourceCoverage,
} from "../../../shared/src/LoomCoreTypes.js";

const id = z.string().trim().min(1).max(256);
const text = z.string().trim().min(1).max(200);
export const selectionSchema = z.strictObject({
  name: z.string().trim().max(80),
  role: z.string().trim().max(180),
  rules: z.string().trim().max(2000),
  projectIds: z.array(id).max(20),
  personalProjectIds: z.array(id).max(20).optional(),
  mailIds: z.array(id).max(10),
  captures: z.boolean(),
});
export const emptySelection: CoreSelection = {
  name: "", role: "", rules: "", projectIds: [], mailIds: [], captures: false,
};
const change = { requestId: id, id, revision: z.number().int().positive() };
export const editSchema = z.strictObject({ ...change, title: text, body: z.string().max(120000) });
export const decideSchema = z.strictObject({ ...change, proposal: id, choice: z.number().int().min(0).max(7) });
export const previewSchema = z.strictObject({ ...change, proposal: id, body: z.string().max(30000) });

/** Host-minted binding. Paths/passwords/API keys do not belong to these records. */
export interface Binding {
  source: string;
  category: SourceKind;
  label: string;
  account: string;
  domain: LoomDomain;
  fingerprint: string;
}
export interface Authorization {
  selection: CoreSelection;
  revision: number;
  engine: string;
  bindings: Binding[];
}
export interface Original {
  object: string;
  version: string;
  origin: string;
  when: string;
  title: string;
  locator: string;
  text: string;
  actor: string;
  stamp?: string;
  mail?: { message: string; replyTo: string; recipient: string; direct: boolean; sentBySelf: boolean };
}
/** Content-free version hints for an overlapping listing. Never accept a hint without rechecking membership. */
export type ReadIndex = Array<{ id: string; object: string; version: string; stamp?: string }>;
export interface ReadPage {
  source: string;
  fingerprint: string;
  from: string;
  until: string;
  items: Original[];
  unchanged?: string[];
  gaps: string[];
  cursor: string;
  next: string;
  /** Only an actual closed range listing can retire missing originals. */
  complete: boolean;
}
export interface StoredOriginal extends Original {
  id: string;
  source: string;
  domain: LoomDomain;
  account: string;
  category: SourceKind;
  collected: string;
}
export interface Block {
  id: string;
  evidence: StoredOriginal;
  offset: number;
  content: string;
}
export interface Grant {
  runId: string;
  generation: number;
  revision: number;
  asOf: string;
  model: string;
  expires: number;
}
export interface Request {
  stage: Exclude<CoreStage, "S0">;
  system: string;
  input: string;
  hash: string;
}
export interface ModelResponse {
  text: string;
  reported: string;
  rejected?: string;
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
}
export interface Services {
  read(binding: Binding, options: { cursor: string; until: string; signal: AbortSignal; known: ReadIndex }): AsyncIterable<ReadPage>;
  infer(request: Request, signal: AbortSignal): Promise<ModelResponse>;
  check(signal: AbortSignal): Promise<void>;
  progress(progress: CoreProgress): void;
}
export interface IndexSnapshot {
  auth: Authorization;
  progress?: CoreProgress;
  coverage: SourceCoverage[];
}
export interface Section {
  id: string;
  text: string;
  human: boolean;
  refs: string[];
}
export interface StoredRevision extends CoreRevision {
  sections: Section[];
  sources: string[];
  authorities: string[];
  decision?: { proposal: string; text: string; basis: string[]; request: string; owner: string };
}
/** A label or source name alone cannot re-authorize a different user, space or binding. */
export function authorityMap(bindings: Binding[]) {
  return new Map(bindings.map(b => [b.source, key(b.source, b.category, b.domain, b.account, b.fingerprint)]));
}

export function authorizedRevision(v: StoredRevision, allowed: ReadonlyMap<string,string>) {
  return !!v.sources.length && v.authorities?.length === v.sources.length &&
    v.sources.every((s,i) => !!allowed.get(s) && allowed.get(s) === v.authorities[i]);
}

// SQLite JSON and structured clone need not preserve the host's insertion order.
// Arrays remain ordered (e.g. choices and evidence references are positional).
function canonical(_field: string, value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, (value as Record<string, unknown>)[k]]));
}
export const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts, canonical)).digest("hex");
export const key = (...parts: unknown[]) => hash(...parts).slice(0, 32);
// The host is the only issuer of origin IDs. Equal prose from different objects is never a shared origin.
export const originalKey = (o: StoredOriginal) => key(o.domain, o.origin, o.version, o.when, o.title, o.text,
  o.mail ? [o.account, o.category, o.actor, o.mail] : null);
export const date = (s: string) => {
  const value = Date.parse(s);
  if (!Number.isFinite(value)) throw new Error("时间缺少可核实的时点");
  return value;
};
export const iso = (n: number) => new Date(n).toISOString();
export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
export const requireItem = <T>(item: T | undefined | null, error = "对象已变化，请刷新") => {
  check(item != null, error);
  return item;
};
export const unique = <T>(list: T[]) => [...new Set(list)];
export const readableError = (e: unknown) => e instanceof z.ZodError
  ? "返回结构不完整 · " + e.issues.slice(0, 4).map(i => i.path.join(".") + " " + i.code).join(", ")
  : (e instanceof Error ? e.message : "脉络处理失败").slice(0, 300);
