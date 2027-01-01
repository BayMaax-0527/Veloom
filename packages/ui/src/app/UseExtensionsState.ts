import type { McpServerConfig, PluginAuthProbeResult, PluginManifest, SkillInfo } from "@veloom/shared";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildInstalledPluginEntries } from "../components/PluginPresentation.js";
import { MarketplaceCatalog } from "../MarketplaceCatalog.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import type { AppNavTab } from "./AppTypes.js";
import { useT } from "./UseLocale.js";

export function useExtensionsState(params: {
  activeProjectPath: string | undefined;
  activeProjectPathRef: React.MutableRefObject<string | undefined>;
  navTab: AppNavTab;
}) {
  const { activeProjectPath, activeProjectPathRef, navTab } = params;
  const { locale } = useT();

  const [catalog] = useState(() => new MarketplaceCatalog(getVeloomClient().extensions));
  const marketplace = React.useSyncExternalStore(catalog.subscribe, catalog.getSnapshot);
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [pluginAuthProbes, setPluginAuthProbes] = useState<Record<string, PluginAuthProbeResult>>({});
  const [engineFilterOnlyCurrent, setEngineFilterOnlyCurrent] = useState(true);
  const [skillList, setSkillList] = useState<{ root?: string; entries: SkillInfo[] }>({ entries: [] });
  const [extensionError, setExtensionError] = useState<string | null>(null);
  const extensionRequest = useRef(0);
  const probeTargets = useRef(new Map<string, string>());

  const skills = skillList.root === activeProjectPath ? skillList.entries : [];

  const loadExtensions = useCallback(
    async (root: string | undefined) => {
      const request = ++extensionRequest.current;
      try {
        const extensions = getVeloomClient().extensions;
        const [nextPlugins, servers, entries] = await Promise.all([
          extensions.listPlugins(),
          extensions.listMcpServers(),
          extensions.listSkills(root),
        ]);
        if (request !== extensionRequest.current || root !== activeProjectPathRef.current) return;
        const previous = probeTargets.current;
        const targets = new Map<string, string>();
        for (const server of servers) {
          targets.set(
            `mcp:${server.id}`,
            JSON.stringify([
              server.enabled,
              server.url,
              server.command,
              server.args,
              server.env,
              server.headers,
            ])
          );
        }
        for (const plugin of nextPlugins) {
          targets.set(
            `veloom:${plugin.id}`,
            JSON.stringify([plugin.enabled, plugin.path, plugin.cli, plugin.settings?.cliCommand])
          );
        }
        probeTargets.current = targets;
        setPluginAuthProbes((probes) => {
          const obsolete = Object.keys(probes).filter(
            (key) => previous.has(key) && previous.get(key) !== targets.get(key)
          );
          if (!obsolete.length) return probes;
          const next = { ...probes };
          for (const key of obsolete) delete next[key];
          return next;
        });
        setPlugins(nextPlugins);
        setMcpServers(servers);
        setSkillList({ root, entries });
        setExtensionError(null);
      } catch (error) {
        if (request === extensionRequest.current && root === activeProjectPathRef.current) {
          setExtensionError(error instanceof Error ? error.message : String(error));
        }
        throw error;
      }
    },
    [activeProjectPathRef]
  );

  const reloadExtensions = useCallback(
    () => loadExtensions(activeProjectPathRef.current),
    [activeProjectPathRef, loadExtensions]
  );

  useEffect(() => {
    void loadExtensions(activeProjectPath).catch(() => {});
    return () => {
      extensionRequest.current += 1;
    };
  }, [activeProjectPath, loadExtensions]);

  useEffect(() => {
    if (navTab === "plugins") {
      void catalog.ensureLoaded();
      void reloadExtensions().catch(() => {});
    }
  }, [navTab, catalog, reloadExtensions]);

  const installedPluginEntries = useMemo(() => {
    void locale;
    return buildInstalledPluginEntries({
      plugins,
      mcpServers,
      catalog: marketplace.installedCatalog,
      authProbes: pluginAuthProbes,
    });
  }, [plugins, mcpServers, marketplace.installedCatalog, pluginAuthProbes, locale]);

  return {
    catalog,
    marketplace,
    plugins,
    setPlugins,
    mcpServers,
    pluginAuthProbes,
    setPluginAuthProbes,
    engineFilterOnlyCurrent,
    setEngineFilterOnlyCurrent,
    skills,
    extensionError,
    probeTargets,
    reloadExtensions,
    installedPluginEntries,
  };
}
