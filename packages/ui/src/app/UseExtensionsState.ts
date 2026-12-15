import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  McpServerConfig,
  PluginAuthProbeResult,
  PluginManifest,
  SkillInfo,
} from "../../../shared/src/Types.js";
import { buildInstalledPluginEntries } from "../components/PluginPresentation.js";
import { MarketplaceCatalog } from "../MarketplaceCatalog.js";
import type { AppNavTab } from "./AppTypes.js";

export function useExtensionsState(params: {
  activeProjectPath: string | undefined;
  activeProjectPathRef: React.MutableRefObject<string | undefined>;
  navTab: AppNavTab;
}) {
  const { activeProjectPath, activeProjectPathRef, navTab } = params;

  const [catalog] = useState(() => new MarketplaceCatalog(window.veloom.extensions));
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

  const reloadExtensions = useCallback(async () => {
    const root = activeProjectPathRef.current;
    const request = ++extensionRequest.current;
    try {
      const [nextPlugins, servers, entries] = await Promise.all([
        window.veloom.extensions.listPlugins(),
        window.veloom.extensions.listMcpServers(),
        window.veloom.extensions.listSkills(root),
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
  }, [activeProjectPathRef]);

  useEffect(() => {
    void reloadExtensions().catch(() => {});
    return () => {
      extensionRequest.current += 1;
    };
  }, [activeProjectPath, reloadExtensions]);

  useEffect(() => {
    if (navTab === "plugins") {
      void catalog.ensureLoaded();
      void reloadExtensions().catch(() => {});
    }
  }, [navTab, catalog, reloadExtensions]);

  const installedPluginEntries = useMemo(
    () =>
      buildInstalledPluginEntries({
        plugins,
        mcpServers,
        catalog: marketplace.installedCatalog,
        authProbes: pluginAuthProbes,
      }),
    [plugins, mcpServers, marketplace.installedCatalog, pluginAuthProbes]
  );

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
