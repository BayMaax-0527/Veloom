import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { LOOM_MAX_DOC_CHARS, LOOM_MAX_DOCS, type LoomDocRole } from "../../shared/src/LoomTypes.js";
import type { LoomKernel } from "./Kernel.js";
import { stripFrontmatter } from "./MarkdownSections.js";
import { migrateProjectLoom } from "./MigrateProjectLoom.js";

export interface LegacyMigrationReport {
  migratedCount: number;
  skippedCount: number;
  migratedSelfAnchor: boolean;
  warnings: string[];
}

function inferRoleFromLegacyNote(title: string, tags: string[], body: string): LoomDocRole {
  const haystack = `${title} ${tags.join(" ")} ${body.slice(0, 300)}`.toLowerCase();
  if (/(套路|模板|方法|指南|清单|偏好|习惯|playbook|skill|checklist|workflow)/.test(haystack)) return "playbook";
  if (/(复盘|踩坑|教训|postmortem|retrospective)/.test(haystack)) return "case";
  if (/(架构|规格|协议|术语|产品|领域|spec|architecture|domain)/.test(haystack)) return "domain";
  if (/(人物|客户|团队|联系人|组织|stakeholder|person|org)/.test(haystack)) return "entity";
  return "matter";
}

function extractLegacyTitleAndTags(raw: string, fallbackSlug: string): { title: string; tags: string[]; summary: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  const cleanBody = stripFrontmatter(raw).trim();
  const h1 = /^#\s+(.+)$/m.exec(cleanBody)?.[1]?.trim();

  if (!fm) {
    return {
      title: h1 || fallbackSlug,
      tags: [],
      summary: cleanBody.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 180),
    };
  }

  const header = fm[1];
  const titleMatch = /^title:[ \t]*(.*)$/m.exec(header);
  const summaryMatch = /^summary:[ \t]*(.*)$/m.exec(header);
  const tagsMatch = /^tags:[ \t]*\[([^\r\n]*)\]/m.exec(header);
  const unquote = (s?: string) => (s ?? "").trim().replace(/^["']|["']$/g, "");
  const tags = tagsMatch
    ? tagsMatch[1]
        .split(",")
        .map((t) => unquote(t))
        .filter(Boolean)
    : [];

  return {
    title: unquote(titleMatch?.[1]) || h1 || fallbackSlug,
    tags,
    summary:
      unquote(summaryMatch?.[1]) ||
      cleanBody.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 180),
  };
}

/**
 * Losslessly migrate legacy L3/L2/L1 Loom directory (SUMMARY.md + notes/*.md) into
 * the new single-space M7 LoomKernel:
 * - SUMMARY.md -> seeds singleton `self` anchor (if not already configured)
 * - notes/*.md -> strips YAML frontmatter into Pure Markdown docs under the 100-doc / 20k-char caps
 */
export function migrateLegacyLoomDir(legacyDir: string, kernel: LoomKernel): LegacyMigrationReport {
  if (existsSync(join(legacyDir, "loom.sqlite"))) return migrateProjectLoom(legacyDir, kernel);
  const report: LegacyMigrationReport = {
    migratedCount: 0,
    skippedCount: 0,
    migratedSelfAnchor: false,
    warnings: [],
  };

  if (!existsSync(legacyDir)) {
    report.warnings.push(`旧脉络目录不存在：${legacyDir}`);
    return report;
  }

  // 1. Migrate SUMMARY.md into singleton self anchor (if not yet set)
  const summaryPath = join(legacyDir, "SUMMARY.md");
  if (existsSync(summaryPath) && !kernel.getSelfAnchor()) {
    try {
      const rawSummary = stripFrontmatter(readFileSync(summaryPath, "utf8")).trim();
      if (rawSummary) {
        const cleanGoal = rawSummary.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim().slice(0, 320);
        kernel.setSelfAnchor({
          ownerPrincipal: "owner",
          ownerName: "我",
          role: "项目空间负责人（从旧 SUMMARY.md 迁移）",
          goal: cleanGoal,
          bias: "以事实与可验证结论为先",
        });
        report.migratedSelfAnchor = true;
      }
    } catch (error) {
      report.warnings.push(`迁移 SUMMARY.md 失败：${String(error)}`);
    }
  }

  // 2. Migrate notes/*.md into pure Markdown docs
  const notesDir = join(legacyDir, "notes");
  if (!existsSync(notesDir)) return report;

  const entries = readdirSync(notesDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (kernel.countDocs() >= LOOM_MAX_DOCS) {
      report.skippedCount++;
      report.warnings.push(`已达 ${LOOM_MAX_DOCS} 篇上限，跳过旧笔记：${entry.name}`);
      continue;
    }
    const fullPath = join(notesDir, entry.name);
    try {
      const raw = readFileSync(fullPath, "utf8");
      const stat = statSync(fullPath);
      const slug = entry.name.replace(/\.md$/i, "");
      const meta = extractLegacyTitleAndTags(raw, slug);
      let pureBody = stripFrontmatter(raw).trim();
      if (!pureBody) {
        report.skippedCount++;
        continue;
      }
      if (pureBody.length > LOOM_MAX_DOC_CHARS) {
        pureBody = pureBody.slice(0, LOOM_MAX_DOC_CHARS - 60) + "\n\n（旧笔记超 20,000 字上限已截断，完整原文保留在旧目录）";
        report.warnings.push(`旧笔记 ${entry.name} 超过 20,000 字上限已截断迁移`);
      }

      const eventAt = stat.mtime.toISOString();
      const { record: ev } = kernel.recordEvidence({
        sourceKind: "legacy_migration",
        sourceLocator: `legacy:${entry.name}`,
        channelId: "legacy_loom",
        isolationKey: `legacy:${slug}`,
        eventAt,
        actorPrincipal: "owner",
        isOwnerAction: true,
        excerpt: meta.summary || pureBody.slice(0, 180),
      });

      let role = inferRoleFromLegacyNote(meta.title, meta.tags, pureBody);
      // Avoid rejecting legacy notes under strict case structure check if they lack post-mortem keywords
      if (role === "case" && !/(复盘|教训|踩坑|权衡|取舍|后果|启示|lesson|post-?mortem)/i.test(pureBody)) {
        role = "matter";
      }

      kernel.upsertDoc({
        slug,
        title: meta.title,
        role,
        temperature: "warm",
        body: pureBody,
        semanticSummary: meta.summary || meta.title,
        tags: meta.tags,
        eventAt,
        evidenceVersionIds: [ev.versionId],
        isolationKey: `legacy:${slug}`,
      });
      report.migratedCount++;
    } catch (error) {
      report.skippedCount++;
      report.warnings.push(`迁移旧笔记 ${entry.name} 失败：${String(error)}`);
    }
  }

  return report;
}
