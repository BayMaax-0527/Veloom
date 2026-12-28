import { saveBeforeLoomScopeChange } from "../components/LoomEditorSaves.js";
import { PluginsWorkbenchView } from "../components/PluginsWorkbenchView.js";
import type { AppState } from "./UseAppState.js";
import { useT } from "./UseLocale.js";

export function AppPluginsPage({ app }: { app: AppState }) {
  const { t } = useT();
  const { ext, nav, activeProject, providers, currentProviderId, activeEngineLabel } = app;
  return (
    <>
      {ext.extensionError && (
        <div role="alert" className="error-banner">
          {t("ah.plugins.loadFailed", { error: ext.extensionError })}{" "}
          <button type="button" onClick={() => void ext.reloadExtensions().catch(() => {})}>
            {t("ah.retry")}
          </button>
        </div>
      )}
      <PluginsWorkbenchView
        key={nav.pluginNavigation}
        confirmDisableLoom={saveBeforeLoomScopeChange}
        activeView={nav.pluginsNavView}
        onSelectView={(view) =>
          view.kind === "marketplace" && !view.category ? nav.openPluginHome() : nav.openPluginView(view)
        }
        catalog={ext.marketplace.catalog}
        fallbackCatalog={ext.marketplace.installedCatalog}
        resolvedCatalogQuery={ext.marketplace.query}
        loadingCatalog={ext.marketplace.loading}
        catalogError={ext.marketplace.error}
        onRefreshCatalog={ext.catalog.refresh}
        onLoadMoreCatalog={ext.catalog.loadMore}
        plugins={ext.plugins}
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
        onRunPromptInChat={(prompt) => nav.moveToChat(prompt)}
      />
    </>
  );
}
