import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { check, clearIdentity, key } from "@veloom/context-loom/core/Contracts";
import { primaryEngine } from "@veloom/context-loom/core/ModelScope";
import type { LiteDomain, LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import {
  dismissSupplement,
  isFuzzySupplementOffer,
  listActiveSupplementOffers,
  offeredSupplementByCode,
  type SupplementOffer,
  safeTemporaryPath,
} from "@veloom/context-loom/lite/LoomTemporary";
import { isLoomExport } from "@veloom/shared/LoomExport.js";
import type {
  LiteApproveSupplementRequest,
  LiteSupplementCandidate,
  LiteView,
} from "@veloom/shared/LoomLite.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath, isProtectedSensitiveFile } from "@veloom/shared/SensitivePathRules.js";
import type { Access } from "./CoreAccess.js";
import { isExportedFile } from "./CoreExportOrigins.js";
import { maxOfficeBytes, officeTypes } from "./CoreOffice.js";
import { allowedProjectRoot, excludedLocation, projectBinding, temporaryFile } from "./CoreSources.js";
import { lastLiteClear } from "./LiteSourcesScope.js";

function withinPath(outer: string, inner: string): boolean {
  const rel = relative(resolve(outer), resolve(inner));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function eligibleProjectRoot(dataDir: string, projectPath: string): boolean {
  if (withinPath(projectPath, dataDir) || dirname(resolve(projectPath)) === resolve(projectPath)) {
    return false;
  }
  if (withinPath(dataDir, projectPath) && !withinPath(join(dataDir, "personal-workspace"), projectPath)) {
    return false;
  }
  return allowedProjectRoot(projectPath);
}

export interface SupplementCandidate {
  id: string;
  code: string;
  projectId: string;
  projectName: string;
  relativePath: string;
  fileIdentity: string;
  label: string;
  purpose: string;
  until: string;
}

export interface SupplementMatchOptions {
  dataDir?: string | null;
  now?: number;
  offerCode?: string;
}

export interface ApproveSupplementInput {
  code: string;
  candidateId?: string;
  fileIdentity?: string;
  projectId: string;
  relativePath: string;
  popup?: boolean;
}

function supplementFileFingerprint(stat: { ino: number; mtimeMs: number; size: number }): string {
  return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
}

function isPersonalWorkspaceProject(
  project: { id: string; name: string; path: string },
  dataDir?: string | null
): boolean {
  if (project.id === "personal-workspace") return true;
  const resolvedPath = resolve(project.path);
  if (dataDir && withinPath(join(dataDir, "personal-workspace"), resolvedPath)) return true;
  const parts = resolvedPath.split(sep).map((s) => s.toLowerCase());
  const idx = parts.lastIndexOf("personal-workspace");
  return idx >= 0 && (idx === parts.length - 1 || parts[idx - 1] === "veloom-data");
}

const SUPPORTED_SUPPLEMENT_FILE_RE = /\.(?:md|mdx|txt|csv|tsv|rst|json|vmap|docx|xlsx|pptx|pdf)$/i;
const DISALLOWED_DIR_OR_FILE_RE =
  /^(?:\.|node_modules$|dist$|build$|release$|coverage$|target$|vendor$|looms?$|loom2$|loom-core$|VeloomLoom$|veloom-data$|backups?$|auto-backups$|secrets?(?:\.|$)|credentials?(?:\.|$)|veloom-backup-|veloom-project-backup-|veloom-auto-)/i;
const LEGACY_MARKERS = new Set(["summary.md", "index.md", "loom.sqlite"]);
const MAX_TEXT_FILE_BYTES = 256_000;
const MAX_WALK_DEPTH = 6;
const MAX_WALK_ENTRIES = 1500;
const MAX_CANDIDATES_PER_OFFER = 3;
const UNAVAILABLE_MSG = "无法精确核对该候选文件或授权边界，未执行单次补查。";

function norm(s: string): string {
  return s.normalize("NFKC").toLowerCase().trim();
}

function isDisallowedSegment(segment: string): boolean {
  const n = segment.normalize("NFKC");
  return DISALLOWED_DIR_OR_FILE_RE.test(n) || n.startsWith("~$") || isLoomExport(n);
}

function isLegacyLoomFolder(names: string[]): boolean {
  const lower = names.map((n) => norm(n));
  return (
    lower.includes("loom.sqlite") || (lower.includes("notes") && lower.some((n) => LEGACY_MARKERS.has(n)))
  );
}

function isProjectEligibleForDomain(
  access: Access,
  project: { id: string; name: string; path: string },
  domain: LiteDomain,
  dataDir?: string | null
): boolean {
  if (!allowedProjectRoot(project.path) || excludedLocation(project.path, access.excludedRoot)) return false;
  if (dataDir && !eligibleProjectRoot(dataDir, project.path)) return false;
  if (isPersonalWorkspaceProject(project, dataDir) && domain !== "personal") return false;
  const selection = access.auth.selection;
  if (selection.personalProjectIds?.includes(project.id) && domain !== "personal") return false;
  if (selection.projectIds.includes(project.id)) {
    const projectDomain = selection.personalProjectIds?.includes(project.id) ? "personal" : "work";
    if (projectDomain !== domain) return false;
  }
  const binding = access.auth.bindings.find((b) => b.category === "workspace" && b.account === project.id);
  if (binding) {
    if (binding.domain !== domain || binding.localOnly || selection.paused?.includes(binding.source)) {
      return false;
    }
  }
  return true;
}

function isPathAllowedForSupplement(params: {
  absPath: string;
  relPosix: string;
  projectRoot: string;
  access: Access;
  dataDir?: string | null;
}): boolean {
  const { absPath, relPosix, projectRoot, access, dataDir } = params;
  if (!safeTemporaryPath(relPosix)) return false;
  if (relPosix.split("/").some(isDisallowedSegment)) return false;
  if (excludedLocation(absPath, access.excludedRoot)) return false;
  if (isProtectedSensitiveFile(relPosix, access.protectedFilePatterns).protected) return false;
  if (isProtectedSensitiveFile(absPath, access.protectedFilePatterns).protected) return false;
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: absPath,
    dataDir,
    allowedDataSubdirs: [projectRoot],
    protectedFilePatterns: access.protectedFilePatterns,
  });
  return !blocked.blocked;
}

