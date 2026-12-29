import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { isProjectVisibleSource } from "./LoomCoverageSummary.js";
import type { LiteCitation } from "./LoomSearch.js";
import type { Original } from "./LoomWork.js";

export interface AliasResolutionScope {
  domain: LiteDomain;
  external?: boolean;
  sourceIds?: readonly string[];
  projectId?: string;
  activeSourcesOnly?: boolean;
  now?: number;
}

export interface CandidateAliasEntry {
  alias: string;
  ambiguousAlias: true;
  reason: "homonym_collision" | "unverified_domain_or_no_sent";
}

export interface EntityAliasIndex {
  /** Return all normalized verified aliases (including the normalized input itself). */
  verifiedAliasesOf(identifier: string | undefined | null): Set<string>;
  /** Return cross-source verified actor/email IDs (excluding bare display names unless uniquely linked). */
  verifiedCounterpartyIdsOf(identifier: string | undefined | null): Set<string>;
  /** Expand a collection of target hints using ONLY `verified_alias` equivalents (never `candidate_alias`). */
  expandVerifiedTargets(targets: Iterable<string>): Set<string>;
  /** True when `a` and `b` normalize to the same non-ambiguous entity or belong to the same `verified_alias` group. */
  areVerifiedSameEntity(a: string | undefined | null, b: string | undefined | null): boolean;
  /** Return ambiguous/external candidate aliases tagged `ambiguousAlias: true` (never used to rewrite recipients or merge preferences). */
  candidateAliasesOf(identifier: string | undefined | null): CandidateAliasEntry[];
  /** True when a display name or handle has homonym collisions or unverified candidate aliases. */
  isAmbiguousAlias(identifier: string | undefined | null): boolean;
}

const SINGLE_EMAIL_RE = /^[a-z\d.!#$%&'*+/=?^_{|}~+-]+@[a-z\d-]+(?:\.[a-z\d-]+)+$/i;
const EXTRACT_EMAIL_RE = /[a-z\d.!#$%&'*+/=?^_{|}~+-]+@[a-z\d-]+(?:\.[a-z\d-]+)+/gi;

const PUBLIC_FREEMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.co.jp",
  "icloud.com",
  "me.com",
  "mac.com",
  "qq.com",
  "vip.qq.com",
  "foxmail.com",
  "163.com",
  "vip.163.com",
  "126.com",
  "yeah.net",
  "sina.com",
  "sina.cn",
  "sohu.com",
  "aliyun.com",
  "139.com",
  "189.cn",
  "proton.me",
  "protonmail.com",
  "aol.com",
  "gmx.com",
  "mail.com",
]);

const ALIAS_TOPIC_KEYWORDS = new Set([
  "alias",
  "identity",
  "contact_alias",
  "同人",
  "别名",
  "身份关联",
  "联系人关联",
  "账号关联",
  "邮箱关联",
  "联系人别名",
]);

const ALIAS_NARRATIVE_CUES = [
  "是同一人",
  "为同一人",
  "同一个人",
  "即同一人",
  "是同一个人",
  "钉钉是",
  "飞书是",
  "企微是",
  "企业微信是",
  "邮箱是",
  "邮箱为",
  "别名是",
  "别名为",
  "花名是",
  "花名为",
  "账号是",
  "same person",
  "alias is",
  "email is",
];

export function normalizeEntityKey(raw: string | undefined | null): string {
  return (raw ?? "").trim().toLowerCase();
}

export function isValidSingleEmail(raw: string | undefined | null): boolean {
  const clean = normalizeEntityKey(raw);
  return clean.length >= 5 && clean.length <= 254 && SINGLE_EMAIL_RE.test(clean);
}

function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at > 0 ? email.slice(at + 1).toLowerCase() : "";
}

function splitRecipients(scopeText: string | undefined | null): string[] {
  if (!scopeText) return [];
  const out: string[] = [];
  for (const part of scopeText.split(/[,;]/)) {
    const clean = normalizeEntityKey(part);
    if (clean) out.push(clean);
  }
  return out;
}

