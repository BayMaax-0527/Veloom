import type { DatabaseSync } from "node:sqlite";
import type { LiteCitation, LiteDomain } from "@veloom/shared/LoomLite.js";
import { isProjectVisibleSource } from "./LoomCoverageSummary.js";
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

function isExplicitAliasOwnerFact(fact: {
  topic_key: string;
  supersession_key: string | null;
  narrative: string;
}): boolean {
  const sup = normalizeEntityKey(fact.supersession_key);
  if (sup.startsWith("alias:") || sup.startsWith("identity:")) return true;
  const topic = normalizeEntityKey(fact.topic_key);
  if (ALIAS_TOPIC_KEYWORDS.has(topic)) return true;
  const lowNarrative = fact.narrative.toLowerCase();
  return ALIAS_NARRATIVE_CUES.some((cue) => lowNarrative.includes(cue));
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
    if (actorId) knownActorIds.add(actorId);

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

    // Rule 1: verified audience.email <-> IM actor_id
    const audEmail = normalizeEntityKey(meta.audience?.email);
    if (actorId && isValidSingleEmail(audEmail)) {
      dsu.union(actorId, audEmail);
      knownActorIds.add(audEmail);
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
      if (actorId && actorName && !isValidSingleEmail(actorName) && row.origin_class !== "owner") {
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

  const origSourceStmt = db.prepare("SELECT source_id FROM originals WHERE original_id=? AND domain=?");
  const factSourcesAllowed = (citationsJson: string): boolean => {
    try {
      const refs = JSON.parse(citationsJson) as LiteCitation[];
      if (!Array.isArray(refs) || refs.length === 0) return false;
      for (const r of refs) {
        if (!r.originalId) return false;
        const orig = origSourceStmt.get(r.originalId, scope.domain) as { source_id?: string } | undefined;
        if (!orig?.source_id || !allowedSources.has(orig.source_id)) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  for (const f of ownerFacts) {
    if (!factSourcesAllowed(f.citations_json) || !isExplicitAliasOwnerFact(f)) continue;
    const matchedEntities = new Set<string>();
    const scopeTarget = normalizeEntityKey(f.scope_target);
    if (scopeTarget && scopeTarget !== "*") matchedEntities.add(scopeTarget);
    const combinedText = `${f.narrative} ${f.tags_text ?? ""}`;
    for (const m of combinedText.matchAll(EXTRACT_EMAIL_RE)) {
      const em = normalizeEntityKey(m[0]);
      if (isValidSingleEmail(em)) matchedEntities.add(em);
    }
    const lowCombined = combinedText.toLowerCase();
    for (const id of knownActorIds) {
      if (id.length >= 2 && lowCombined.includes(id)) matchedEntities.add(id);
    }
    for (const [name, ids] of knownNamesToIds.entries()) {
      if (name.length >= 2 && lowCombined.includes(name)) {
        if (ids.size === 1) {
          for (const id of ids) matchedEntities.add(id);
        }
        matchedEntities.add(name);
      }
    }
    const list = [...matchedEntities];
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

  // Also link any globally unique non-colliding display name whose known IDs already belong to a single DSU root
  for (const [name, ids] of knownNamesToIds.entries()) {
    if (collidingNames.has(name) || candidateMap.has(name)) continue;
    const roots = new Set([...ids].map((id) => dsu.ensure(id)));
    if (roots.size === 1) {
      dsu.union(name, [...ids][0]!);
    } else if (roots.size > 1) {
      collidingNames.add(name);
      for (const id of ids) addCandidate(name, id, "homonym_collision");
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
  const aliasIndex =
    options?.aliasIndex ??
    resolveEntityAliases(db, {
      domain,
      external: true,
      sourceIds: options?.sourceIds,
      activeSourcesOnly: true,
      now: options?.now,
    });

  const rows = db
    .prepare(
      `SELECT o.*, s.category
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain
         AND s.access_tier='full' AND s.collection_state='active' AND s.category<>'agent_decision'
         AND o.origin_class='owner' AND o.active=1 AND o.external_object<>''
       ORDER BY o.occurred_at DESC
       LIMIT 160`
    )
    .all(domain) as unknown as Original[];

  const allowedSet = options?.sourceIds ? new Set(options.sourceIds) : null;
  const filteredRows = allowedSet ? rows.filter((r) => allowedSet.has(r.source_id)) : rows;

  const directThreadsForAliases = new Set<string>();
  if (people.length > 0) {
    const allTargets = new Set<string>();
    for (const p of people) {
      for (const id of aliasIndex.verifiedCounterpartyIdsOf(p)) allTargets.add(id);
    }
    if (allTargets.size > 0) {
      const threadRows = db
        .prepare(
          `SELECT DISTINCT o.thread_key
           FROM originals o
           JOIN sources_cursor s USING(source_id)
           WHERE o.domain=? AND o.domain=s.domain
             AND s.access_tier='full' AND s.collection_state='active'
             AND o.active=1 AND o.origin_class='direct' AND o.thread_key<>''
             AND lower(o.actor_id) IN (SELECT value FROM json_each(?))`
        )
        .all(domain, JSON.stringify([...allTargets])) as Array<{ thread_key: string }>;
      for (const tr of threadRows) {
        if (tr.thread_key) directThreadsForAliases.add(tr.thread_key);
      }
    }
  }

  const out: Original[] = [];
  const seen = new Set<string>();

  for (const who of new Set(people)) {
    if (out.length >= maxSamples) break;
    const verifiedSet = aliasIndex.verifiedAliasesOf(who);
    if (!verifiedSet.size) continue;
    let perPerson = 0;
    for (const row of filteredRows) {
      if (out.length >= maxSamples || perPerson >= 3) break;
      if (seen.has(row.original_id)) continue;
      const rcpts = splitRecipients(row.recipient_scope);
      const rcptMatched = rcpts.some((r) => verifiedSet.has(r));
      const threadMatched = Boolean(row.thread_key && directThreadsForAliases.has(row.thread_key));
      if (!rcptMatched && !threadMatched) continue;
      seen.add(row.original_id);
      out.push(row);
      perPerson += 1;
    }
  }

  return out;
}