async function matchSingleOffer(
  offer: SupplementOffer,
  access: Access,
  domain: LiteDomain,
  dataDir?: string | null
): Promise<SupplementCandidate[]> {
  const allProjects = (access.options.projects ?? []).filter((p) =>
    isProjectEligibleForDomain(access, p, domain, dataDir)
  );
  if (!allProjects.length) return [];

  if (!isFuzzySupplementOffer(offer)) {
    const exactMatches = allProjects.filter((p) => p.name === offer.project);
    if (exactMatches.length !== 1) return [];
    const project = exactMatches[0]!;
    const relPosix = offer.target.replaceAll("\\", "/");
    if (!SUPPORTED_SUPPLEMENT_FILE_RE.test(relPosix)) return [];
    try {
      const resolvedRoot = await resolveProjectPath(project.path, project.path);
      const absPath = await resolveProjectPath(project.path, relPosix);
      if (
        !isPathAllowedForSupplement({
          absPath,
          relPosix,
          projectRoot: resolvedRoot,
          access,
          dataDir,
        })
      ) {
        return [];
      }
      const stat = await lstat(absPath);
      const maxBytes = officeTypes.test(relPosix) ? maxOfficeBytes : MAX_TEXT_FILE_BYTES;
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        isExportedFile(stat, access.exportOrigins) ||
        stat.size > maxBytes
      ) {
        return [];
      }
      const fileIdentity = supplementFileFingerprint(stat);
      return [
        {
          id: key(offer.code, project.id, relPosix, fileIdentity),
          code: offer.code,
          projectId: project.id,
          projectName: project.name,
          relativePath: relPosix,
          fileIdentity,
          label: `${project.name} / ${relPosix}`,
          purpose: offer.purpose,
          until: offer.until,
        },
      ];
    } catch {
      return [];
    }
  }

  const hint = offer.projectHint ? norm(offer.projectHint) : "";
  const hintedProjects = hint
    ? allProjects.filter((p) => {
        const pName = norm(p.name);
        const folder = norm(basename(p.path));
        return pName.includes(hint) || hint.includes(pName) || folder.includes(hint);
      })
    : allProjects;
  const candidateProjects = hintedProjects.length > 0 ? hintedProjects : hint ? [] : allProjects;
  const keywords = [...new Set(offer.fileKeywords.map(norm).filter((k) => k.length >= 2))];
  if (!keywords.length || !candidateProjects.length) return [];

  const scored: Array<{
    project: { id: string; name: string; path: string };
    relPosix: string;
    fileIdentity: string;
    matchedCount: number;
    baseMatchedCount: number;
    mtimeMs: number;
  }> = [];

  for (const project of candidateProjects) {
    let resolvedRoot: string;
    try {
      resolvedRoot = await resolveProjectPath(project.path, project.path);
    } catch {
      continue;
    }
    let scanned = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_WALK_DEPTH || scanned >= MAX_WALK_ENTRIES) return;
      let entries: Dirent[];
      try {
        const resolvedDir = await resolveProjectPath(project.path, dir);
        entries = await readdir(resolvedDir, { withFileTypes: true });
      } catch {
        return;
      }
      if (isLegacyLoomFolder(entries.map((e) => e.name))) return;
      for (const entry of entries) {
        if (scanned >= MAX_WALK_ENTRIES) return;
        if (entry.isSymbolicLink() || isDisallowedSegment(entry.name)) continue;
        const fullPath = join(dir, entry.name);
        if (excludedLocation(fullPath, access.excludedRoot)) continue;
        const relPosix = relative(project.path, fullPath).replaceAll("\\", "/");
        if (!relPosix || relPosix.startsWith("..")) continue;
        scanned += 1;
        if (entry.isDirectory()) {
          if (
            isBlockedSensitiveHostPath({
              realTargetPath: fullPath,
              dataDir,
              allowedDataSubdirs: [resolvedRoot],
              protectedFilePatterns: access.protectedFilePatterns,
            }).blocked
          ) {
            continue;
          }
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile() || !SUPPORTED_SUPPLEMENT_FILE_RE.test(entry.name)) continue;
        let absPath: string;
        try {
          absPath = await resolveProjectPath(project.path, relPosix);
        } catch {
          continue;
        }
        if (
          !isPathAllowedForSupplement({
            absPath,
            relPosix,
            projectRoot: resolvedRoot,
            access,
            dataDir,
          })
        ) {
          continue;
        }
        const normRel = norm(relPosix);
        const normBase = norm(entry.name);
        const normProj = norm(project.name);
        let matchedCount = 0;
        let baseMatchedCount = 0;
        for (const kw of keywords) {
          const inBase = normBase.includes(kw);
          const inRelOrProj = inBase || normRel.includes(kw) || normProj.includes(kw);
          if (inBase) baseMatchedCount += 1;
          if (inRelOrProj) matchedCount += 1;
        }
        const minRequired = keywords.length >= 2 ? Math.min(2, keywords.length) : 1;
        if (baseMatchedCount === 0 || matchedCount < minRequired) continue;
        try {
          const stat = await lstat(absPath);
          const maxBytes = officeTypes.test(relPosix) ? maxOfficeBytes : MAX_TEXT_FILE_BYTES;
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            isExportedFile(stat, access.exportOrigins) ||
            stat.size > maxBytes
          ) {
            continue;
          }
          scored.push({
            project,
            relPosix,
            fileIdentity: supplementFileFingerprint(stat),
            matchedCount,
            baseMatchedCount,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // Skip transient stat failure
        }
      }
    };
    await walk(project.path, 0);
  }

  scored.sort(
    (a, b) =>
      b.matchedCount - a.matchedCount ||
      b.baseMatchedCount - a.baseMatchedCount ||
      b.mtimeMs - a.mtimeMs ||
      a.relPosix.localeCompare(b.relPosix)
  );

  return scored.slice(0, MAX_CANDIDATES_PER_OFFER).map((item) => ({
    id: key(offer.code, item.project.id, item.relPosix, item.fileIdentity),
    code: offer.code,
    projectId: item.project.id,
    projectName: item.project.name,
    relativePath: item.relPosix,
    fileIdentity: item.fileIdentity,
    label: `${item.project.name} / ${item.relPosix}`,
    purpose: offer.purpose,
    until: offer.until,
  }));
}