class DisjointSet {
  private readonly parent = new Map<string, string>();

  ensure(x: string): string {
    let node = x;
    let cur = this.parent.get(node);
    if (cur === undefined) {
      this.parent.set(node, node);
      return node;
    }
    while (true) {
      const next = this.parent.get(cur);
      if (next === undefined || next === cur) break;
      this.parent.set(node, next);
      node = cur;
      cur = next;
    }
    return cur;
  }

  union(a: string, b: string): void {
    if (!a || !b || a === b) {
      if (a) this.ensure(a);
      return;
    }
    const ra = this.ensure(a);
    const rb = this.ensure(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }

  groups(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const key of this.parent.keys()) {
      const root = this.ensure(key);
      let bucket = out.get(root);
      if (!bucket) {
        bucket = new Set();
        out.set(root, bucket);
      }
      bucket.add(key);
    }
    return out;
  }
}

const ALIAS_NEGATION_CUES = [
  "不是",
  "并非",
  "非同一",
  "不是同一",
  "不是同一个人",
  "不是一个人",
  "不同的人",
  "不同人",
  "重名",
  "同名不同人",
  "不是本人",
  "非本人",
  "别混淆",
  "不要混淆",
  "切勿混淆",
  "not the same",
  "different person",
  "different people",
  "not an alias",
  "not alias",
  "do not confuse",
  "separate person",
  "unrelated",
];

function isAsciiWordOrIdChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    ch === "_" ||
    ch === "-" ||
    ch === "@"
  );
}

function hasAsciiIdChars(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) return true;
  }
  return false;
}

function findUncoveredEntitySpan(
  haystackLower: string,
  needleLower: string,
  coveredSpans: ReadonlyArray<readonly [number, number]>
): [number, number] | null {
  if (needleLower.length < 2) return null;
  const needsAsciiBoundary = hasAsciiIdChars(needleLower);
  let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx < 0) return null;
    const end = idx + needleLower.length;
    const overlapsCovered = coveredSpans.some(([s, e]) => idx < e && end > s);
    if (!overlapsCovered) {
      if (!needsAsciiBoundary) return [idx, end];
      const before = idx > 0 ? haystackLower[idx - 1] : undefined;
      const after = end < haystackLower.length ? haystackLower[end] : undefined;
      const beforeIsDotInId = before === "." && idx >= 2 && isAsciiWordOrIdChar(haystackLower[idx - 2]);
      const afterIsDotInId =
        after === "." && end + 1 < haystackLower.length && isAsciiWordOrIdChar(haystackLower[end + 1]);
      if (
        !isAsciiWordOrIdChar(before) &&
        !beforeIsDotInId &&
        !isAsciiWordOrIdChar(after) &&
        !afterIsDotInId
      ) {
        return [idx, end];
      }
    }
    pos = idx + 1;
  }
  return null;
}

function classifyOwnerAliasFact(fact: {
  topic_key: string;
  supersession_key: string | null;
  narrative: string;
}): "structured" | "narrative" | null {
  const lowNarrative = fact.narrative.toLowerCase();
  if (ALIAS_NEGATION_CUES.some((cue) => lowNarrative.includes(cue))) return null;
  const sup = normalizeEntityKey(fact.supersession_key);
  if (sup.startsWith("alias:") || sup.startsWith("identity:")) return "structured";
  const topic = normalizeEntityKey(fact.topic_key);
  if (ALIAS_TOPIC_KEYWORDS.has(topic)) return "structured";
  if (ALIAS_NARRATIVE_CUES.some((cue) => lowNarrative.includes(cue))) return "narrative";
  return null;
}

