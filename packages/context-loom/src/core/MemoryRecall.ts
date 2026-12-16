import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { MemoryView } from "../../../shared/src/LoomMemoryTypes.js";
import { authorityMap, date } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { disclosure } from "./Disclosure.js";
import type { Journal } from "./Journal.js";
import {
  allowedEntries,
  compareLatest,
  correctionCurrent,
  day,
  entries,
  headFor,
  human,
  matchesOwnerKey,
  type Entry,
  type Scene,
} from "./MemoryStore.js";

const maxHints = 5;
const maxPreferenceEntries = 24;
const maxPreferenceChars = 3000;

const life: Record<Entry["kind"], number> = {
  correction: 180,
  preference: Infinity,
  goal: Infinity,
  adopted: 60,
  sent: 60,
  success: 365,
  failure: 365,
  idea: 90,
  collaborator: 365,
  case: 365,
};

const promptLabels: Partial<Record<Entry["kind"], string>> = {
  correction: "纠正",
  preference: "偏好",
  goal: "长期目标",
  success: "有效经验",
  failure: "反例",
};

export function expires(item: Entry, _peers: Entry[], _at: number): number {
  const end = date(item.supportedAt) + life[item.kind] * day;
  if (item.retiredAt) return Math.min(date(item.retiredAt) + 30 * day, end);
  return end;
}

const outcome = (item: Entry) => item.kind === "failure" || item.kind === "success";

function warning(item: Entry, rules: string): string {
  return disclosure(item.text, rules) || (item.sensitive ? "涉及以往的敏感材料，外发前请核对内容与范围" : "");
}

function toView(item: Entry, target: Scene, active: boolean, rules: string): MemoryView {
  const own = item.matter === target.matter;
  const derived = !own && outcome(item);
  const text = derived
    ? (item.kind === "failure" ? "本人反馈未奏效 · " : "本人反馈有效 · ") + item.text
    : item.text;
  const risk = warning(item, rules);
  return {
    id: item.id,
    kind: derived ? "case" : item.kind,
    text,
    createdAt: item.createdAt,
    ...(own && item.kind === "correction" && item.proposal ? { proposal: item.proposal } : {}),
    active,
    canUndo: own && human(item),
    ...(!own ? { fromPeriod: item.period } : {}),
    ...(risk ? { risk } : {}),
  };
}

export function memoryView(journal: Journal, doc: CoreDocument): MemoryView[] {
  const { db } = journal;
  const current = headFor(db, doc.id);
  if (!current || current.doc.revision !== doc.revision) return [];
  const now = journal.now();
  const rules = db.auth.selection.rules;
  const peers = allowedEntries(db, current.scene, now).sort(compareLatest);
  const own: MemoryView[] = [];
  const related: MemoryView[] = [];
  for (const item of peers) {
    const pin = item.correctionPin;
    const active = correctionCurrent(db, item) && expires(item, peers, now) > now;
    if (item.matter === doc.id && human(item)) {
      const row = toView(item, current.scene, active, rules);
      if (item.kind === "correction" && pin && !active) {
        row.canReassert = true;
      }
      own.push(row);
    } else if (active && related.length < maxHints) {
      related.push(toView(item, current.scene, active, rules));
    }
  }
  return [...own, ...related];
}

/**
 * Return active user-authored corrections, preferences, goals, and outcomes
 * scoped to the currently authorized owner and bindings so S2 can honor them natively.
 */
export function activeOwnerPreferences(db: CoreDatabase, now: number): string[] {
  const auth = db.auth;
  const allowed = new Set(authorityMap(auth.bindings).values());
  const all = entries(db);
  const active = all
    .filter((item) => {
      if (!human(item) || !promptLabels[item.kind]) return false;
      if (!matchesOwnerKey(item.owner, auth)) return false;
      if (!item.authorities.every((a) => allowed.has(a))) return false;
      if (!correctionCurrent(db, item)) return false;
      if (item.retiredAt && date(item.retiredAt) <= now) return false;
      if (date(item.createdAt) > now || date(item.supportedAt) > now) return false;
      return expires(item, all, now) > now;
    })
    .sort(compareLatest);

  const lines: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;
  for (const item of active) {
    if (lines.length >= maxPreferenceEntries) break;
    const label = promptLabels[item.kind];
    if (!label) continue;
    const line = `[${label}] ${item.text.trim()}`;
    if (seen.has(line)) continue;
    if (totalChars + line.length > maxPreferenceChars) break;
    seen.add(line);
    lines.push(line);
    totalChars += line.length;
  }
  return lines;
}