/**
 * Host-only read-only filename candidate matcher for Tier-2 local supplements.
 * Strictly filters out `isBlockedSensitiveHostPath`, `protectedFilePatterns`, and `excludedRoot`.
 * NEVER exposes directory trees or file contents to any model prior to user confirmation.
 */
export async function matchSupplementCandidates(
  store: LoomLiteDb,
  access: Access,
  domain: LiteDomain,
  options: SupplementMatchOptions = {}
): Promise<SupplementCandidate[]> {
  if (!access.enabled || !store.db.isOpen) return [];
  const now = options.now ?? Date.now();
  const offers = options.offerCode
    ? (() => {
        const one = offeredSupplementByCode(store, domain, options.offerCode, now);
        return one ? [one] : [];
      })()
    : listActiveSupplementOffers(store, domain, now);

  const results: SupplementCandidate[] = [];
  for (const offer of offers) {
    const matched = await matchSingleOffer(offer, access, domain, options.dataDir);
    results.push(...matched);
  }
  return results;
}

/**
 * 1-click native single-read authorization for a matched Tier-2 supplement candidate
 * without requiring the user to type an 8-character passphrase in chat.
 */
export async function approveSupplementCandidate(
  store: LoomLiteDb,
  access: Access,
  domain: LiteDomain,
  input: ApproveSupplementInput,
  signal?: AbortSignal,
  refresh?: () => Promise<Access>,
  options: { dataDir?: string | null } = {}
): Promise<string> {
  signal?.throwIfAborted();
  if (input.popup || !access.enabled) {
    return "请在已启用的 Loomi 主窗口中确认单次补查。";
  }
  const now = Date.now();
  const offer = offeredSupplementByCode(store, domain, input.code, now);
  if (!offer) return "申请号或原件已失效，未新增读取。";

  const end = Date.parse(offer.until);
  const relPosix = input.relativePath.replaceAll("\\", "/");
  if (end <= now || !safeTemporaryPath(relPosix)) return UNAVAILABLE_MSG;

  let effectiveAccess = access;
  const live = () => {
    signal?.throwIfAborted();
    check(effectiveAccess.enabled && Date.now() < end, UNAVAILABLE_MSG);
  };

  try {
    const verifyAgainstAccess = async (currentAccess: Access) => {
      check(currentAccess.enabled, UNAVAILABLE_MSG);
      const matched = await matchSingleOffer(offer, currentAccess, domain, options.dataDir);
      const hit = matched.find(
        (c) =>
          c.projectId === input.projectId &&
          c.relativePath === relPosix &&
          (!input.candidateId || c.id === input.candidateId) &&
          (!input.fileIdentity || c.fileIdentity === input.fileIdentity)
      );
      check(hit, UNAVAILABLE_MSG);
      const project = currentAccess.options.projects.find((p) => p.id === input.projectId);
      check(
        project && isProjectEligibleForDomain(currentAccess, project, domain, options.dataDir),
        UNAVAILABLE_MSG
      );
      const binding = await projectBinding(project, domain, currentAccess.excludedRoot);
      const file = await temporaryFile(
        project,
        relPosix,
        currentAccess.excludedRoot,
        currentAccess.exportOrigins,
        live,
        {
          protectedFilePatterns: currentAccess.protectedFilePatterns,
          dataDir: options.dataDir,
        }
      );
      check(
        file.fileIdentity === hit.fileIdentity && file.modified > lastLiteClear(store, binding),
        UNAVAILABLE_MSG
      );
      return { project, binding, file };
    };

    const initial = await verifyAgainstAccess(effectiveAccess);
    live();
    if (refresh) {
      const latest = await refresh();
      check(latest.enabled, UNAVAILABLE_MSG);
      effectiveAccess = latest;
      live();
      const rechecked = await verifyAgainstAccess(latest);
      check(
        rechecked.binding.fingerprint === initial.binding.fingerprint &&
          rechecked.file.identity === initial.file.identity &&
          rechecked.file.fileIdentity === initial.file.fileIdentity,
        UNAVAILABLE_MSG
      );
    }
    if (offeredSupplementByCode(store, domain, offer.code, Date.now())?.request !== offer.request) {
      return UNAVAILABLE_MSG;
    }

    const grantCode = randomUUID().slice(0, 8);
    const source = `temporary:${grantCode}`;
    const grantData = {
      projectId: initial.project.id,
      project: initial.project.name,
      target: relPosix,
      identity: initial.file.identity,
      fingerprint: initial.binding.fingerprint,
      processor: key(primaryEngine(effectiveAccess.auth)),
      domain,
      purpose: offer.purpose,
      instruction: `${offer.purpose}。仅补查本次申请的文件，汇报核实结果。`,
      once: true,
      retain: false,
      start: now,
      until: end,
      checks: 0,
      missing: 0,
      pending: [],
      nextCheck: now,
      wake: now,
    };

    store.tx(() => {
      check(!store.db.prepare("SELECT 1 FROM sources_cursor WHERE source_id=?").get(source), UNAVAILABLE_MSG);
      dismissSupplement(store, offer.request);
      store.source({
        source_id: source,
        category: "temporary",
        domain,
        project_scope_id: initial.project.id,
        collection_state: "active",
        access_tier: "local_only",
        cursor_token: JSON.stringify({
          physical: clearIdentity(initial.binding),
          fingerprint: key(source, initial.file.identity),
          temporaryTarget: key(relPosix),
          temporaryProject: key(initial.project.name),
          temporaryKind: "file",
        }),
        plan_cache_json: JSON.stringify(grantData),
      });
    });

    return `已确认单次只读补查「${initial.project.name}」中的文件「${relPosix}」（关注号 ${grantCode}），用于${offer.purpose}，仅读取一次，不留记忆。`;
  } catch {
    signal?.throwIfAborted();
    return UNAVAILABLE_MSG;
  }
}