export function resolveEntityAliases(db: DatabaseSync, scope: AliasResolutionScope): EntityAliasIndex {
  const external = scope.external ?? true;
  const now = scope.now ?? Date.now();
  const sourceRows = db
    .prepare(
      "SELECT source_id, category, domain, collection_state, access_tier, project_scope_id FROM sources_cursor WHERE domain=? AND collection_state!='removed'"
    )
    .all(scope.domain) as Array<{
    source_id: string;
    category: string;
    domain: string;
    collection_state: string;
    access_tier: string;
    project_scope_id: string | null;
  }>;

  const allowedSources = new Map<string, string>();
  for (const s of sourceRows) {
    if (scope.activeSourcesOnly && s.collection_state !== "active") continue;
    if (external && (s.access_tier !== "full" || s.collection_state === "restored")) continue;
    if (scope.sourceIds && !scope.sourceIds.includes(s.source_id)) continue;
    if (!isProjectVisibleSource(s, scope.projectId)) continue;
    allowedSources.set(s.source_id, s.category);
  }

  const dsu = new DisjointSet();
  const candidateMap = new Map<string, Map<string, CandidateAliasEntry["reason"]>>();
  const addCandidate = (a: string, b: string, reason: CandidateAliasEntry["reason"]) => {
    if (!a || !b || a === b) return;
    for (const [left, right] of [
      [a, b],
      [b, a],
    ] as const) {
      let bucket = candidateMap.get(left);
      if (!bucket) {
        bucket = new Map();
        candidateMap.set(left, bucket);
      }
      if (!bucket.has(right)) bucket.set(right, reason);
    }
  };

  if (allowedSources.size === 0) {
    return buildIndex(dsu, candidateMap, new Set(), new Set());
  }

  const origRows = db
    .prepare(
      `SELECT source_id, origin_class, actor_id, actor_name, recipient_scope, metadata_json
       FROM originals
       WHERE domain=? AND active=1 AND external_object<>'' AND origin_class<>'system' AND observed_at<=?`
    )
    .all(scope.domain, now) as Array<{
    source_id: string;
    origin_class: string;
    actor_id: string;
    actor_name: string;
    recipient_scope: string;
    metadata_json: string;
  }>;

  const ownerCorpDomains = new Set<string>();
  const ownerSentRecipients = new Set<string>();
  // Mail display name -> set of distinct normalized emails
  const mailNameToEmails = new Map<string, Set<string>>();
  // IM display name -> set of distinct normalized IM actor IDs
  const imNameToActorIds = new Map<string, Set<string>>();
  // Track all known actor IDs and display names
  const knownActorIds = new Set<string>();
  const knownNamesToIds = new Map<string, Set<string>>();

  const recordNameForId = (normName: string, normId: string) => {
    if (!normName || !normId || isValidSingleEmail(normName) || normName === normId) return;
    let ids = knownNamesToIds.get(normName);
    if (!ids) {
      ids = new Set();
      knownNamesToIds.set(normName, ids);
    }
    ids.add(normId);
  };

  for (const row of origRows) {
    const category = allowedSources.get(row.source_id);
    if (!category) continue;
    const actorId = normalizeEntityKey(row.actor_id);
    const actorName = normalizeEntityKey(row.actor_name);

    let meta: {
      mail?: { account?: string; senderName?: string; sentBySelf?: boolean; cc?: string[] | string };
      audience?: { email?: string; actorId?: string; sentBySelf?: boolean };
    } = {};
    if (row.metadata_json && row.metadata_json !== "{}") {
      try {
        meta = JSON.parse(row.metadata_json);
      } catch {
        meta = {};
      }
    }

    const explicitMetaActorId = normalizeEntityKey(meta.audience?.actorId);
    const hasExplicitPlatformId =
      Boolean(actorId) &&
      ((Boolean(explicitMetaActorId) && explicitMetaActorId === actorId) ||
        ((category === "cli" || category === "mcp") && Boolean(actorName) && actorId !== actorName));
    const isKeyedActorId = Boolean(actorId) && (isValidSingleEmail(actorId) || hasExplicitPlatformId);
    if (row.origin_class !== "owner" && isKeyedActorId) {
      knownActorIds.add(actorId);
    }

    const acct = normalizeEntityKey(meta.mail?.account);
    if (isValidSingleEmail(acct)) {
      const dom = emailDomain(acct);
      if (dom && !PUBLIC_FREEMAIL_DOMAINS.has(dom)) ownerCorpDomains.add(dom);
    }
    if (row.origin_class === "owner" && isValidSingleEmail(actorId)) {
      const dom = emailDomain(actorId);
      if (dom && !PUBLIC_FREEMAIL_DOMAINS.has(dom)) ownerCorpDomains.add(dom);
    }

    if (
      row.origin_class === "owner" &&
      (category === "sent" || category === "mail" || meta.mail?.sentBySelf)
    ) {
      for (const rcpt of splitRecipients(row.recipient_scope)) {
        if (isValidSingleEmail(rcpt)) ownerSentRecipients.add(rcpt);
      }
      const rawCc = meta.mail?.cc;
      const ccList = Array.isArray(rawCc) ? rawCc : typeof rawCc === "string" ? splitRecipients(rawCc) : [];
      for (const ccAddr of ccList) {
        const cleanCc = normalizeEntityKey(ccAddr);
        if (isValidSingleEmail(cleanCc)) ownerSentRecipients.add(cleanCc);
      }
    }

    // Rule 1: verified audience.email <-> keyed non-owner platform actor_id
    const audEmail = normalizeEntityKey(meta.audience?.email);
    if (row.origin_class !== "owner" && isValidSingleEmail(audEmail)) {
      knownActorIds.add(audEmail);
      if (isKeyedActorId) {
        dsu.union(actorId, audEmail);
      } else if (actorName && !isValidSingleEmail(actorName)) {
        // Track unkeyed display-name -> audience.email only for homonym collision detection (never DSU union)
        recordNameForId(actorName, audEmail);
      }
    }

    if (category === "mail" || category === "sent") {
      const email = isValidSingleEmail(actorId) ? actorId : isValidSingleEmail(actorName) ? actorName : "";
      const senderName = normalizeEntityKey(
        meta.mail?.senderName || (!isValidSingleEmail(actorName) ? row.actor_name : "")
      );
      if (email && senderName && !isValidSingleEmail(senderName) && row.origin_class !== "owner") {
        let emails = mailNameToEmails.get(senderName);
        if (!emails) {
          emails = new Set();
          mailNameToEmails.set(senderName, emails);
        }
        emails.add(email);
        recordNameForId(senderName, email);
      }
    } else if (category === "cli" || category === "mcp") {
      if (isKeyedActorId && actorName && !isValidSingleEmail(actorName) && row.origin_class !== "owner") {
        let imIds = imNameToActorIds.get(actorName);
        if (!imIds) {
          imIds = new Set();
          imNameToActorIds.set(actorName, imIds);
        }
        imIds.add(actorId);
        recordNameForId(actorName, actorId);
      }
    }
  }

  // Rule 2: explicit `owner` fact alias declarations
  const ownerFacts = db
    .prepare(
      `SELECT scope_target, topic_key, supersession_key, narrative, tags_text, citations_json
       FROM narrative_facts
       WHERE domain=? AND basis_kind='owner' AND recorded_until IS NULL
         AND created_at<=? AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)`
    )
    .all(scope.domain, now, now, now) as Array<{
    scope_target: string;
    topic_key: string;
    supersession_key: string | null;
    narrative: string;
    tags_text: string;
    citations_json: string;
  }>;

  const origSourceStmt = db.prepare(
    "SELECT source_id FROM originals WHERE original_id=? AND domain=? AND active=1 AND external_object<>'' AND observed_at<=?"
  );
  const factCitesStmt = db.prepare("SELECT citations_json FROM narrative_facts WHERE fact_id=? AND domain=?");
  const factSourcesAllowed = (citationsJson: string): boolean => {
    const queue = [citationsJson];
    const seenFacts = new Set<string>();
    const resolvedSources = new Set<string>();
    while (queue.length > 0) {
      let refs: LiteCitation[];
      try {
        refs = JSON.parse(queue.pop()!);
      } catch {
        return false;
      }
      if (!Array.isArray(refs) || refs.length === 0) return false;
      for (const r of refs) {
        if (!r || !(r.originalId || r.factId || r.sourceId)) return false;
        if (r.factId) {
          if (typeof r.factId !== "string") return false;
          if (!seenFacts.has(r.factId)) {
            const row = factCitesStmt.get(r.factId, scope.domain) as { citations_json?: unknown } | undefined;
            if (typeof row?.citations_json !== "string") return false;
            seenFacts.add(r.factId);
            queue.push(row.citations_json);
          }
        }
        if (r.originalId) {
          if (typeof r.originalId !== "string") return false;
          const orig = origSourceStmt.get(r.originalId, scope.domain, now) as
            | { source_id?: string }
            | undefined;
          if (!orig?.source_id || (r.sourceId && r.sourceId !== orig.source_id)) return false;
          if (!allowedSources.has(orig.source_id)) return false;
          resolvedSources.add(orig.source_id);
        } else if (r.sourceId) {
          if (typeof r.sourceId !== "string") return false;
          if (!allowedSources.has(r.sourceId)) return false;
          resolvedSources.add(r.sourceId);
        }
      }
    }
    return resolvedSources.size > 0;
  };

  const trustedUniqueIdForName = (name: string): string | undefined => {
    const allIds = knownNamesToIds.get(name);
    if (!allIds || allIds.size !== 1) return undefined;
    const onlyId = [...allIds][0]!;
    const imIds = imNameToActorIds.get(name);
    if (imIds && imIds.size === 1 && imIds.has(onlyId)) return onlyId;
    const mailEmails = mailNameToEmails.get(name);
    if (mailEmails && mailEmails.size === 1 && mailEmails.has(onlyId)) {
      const dom = emailDomain(onlyId);
      if (dom && ownerCorpDomains.has(dom) && ownerSentRecipients.has(onlyId)) return onlyId;
    }
    return undefined;
  };

  const sortedKnownActorIds = [...knownActorIds].sort((a, b) => b.length - a.length);
  const sortedKnownNames = [...knownNamesToIds.keys()].sort((a, b) => b.length - a.length);

  for (const f of ownerFacts) {
    const aliasKind = classifyOwnerAliasFact(f);
    if (!aliasKind || !factSourcesAllowed(f.citations_json)) continue;

    const combinedText = `${f.narrative} ${f.tags_text ?? ""}`;
    const lowCombined = combinedText.toLowerCase();
    const coveredSpans: Array<[number, number]> = [];
    const directEntities = new Set<string>();
    const mentionedNames = new Set<string>();

    for (const m of combinedText.matchAll(EXTRACT_EMAIL_RE)) {
      const em = normalizeEntityKey(m[0]);
      if (isValidSingleEmail(em)) {
        directEntities.add(em);
        if (m.index !== undefined) {
          coveredSpans.push([m.index, m.index + m[0].length]);
        }
      }
    }

    for (const id of sortedKnownActorIds) {
      if (isValidSingleEmail(id)) continue;
      const span = findUncoveredEntitySpan(lowCombined, id, coveredSpans);
      if (span) {
        coveredSpans.push(span);
        directEntities.add(id);
      }
    }

    for (const name of sortedKnownNames) {
      const span = findUncoveredEntitySpan(lowCombined, name, coveredSpans);
      if (span) {
        coveredSpans.push(span);
        mentionedNames.add(name);
      }
    }

    const scopeTarget = normalizeEntityKey(f.scope_target);
    if (scopeTarget && scopeTarget !== "*") {
      if (isValidSingleEmail(scopeTarget) || knownActorIds.has(scopeTarget)) {
        directEntities.add(scopeTarget);
      } else {
        mentionedNames.add(scopeTarget);
      }
    }

    // Group mentions into distinct logical entity units (name + its single trusted platform ID = 1 unit)
    const units: Array<Set<string>> = [];
    const addUnit = (members: Iterable<string>) => {
      const unit = new Set(members);
      if (!unit.size) return;
      const overlapping: number[] = [];
      for (let i = 0; i < units.length; i += 1) {
        for (const m of unit) {
          if (units[i]!.has(m)) {
            overlapping.push(i);
            break;
          }
        }
      }
      if (!overlapping.length) {
        units.push(unit);
        return;
      }
      const target = units[overlapping[0]!]!;
      for (const m of unit) target.add(m);
      for (let j = overlapping.length - 1; j >= 1; j -= 1) {
        const idx = overlapping[j]!;
        for (const m of units[idx]!) target.add(m);
        units.splice(idx, 1);
      }
    };

    for (const e of directEntities) addUnit([e]);
    for (const name of mentionedNames) {
      const trustedId = trustedUniqueIdForName(name);
      addUnit(trustedId ? [name, trustedId] : [name]);
    }

    // Unstructured narrative alias statements require an unambiguous 2-entity binding
    if (aliasKind === "narrative" && units.length !== 2) continue;

    const matchedEntities = new Set<string>();
    for (const u of units) {
      for (const m of u) matchedEntities.add(m);
    }
    const list = [...matchedEntities];
    if (list.length < 2) continue;
    for (let i = 1; i < list.length; i += 1) {
      dsu.union(list[0]!, list[i]!);
    }
  }

  // Rule 3: same corporate email domain + owner \Sent history + unique non-colliding senderName <-> IM actor_name
  const collidingNames = new Set<string>();
  for (const [name, emails] of mailNameToEmails.entries()) {
    if (emails.size > 1) collidingNames.add(name);
  }
  for (const [name, imIds] of imNameToActorIds.entries()) {
    if (imIds.size > 1) collidingNames.add(name);
  }

  for (const [name, emails] of mailNameToEmails.entries()) {
    const imIds = imNameToActorIds.get(name);
    if (!imIds || imIds.size === 0) continue;
    if (emails.size === 1 && imIds.size === 1 && !collidingNames.has(name)) {
      const email = [...emails][0]!;
      const imId = [...imIds][0]!;
      const dom = emailDomain(email);
      const alreadyVerified = dsu.ensure(email) === dsu.ensure(imId);
      if (alreadyVerified) {
        dsu.union(email, name);
      } else if (dom && ownerCorpDomains.has(dom) && ownerSentRecipients.has(email)) {
        dsu.union(email, imId);
        dsu.union(email, name);
      } else {
        addCandidate(email, imId, "unverified_domain_or_no_sent");
        addCandidate(name, email, "unverified_domain_or_no_sent");
        addCandidate(name, imId, "unverified_domain_or_no_sent");
      }
    } else {
      collidingNames.add(name);
      for (const email of emails) {
        addCandidate(name, email, "homonym_collision");
        for (const imId of imIds) {
          if (dsu.ensure(email) !== dsu.ensure(imId)) {
            addCandidate(email, imId, "homonym_collision");
          }
        }
      }
      for (const imId of imIds) {
        addCandidate(name, imId, "homonym_collision");
      }
    }
  }

  // Detect collisions across all display names and ONLY link verified/trusted single-channel display names:
  // NEVER union bare mail `senderName` from untrusted external emails into the verified DSU!
  for (const [name, ids] of knownNamesToIds.entries()) {
    if (collidingNames.has(name) || candidateMap.has(name)) continue;
    const roots = new Set([...ids].map((id) => dsu.ensure(id)));
    if (roots.size > 1) {
      collidingNames.add(name);
      for (const id of ids) addCandidate(name, id, "homonym_collision");
      continue;
    }
    if (roots.size !== 1) continue;
    const mailEmails = mailNameToEmails.get(name);
    const imIds = imNameToActorIds.get(name);
    if (mailEmails && mailEmails.size > 0 && (!imIds || imIds.size === 0)) {
      const email = [...mailEmails][0]!;
      const dom = emailDomain(email);
      const verifiedViaCorpSent = Boolean(dom && ownerCorpDomains.has(dom) && ownerSentRecipients.has(email));
      const verifiedViaRule2 = dsu.ensure(name) === dsu.ensure(email);
      if (verifiedViaCorpSent || verifiedViaRule2) {
        dsu.union(name, email);
      } else {
        addCandidate(name, email, "unverified_domain_or_no_sent");
      }
    } else if (imIds && imIds.size > 0 && (!mailEmails || mailEmails.size === 0)) {
      dsu.union(name, [...imIds][0]!);
    }
  }

  return buildIndex(dsu, candidateMap, collidingNames, knownActorIds);
}

