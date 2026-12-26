import { probeOfficialCliUsage } from "../../../packages/acp-gateway/src/Index.js";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import type { GlobalSearchItem, SearchLocation, UsageRange } from "@veloom/shared/Types.js";
import { ownsLoomFrame } from "./CoreLoomIpc.js";
import { searchCore } from "./CoreSearch.js";
import { listSearchFiles } from "./DocumentSearch.js";
import { searchWorkspaceRichDocs } from "./FullTextIndexer.js";
import { buildCliSpawnEnv, type MainRuntime } from "./MainRuntime.js";
import { searchProjectContent } from "./ProjectDevtools.js";
import { searchInboxDays } from "./QuickInbox.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import { isProtectedSensitiveFile } from "./SecurityRules.js";

/** Registers usage statistics, official CLI quota probing, and global workspace/Loom search IPC handlers. */
export function registerSearchAndUsageIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");

  handle("veloom:usage:getStats", (_e, range: UsageRange, projectId?: string | null) =>
    rt.db.getUsageStats(range, projectId ?? null)
  );

  handle("veloom:usage:probeOfficialClis", async () => {
    const dynamicRecipes = await rt.cliAgentInstaller.loadCachedDynamicRecipes();
    return probeOfficialCliUsage(
      rt.appRoot,
      rt.cachedPreferences.cliOverrides,
      buildCliSpawnEnv(null, rt.cliAgentInstaller.getSearchDirs()),
      {
        extraSearchDirs: rt.cliAgentInstaller.getSearchDirs(),
        hiddenProviderIds: rt.cachedPreferences.hiddenCliProviders,
        dynamicRecipes,
      }
    );
  });

  const searches = new WeakMap<object, AbortController>();
  handle("veloom:search:cancelGlobal", (event) => {
    searches.get(event.sender)?.abort();
  });
  handle(
    "veloom:search:global",
    async (_e, projectId: string | null, query: string): Promise<GlobalSearchItem[]> => {
      searches.get(_e.sender)?.abort();
      const controller = new AbortController();
      searches.set(_e.sender, controller);
      const { signal } = controller;
      const q = query.trim().toLowerCase();
      const results: GlobalSearchItem[] = [];
      const seenSessionIds = new Set<string>();

      if (q) {
        const msgHits = rt.db.searchMessages(query.trim(), projectId, 10);
        for (const hit of msgHits) {
          seenSessionIds.add(hit.sessionId);
          results.push({
            id: `message:${hit.messageId}`,
            kind: "message",
            title: hit.sessionTitle,
            subtitle: `对话内容 · ${hit.projectName}`,
            targetId: hit.sessionId,
            projectId: hit.projectId,
            sessionId: hit.sessionId,
            snippet: hit.snippet,
          });
        }
      }

      if (projectId) {
        const project = rt.db.listProjects().find((p) => p.id === projectId);
        const sessions = project ? rt.db.listSessions(projectId, query.trim() || undefined).slice(0, 8) : [];
        for (const s of sessions) {
          if (seenSessionIds.has(s.id)) continue;
          results.push({
            id: `session:${s.id}`,
            kind: "session",
            title: s.title,
            subtitle: `对话 · ${project!.name}${s.pinned ? " · 已置顶" : ""}`,
            targetId: s.id,
            projectId: s.projectId,
            sessionId: s.id,
          });
        }

        if (project) {
          const policy = await rt.configStore.getPermissionPolicy().catch(() => undefined);
          const protectedPatterns = policy?.protectedFilePatterns;
          const allFiles = await listSearchFiles(project.path, { signal });
          if (signal.aborted) return [];
          const files = allFiles.filter(
            (f) => !isProtectedSensitiveFile(f.relativePath, protectedPatterns).protected
          );
          const matchedFiles = q
            ? files.filter(
                (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
              )
            : files;
          const seenFilePaths = new Set<string>();
          for (const f of matchedFiles.slice(0, 10)) {
            seenFilePaths.add(f.path);
            results.push({
              id: `file:${f.path}`,
              kind: "file",
              title: f.name,
              subtitle: `空间 · ${f.relativePath}`,
              targetId: f.path,
              path: f.path,
            });
          }
          if (q) {
            const [richHits, contentRes] = await Promise.all([
              searchWorkspaceRichDocs(project.path, query.trim(), {
                files,
                signal,
                maxHits: 12,
                maxHitsPerFile: 1,
              }).catch(() => []),
              searchProjectContent(
                project.path,
                query.trim(),
                {
                  maxMatches: 24,
                },
                { files, signal }
              ).catch(() => null),
            ]);
            for (const hit of richHits) {
              if (isProtectedSensitiveFile(hit.relativePath, protectedPatterns).protected) continue;
              if (seenFilePaths.has(hit.filePath)) {
                const item = results.find((result) => result.kind === "file" && result.path === hit.filePath);
                if (item) {
                  item.location = hit.location;
                  item.snippet = hit.snippet;
                  item.subtitle = `${hit.kindLabel}正文 · ${hit.locator} · ${hit.relativePath}`;
                }
                continue;
              }
              seenFilePaths.add(hit.filePath);
              results.push({
                id: `file-content:${hit.filePath}:${hit.line}`,
                kind: "file",
                title: hit.name,
                subtitle: `${hit.kindLabel}正文 · ${hit.locator} · ${hit.relativePath}`,
                targetId: hit.filePath,
                path: hit.filePath,
                snippet: hit.snippet,
                location: hit.location,
              });
            }
            if (contentRes) {
              let addedTextFiles = 0;
              for (const group of contentRes.files) {
                if (isProtectedSensitiveFile(group.relativePath, protectedPatterns).protected) continue;
                if (addedTextFiles >= 12) break;
                const first = group.matches[0];
                if (!first) continue;
                const loc: SearchLocation = first.location ?? {
                  kind: "line",
                  line: first.line,
                  column: Math.max(1, first.column || 1),
                  length: Math.max(0, first.matchEnd - first.matchStart) || undefined,
                };
                const locator =
                  loc.kind === "pdf"
                    ? `第 ${loc.page} 页`
                    : loc.kind === "ppt"
                      ? `第 ${loc.slide} 页`
                      : loc.kind === "word"
                        ? `第 ${loc.block} 段`
                        : loc.kind === "mindmap"
                          ? "导图节点"
                          : loc.kind === "spreadsheet"
                            ? `${loc.sheet}`
                            : `L${first.line}`;
                const snippet = first.text.trim().slice(0, 140);
                if (seenFilePaths.has(group.filePath)) {
                  const existing = results.find((r) => r.kind === "file" && r.path === group.filePath);
                  if (existing && !existing.snippet) {
                    existing.location = loc;
                    existing.snippet = snippet;
                    existing.subtitle = `文件正文 · ${locator} · ${group.relativePath}`;
                  }
                  continue;
                }
                seenFilePaths.add(group.filePath);
                addedTextFiles += 1;
                const fileName = group.relativePath.split("/").pop() || group.relativePath;
                results.push({
                  id: `file-text:${group.filePath}:${first.line}`,
                  kind: "file",
                  title: fileName,
                  subtitle: `文件正文 · ${locator} · ${group.relativePath}`,
                  targetId: group.filePath,
                  path: group.filePath,
                  snippet,
                  location: loc,
                });
              }
            }
          }
        }
      }

      if (q) {
        try {
          if (signal.aborted) return [];
          const days = searchInboxDays(rt.dataDir, GLOBAL_LOOM_ID, signal);
          let addedInbox = 0;
          for await (const day of days) {
            if (addedInbox >= 5) break;
            let snippet = "";
            const body = day.markdown;
            const idx = body.toLowerCase().indexOf(q);
            if (!day.date.toLowerCase().includes(q) && idx < 0) continue;
            if (idx >= 0) {
              const start = Math.max(0, idx - 24);
              snippet = body
                .slice(start, start + 110)
                .replace(/\s+/g, " ")
                .trim();
            }
            results.push({
              id: `inbox:${day.date}`,
              kind: "quick_inbox",
              title: `本机记录 · ${day.date}`,
              subtitle: `${day.entryCount} 条记录 · 按天留存本机`,
              targetId: day.date,
              snippet: snippet || undefined,
            });
            addedInbox += 1;
          }
        } catch {
          // ignore missing quick inbox
        }
      }

      if (signal.aborted) return [];
      if (ownsLoomFrame(rt, _e)) {
        try {
          const [state, liteHits] = await Promise.all([
            rt.loomCore.overview(),
            typeof rt.loomCore.searchLite === "function"
              ? rt.loomCore.searchLite(q).catch(() => [])
              : Promise.resolve([]),
          ]);
          if (signal.aborted) return [];
          if (ownsLoomFrame(rt, _e)) {
            const coreHits = searchCore(state, q);
            const seenLoomTargets = new Set(coreHits.map((item) => item.targetId));
            results.push(...coreHits);
            for (const hit of liteHits) {
              if (seenLoomTargets.has(hit.targetId)) continue;
              seenLoomTargets.add(hit.targetId);
              results.push(hit);
            }
          }
        } catch {
          // Keep unrelated results available when Loom is offline.
        }
      }
      return results;
    }
  );
}