export function declineSupplementByCode(
  store: LoomLiteDb,
  domain: LiteDomain,
  code: string,
  now = Date.now()
): string {
  const offer = offeredSupplementByCode(store, domain, code, now);
  if (!offer) return "申请号或原件已失效，未新增读取。";
  dismissSupplement(store, offer.request);
  return "已拒绝，不会读取该文件或重复申请。";
}

export function hasActiveSupplementOffers(db: DatabaseSync): boolean {
  if (!db.isOpen) return false;
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sources_cursor WHERE category='supplement' AND plan_cache_json IS NOT NULL LIMIT 1"
      )
      .get()
  );
}

export async function attachSupplementCandidatesToView(
  store: LoomLiteDb,
  access: Access,
  view: LiteView,
  options: { dataDir?: string | null; popup?: boolean } = {}
): Promise<LiteView> {
  if (options.popup || !access.enabled || !hasActiveSupplementOffers(store.db)) return view;
  const now = Date.now();
  const allCandidates: LiteSupplementCandidate[] = [];
  const byCard = new Map<string, LiteSupplementCandidate[]>();

  for (const domain of ["work", "personal"] as const) {
    const matched = await matchSupplementCandidates(store, access, domain, {
      dataDir: options.dataDir,
      now,
    });
    for (const item of matched) {
      const linkedCard = view.cards.find(
        (c) =>
          c.domain === domain &&
          (c.state === "open" || c.state === "prepared") &&
          (c.preparedSummary.includes(`申请号 ${item.code}`) ||
            c.preparedSummary.includes(`允许 ${item.code}`))
      );
      const viewItem: LiteSupplementCandidate = {
        id: item.id,
        code: item.code,
        projectId: item.projectId,
        projectName: item.projectName,
        relativePath: item.relativePath,
        fileIdentity: item.fileIdentity,
        label: item.label,
        purpose: item.purpose,
        until: item.until,
        domain,
        ...(linkedCard ? { cardId: linkedCard.id } : {}),
      };
      allCandidates.push(viewItem);
      if (linkedCard) {
        const list = byCard.get(linkedCard.id) ?? [];
        list.push(viewItem);
        byCard.set(linkedCard.id, list);
      }
    }
  }

  if (!allCandidates.length) return view;
  const cards = byCard.size
    ? view.cards.map((c) => {
        const items = byCard.get(c.id);
        return items
          ? {
              ...c,
              supplementCandidates: items,
              facets: { ...c.facets, supplementCandidates: items },
            }
          : c;
      })
    : view.cards;
  return { ...view, cards, supplementCandidates: allCandidates };
}