function buildIndex(
  dsu: DisjointSet,
  candidateMap: Map<string, Map<string, CandidateAliasEntry["reason"]>>,
  collidingNames: Set<string>,
  knownActorIds: Set<string>
): EntityAliasIndex {
  const rootGroups = dsu.groups();
  const byMember = new Map<string, Set<string>>();
  for (const group of rootGroups.values()) {
    for (const member of group) {
      byMember.set(member, group);
    }
  }

  const verifiedAliasesOf = (identifier: string | undefined | null): Set<string> => {
    const norm = normalizeEntityKey(identifier);
    if (!norm) return new Set();
    if (collidingNames.has(norm) && !knownActorIds.has(norm) && !isValidSingleEmail(norm)) {
      return new Set([norm]);
    }
    const group = byMember.get(norm);
    return group ? new Set(group) : new Set([norm]);
  };

  const verifiedCounterpartyIdsOf = (identifier: string | undefined | null): Set<string> => {
    const norm = normalizeEntityKey(identifier);
    if (!norm) return new Set();
    const aliases = verifiedAliasesOf(norm);
    const out = new Set<string>();
    for (const item of aliases) {
      if (isValidSingleEmail(item) || knownActorIds.has(item)) {
        out.add(item);
      }
    }
    return out;
  };

  const expandVerifiedTargets = (targets: Iterable<string>): Set<string> => {
    const out = new Set<string>();
    for (const raw of targets) {
      const norm = normalizeEntityKey(raw);
      if (!norm) continue;
      out.add(norm);
      if (collidingNames.has(norm) && !knownActorIds.has(norm) && !isValidSingleEmail(norm)) {
        continue;
      }
      const group = byMember.get(norm);
      if (group) {
        for (const alias of group) out.add(alias);
      }
    }
    return out;
  };

  const areVerifiedSameEntity = (a: string | undefined | null, b: string | undefined | null): boolean => {
    const na = normalizeEntityKey(a);
    const nb = normalizeEntityKey(b);
    if (!na || !nb) return false;
    if (na === nb) {
      // Two occurrences of a colliding bare name (without matching actor_id) are NOT guaranteed same entity
      if (collidingNames.has(na) && !knownActorIds.has(na) && !isValidSingleEmail(na)) return false;
      return true;
    }
    if (
      (collidingNames.has(na) && !knownActorIds.has(na) && !isValidSingleEmail(na)) ||
      (collidingNames.has(nb) && !knownActorIds.has(nb) && !isValidSingleEmail(nb))
    ) {
      return false;
    }
    const groupA = byMember.get(na);
    return Boolean(groupA && groupA.has(nb));
  };

  const candidateAliasesOf = (identifier: string | undefined | null): CandidateAliasEntry[] => {
    const norm = normalizeEntityKey(identifier);
    if (!norm) return [];
    const bucket = candidateMap.get(norm);
    if (!bucket) return [];
    const verified = byMember.get(norm);
    const out: CandidateAliasEntry[] = [];
    for (const [alias, reason] of bucket.entries()) {
      if (verified?.has(alias)) continue;
      out.push({ alias, ambiguousAlias: true, reason });
    }
    return out;
  };

  const isAmbiguousAlias = (identifier: string | undefined | null): boolean => {
    const norm = normalizeEntityKey(identifier);
    if (!norm) return false;
    return collidingNames.has(norm) || candidateAliasesOf(norm).length > 0;
  };

  return {
    verifiedAliasesOf,
    verifiedCounterpartyIdsOf,
    expandVerifiedTargets,
    areVerifiedSameEntity,
    candidateAliasesOf,
    isAmbiguousAlias,
  };
}

