import React from "react";
import { flushAllAutoSaves } from "../components/AutoSaveRegistry.js";
import { PluginsWorkbenchView } from "../components/PluginsWorkbenchView.js";
import type { AppState } from "./UseAppState.js";

export function AppPluginsPage({ app }: { app: AppState }) {
  const { ext, loom, nav, activeProject, providers, currentProviderId, activeEngineLabel } = app;
  return (
    <>
      {ext.extensionError && (
        <div role="alert" className="error-banner">
          本地扩展读取失败：{ext.extensionError}{" "}
          <button onClick={() => void ext.reloadExtensions().catch(() => {})}>重试</button>
        </div>
      )}
      <PluginsWorkbenchView
        key={nav.pluginNavigation}
        activeLoom={loom.activeLoomProfile}
        onPickLoomDir={loom.handlePickLoomDir}
        onRebuildLoomIndex={loom.handleRebuildLoomIndex}
        confirmDisableLoom={async () => {
          if (loom.loomDirtyRef.current) {
            if (!(await flushAllAutoSaves("loom"))) return false;
            loom.loomDirtyRef.current = false;
          }
          return true;
        }}
        activeView={nav.pluginsNavView}
        onSelectView={(view) =>
          view.kind === "marketplace" && !view.category ? nav.openPluginHome() : nav.openPluginView(view)
        }
        catalog={ext.marketplace.catalog}
        resolvedCatalogQuery={ext.marketplace.query}
        loadingCatalog={ext.marketplace.loading}
        catalogError={ext.marketplace.error}
        onRefreshCatalog={ext.catalog.refresh}
        onLoadMoreCatalog={ext.catalog.loadMore}
        plugins={ext.plugins}
        mcpServers={ext.mcpServers}
        skills={ext.skills}
        installedEntries={ext.installedPluginEntries}
        authProbes={ext.pluginAuthProbes}
        getAuthProbeTarget={(key) => ext.probeTargets.current.get(key)}
        onUpdateAuthProbe={(probe, expected) =>
          ext.setPluginAuthProbes((previous) => {
            if (expected !== undefined && (previous[probe.pluginKey] ?? null) !== expected) return previous;
            return { ...previous, [probe.pluginKey]: probe };
          })
        }
        onReloadExtensions={ext.reloadExtensions}
        project={activeProject}
        providers={providers}
        activeProviderId={currentProviderId}
        activeEngineLabel={activeEngineLabel}
        engineFilterOnlyCurrent={ext.engineFilterOnlyCurrent}
        onToggleEngineFilter={ext.setEngineFilterOnlyCurrent}
        onOpenLoom={() => nav.setNavTab("loom")}
        onJumpToSchedules={() => nav.setNavTab("schedules")}
        onRunPromptInChat={(prompt) => nav.moveToChat(prompt)}
      />
    </>
  );
}