export async function handleApproveSupplementCommand(params: {
  store: LoomLiteDb;
  access: Access;
  request: LiteApproveSupplementRequest;
  popup?: boolean;
  refresh?: () => Promise<Access>;
  dataDir?: string | null;
}): Promise<string> {
  const { store, access, request, popup, refresh, dataDir } = params;
  check(access.enabled && !popup, "请在已启用的 Loomi 主窗口中确认单次补查。");
  const domains: readonly LiteDomain[] = request.domain ? [request.domain] : ["work", "personal"];
  const targetCandidateId = request.candidateId ?? request.id;

  if (request.decline) {
    for (const domain of domains) {
      const explicitCode = request.code ?? request.id;
      if (explicitCode && offeredSupplementByCode(store, domain, explicitCode, Date.now())) {
        return declineSupplementByCode(store, domain, explicitCode);
      }
      if (targetCandidateId) {
        const matched = await matchSupplementCandidates(store, access, domain, { dataDir });
        const hit = matched.find((c) => c.id === targetCandidateId || c.code === targetCandidateId);
        if (hit) return declineSupplementByCode(store, domain, hit.code);
      }
    }
    throw new Error("申请号或原件已失效，未新增读取。");
  }

  const explicitCandidateId =
    request.candidateId ?? (request.id && request.id !== request.code ? request.id : undefined);
  check(Boolean(explicitCandidateId && request.projectId && request.relativePath), UNAVAILABLE_MSG);
  const normRel = request.relativePath!.replaceAll("\\", "/");

  for (const domain of domains) {
    const matched = await matchSupplementCandidates(store, access, domain, {
      dataDir,
      ...(request.code ? { offerCode: request.code } : {}),
    });
    const hit = matched.find(
      (c) =>
        c.id === explicitCandidateId &&
        c.projectId === request.projectId &&
        c.relativePath === normRel &&
        (!request.code || c.code === request.code) &&
        (!request.fileIdentity || c.fileIdentity === request.fileIdentity)
    );
    if (!hit) continue;
    if (!offeredSupplementByCode(store, domain, hit.code, Date.now())) continue;

    const msg = await approveSupplementCandidate(
      store,
      access,
      domain,
      {
        code: hit.code,
        candidateId: hit.id,
        fileIdentity: request.fileIdentity ?? hit.fileIdentity,
        projectId: hit.projectId,
        relativePath: hit.relativePath,
        popup,
      },
      undefined,
      refresh,
      { dataDir }
    );
    check(msg.startsWith("已确认单次只读补查"), msg);
    return msg;
  }

  throw new Error(UNAVAILABLE_MSG);
}