/**
 * Sample recent owner replies (`origin_class = 'owner'`) addressed to any verified cross-channel alias
 * of the given counterparty identifiers. Never uses ambiguous/candidate aliases.
 */
export function queryVerifiedVoiceSamples(
  db: DatabaseSync,
  domain: LiteDomain,
  people: readonly string[],
  options?: {
    sourceIds?: readonly string[];
    maxSamples?: number;
    aliasIndex?: EntityAliasIndex;
    now?: number;
  }
): Original[] {
  const maxSamples = options?.maxSamples ?? 9;
  const now = options?.now ?? Date.now();
  const aliasIndex =
    options?.aliasIndex ??
    resolveEntityAliases(db, {
      domain,
      external: true,
      sourceIds: options?.sourceIds,
      activeSourcesOnly: true,
      now,
    });

  const allowedSet = options?.sourceIds ? new Set(options.sourceIds) : null;
  const sourceFilterSql = allowedSet ? " AND o.source_id IN (SELECT value FROM json_each(?))" : "";
  const rows = db
    .prepare(
      `SELECT o.*, s.category
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain
         AND s.access_tier='full' AND s.collection_state='active'
         AND s.category IN ('mail','sent','cli','mcp')
         AND o.origin_class='owner' AND o.active=1 AND o.external_object<>''
         AND o.observed_at<=?${sourceFilterSql}
       ORDER BY o.occurred_at DESC
       LIMIT 160`
    )
    .all(
      ...(allowedSet ? [domain, now, JSON.stringify([...allowedSet])] : [domain, now])
    ) as unknown as Original[];

  const uniquePeople = [...new Set(people)];
  const directThreadsByPerson = new Map<string, Set<string>>();
  if (uniquePeople.length > 0) {
    const dmThreadStmt = db.prepare(
      `SELECT DISTINCT o.thread_key
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain
         AND s.access_tier='full' AND s.collection_state='active'
         AND s.category IN ('mail','sent','cli','mcp')
         AND o.active=1 AND o.external_object<>'' AND o.origin_class='direct' AND o.thread_key<>''
         AND o.observed_at<=?${sourceFilterSql}
         AND lower(o.actor_id) IN (SELECT value FROM json_each(?))
         AND (
           SELECT COUNT(DISTINCT lower(o2.actor_id))
           FROM originals o2
           WHERE o2.domain=o.domain AND o2.thread_key=o.thread_key
             AND o2.active=1 AND o2.external_object<>''
             AND o2.origin_class NOT IN ('owner','system')
             AND o2.observed_at<=?
             AND o2.actor_id<>''
         ) <= 1`
    );
    for (const who of uniquePeople) {
      const cpIds = aliasIndex.verifiedCounterpartyIdsOf(who);
      if (!cpIds.size) continue;
      const args = allowedSet
        ? [domain, now, JSON.stringify([...allowedSet]), JSON.stringify([...cpIds]), now]
        : [domain, now, JSON.stringify([...cpIds]), now];
      const threadRows = dmThreadStmt.all(...args) as Array<{ thread_key: string }>;
      const threads = new Set<string>();
      for (const tr of threadRows) {
        if (tr.thread_key) threads.add(tr.thread_key);
      }
      if (threads.size > 0) directThreadsByPerson.set(who, threads);
    }
  }

  const out: Original[] = [];
  const seen = new Set<string>();

  for (const who of uniquePeople) {
    if (out.length >= maxSamples) break;
    const verifiedSet = aliasIndex.verifiedAliasesOf(who);
    if (!verifiedSet.size) continue;
    const personThreads = directThreadsByPerson.get(who);
    let perPerson = 0;
    for (const row of rows) {
      if (out.length >= maxSamples || perPerson >= 3) break;
      if (seen.has(row.original_id)) continue;
      const rcpts = splitRecipients(row.recipient_scope);
      const rcptMatched = rcpts.some((r) => verifiedSet.has(r));
      const threadMatched = Boolean(row.thread_key && personThreads?.has(row.thread_key));
      if (!rcptMatched && !threadMatched) continue;
      seen.add(row.original_id);
      out.push(row);
      perPerson += 1;
    }
  }

  return out;
}
