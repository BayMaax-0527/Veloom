import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import type { CliProbeResult, MarketplaceCatalogResponse, MarketplaceSourceConfig } from "@veloom/shared";
import { Loader2, Plus, Trash2, X } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { readArgs } from "./PluginPresentation.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import { parseKeyValueLines } from "./PluginsWorkbenchHelpers.js";

export interface PluginsWorkbenchDialogsProps {
  catalog: MarketplaceCatalogResponse | null;
  notice: { kind: "info" | "error"; text: string } | null;
  busyKeys: ReadonlySet<string>;
  uninstallTarget: InstalledPluginEntry | null;
  onCloseUninstall: () => void;
  onConfirmUninstall: (entry: InstalledPluginEntry) => Promise<void>;
  sourceManagerOpen: boolean;
  onSourceManagerOpenChange: (open: boolean) => void;
  mcpModalOpen: boolean;
  onMcpModalOpenChange: (open: boolean) => void;
  mcpPrefill: { name: string; nonce: number } | null;
  cliModalOpen: boolean;
  onCliModalOpenChange: (open: boolean) => void;
  restoreDialogFocus: (event: Event) => void;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
  onReloadExtensions: () => Promise<void>;
  onRefreshCatalog: (forceRefresh?: boolean, query?: string) => Promise<void>;
}

export function PluginsWorkbenchDialogs({
  catalog,
  notice,
  busyKeys,
  uninstallTarget,
  onCloseUninstall,
  onConfirmUninstall,
  sourceManagerOpen,
  onSourceManagerOpenChange,
  mcpModalOpen,
  onMcpModalOpenChange,
  mcpPrefill,
  cliModalOpen,
  onCliModalOpenChange,
  restoreDialogFocus,
  runAction,
  showNotice,
  onReloadExtensions,
  onRefreshCatalog,
}: PluginsWorkbenchDialogsProps) {
  const { t } = useT();
  const [sourcesList, setSourcesList] = useState<MarketplaceSourceConfig[]>([]);
  const [newSourceName, setNewSourceName] = useState("");
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [addingSource, setAddingSource] = useState(false);

  const [newMcpName, setNewMcpName] = useState("");
  const [newMcpTransport, setNewMcpTransport] = useState<"http" | "stdio">("http");
  const [newMcpUrl, setNewMcpUrl] = useState("");
  const [newMcpHeaders, setNewMcpHeaders] = useState("");
  const [newMcpCommand, setNewMcpCommand] = useState("");
  const [newMcpArgs, setNewMcpArgs] = useState("");
  const [newMcpEnv, setNewMcpEnv] = useState("");

  const [newCliName, setNewCliName] = useState("");
  const [newCliCommand, setNewCliCommand] = useState("");
  const [newCliVersionArgs, setNewCliVersionArgs] = useState('["--version"]');
  const [newCliDesc, setNewCliDesc] = useState("");
  const [newCliInstructions, setNewCliInstructions] = useState("");
  const newCliGeneration = useRef(0);
  const [newCliProbe, setNewCliProbe] = useState<CliProbeResult | null>(null);

  const resetSourceForm = useCallback(() => {
    setNewSourceName("");
    setNewSourceUrl("");
  }, []);

  const resetMcpForm = useCallback(() => {
    setNewMcpName("");
    setNewMcpTransport("http");
    setNewMcpUrl("");
    setNewMcpHeaders("");
    setNewMcpCommand("");
    setNewMcpArgs("");
    setNewMcpEnv("");
  }, []);

  const resetCliForm = useCallback(() => {
    newCliGeneration.current++;
    setNewCliName("");
    setNewCliCommand("");
    setNewCliVersionArgs('["--version"]');
    setNewCliDesc("");
    setNewCliInstructions("");
    setNewCliProbe(null);
  }, []);

  const runActionRef = useRef(runAction);
  runActionRef.current = runAction;

  useEffect(() => {
    if (!sourceManagerOpen) {
      resetSourceForm();
      return;
    }
    void runActionRef.current("sources", async () => {
      setSourcesList(await getVeloomClient().extensions.listMarketplaceSources());
    });
  }, [sourceManagerOpen, resetSourceForm]);

  useEffect(() => {
    if (!mcpModalOpen) resetMcpForm();
  }, [mcpModalOpen, resetMcpForm]);

  useEffect(() => {
    if (!cliModalOpen) resetCliForm();
  }, [cliModalOpen, resetCliForm]);

  useEffect(() => {
    if (mcpPrefill) {
      setNewMcpName(mcpPrefill.name);
    }
  }, [mcpPrefill]);

  async function handleAddCustomSource(e: React.FormEvent) {
    e.preventDefault();
    if (!newSourceUrl.trim()) return;
    setAddingSource(true);
    try {
      const res = await getVeloomClient().extensions.addMarketplaceSource({
        name: newSourceName.trim() || undefined,
        url: newSourceUrl.trim(),
      });
      if (!res.ok) {
        showNotice(res.error || t("pc.dialogs.addSourceFailed"), "error");
        return;
      }
      setSourcesList(res.sources ?? []);
      setNewSourceName("");
      setNewSourceUrl("");
      showNotice(t("pc.dialogs.addSourceSuccess"));
      await onRefreshCatalog(true);
    } finally {
      setAddingSource(false);
    }
  }

  async function handleCreateMcpModal(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = newMcpName.trim();
    if (!cleanName) return;
    try {
      const id = crypto.randomUUID();
      await getVeloomClient().extensions.upsertMcpServer({
        id,
        name: cleanName,
        transport: newMcpTransport,
        url: newMcpTransport === "http" ? newMcpUrl.trim() : undefined,
        headers: newMcpTransport === "http" ? parseKeyValueLines(newMcpHeaders, ":") : undefined,
        command: newMcpTransport === "stdio" ? newMcpCommand.trim() : undefined,
        args: newMcpTransport === "stdio" ? readArgs(newMcpArgs) : undefined,
        env: newMcpTransport === "stdio" ? parseKeyValueLines(newMcpEnv, "=") : undefined,
        enabled: true,
      });
      onMcpModalOpenChange(false);
      setNewMcpName("");
      setNewMcpUrl("");
      setNewMcpHeaders("");
      setNewMcpCommand("");
      setNewMcpArgs("");
      setNewMcpEnv("");
      await onReloadExtensions();
      showNotice(t("pc.dialogs.addMcpSuccess", { name: cleanName }));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : t("pc.dialogs.addMcpFailed"), "error");
    }
  }

  async function handleCreateCliModal(e: React.FormEvent) {
    e.preventDefault();
    if (!newCliName.trim() || !newCliCommand.trim()) return;
    try {
      const res = await getVeloomClient().extensions.createCliPlugin({
        name: newCliName.trim(),
        command: newCliCommand.trim(),
        versionArgs: readArgs(newCliVersionArgs),
        description: newCliDesc.trim() || t("pc.dialogs.cliDefaultDesc", { command: newCliCommand.trim() }),
        instructions: newCliInstructions.trim() || undefined,
      });
      if (!res.ok) {
        showNotice(res.error || t("pc.dialogs.addCliFailed"), "error");
        return;
      }
      const createdName = newCliName.trim();
      onCliModalOpenChange(false);
      setNewCliName("");
      setNewCliCommand("");
      setNewCliVersionArgs('["--version"]');
      setNewCliDesc("");
      setNewCliInstructions("");
      setNewCliProbe(null);
      await onReloadExtensions();
      showNotice(t("pc.dialogs.addCliSuccess", { name: createdName }));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : t("pc.dialogs.addCliFailed"), "error");
    }
  }

  return (
    <>
      {/* =========================================================
          DIALOG 1: MARKETPLACE SOURCE MANAGER (⚙) & UNINSTALL CONFIRM
          ========================================================= */}
      <Dialog.Root
        open={!!uninstallTarget}
        onOpenChange={(open) => {
          if (!open) onCloseUninstall();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            onCloseAutoFocus={restoreDialogFocus}
            className="vl-dialog-content vl-mp-dialog vl-plugin-confirm"
          >
            <Dialog.Title>
              {t("pc.dialogs.uninstallTitle", { name: uninstallTarget?.displayName ?? "" })}
            </Dialog.Title>
            <Dialog.Description>{t("pc.dialogs.uninstallDesc")}</Dialog.Description>
            <div className="vl-dialog-footer">
              <Dialog.Close asChild>
                <button className="vl-mp-secondary-btn" type="button" autoFocus>
                  {t("common.cancel")}
                </button>
              </Dialog.Close>
              <button
                type="button"
                className="vl-mp-primary-btn"
                onClick={() => {
                  if (!uninstallTarget) return;
                  const entry = uninstallTarget;
                  onCloseUninstall();
                  void runAction(entry.key, () => onConfirmUninstall(entry));
                }}
              >
                {t("pc.dialogs.uninstallConfirm")}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={sourceManagerOpen}
        onOpenChange={(open) => {
          if (!open) resetSourceForm();
          onSourceManagerOpenChange(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            onCloseAutoFocus={restoreDialogFocus}
            onEscapeKeyDown={(e) => {
              if (isImeComposing(e)) e.preventDefault();
            }}
            className="vl-dialog-content vl-mp-dialog"
          >
            <div className="vl-mp-dialog-head">
              <Dialog.Title>{t("pc.dialogs.sourcesTitle")}</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  data-tooltip={t("pc.common.closeEsc")}
                  aria-label={t("common.close")}
                >
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">
              {t("pc.dialogs.sourcesDesc")}
            </Dialog.Description>

            {notice?.kind === "error" && (
              <p role="alert" className="vl-detail-test-out err">
                {notice.text}
              </p>
            )}
            <div className="vl-mp-source-list">
              {sourcesList.map((src) => {
                const st = catalog?.sources.find((s) => s.id === src.id);
                return (
                  <div className="vl-mp-source-row" key={src.id}>
                    <div className="vl-mp-source-meta">
                      <div className="vl-mp-source-name">
                        <span>{src.name}</span>
                        {src.builtin && (
                          <span className="vl-mp-scope-tag">{t("pc.dialogs.sourceBuiltin")}</span>
                        )}
                        {st && !st.available && (
                          <span className="vl-mp-scope-tag">{t("pc.dialogs.sourceNotInstalled")}</span>
                        )}
                      </div>
                      <div className="vl-mp-source-sub">
                        {src.url
                          ? src.url
                          : st
                            ? t("pc.dialogs.sourceDiscoveredCount", { count: st.count })
                            : t("pc.dialogs.sourceAutoDiscover")}
                      </div>
                    </div>
                    <div className="vl-mp-source-ops">
                      <Switch.Root
                        title={
                          src.enabled
                            ? t("pc.dialogs.disableSource", { name: src.name })
                            : t("pc.dialogs.enableSource", { name: src.name })
                        }
                        aria-label={src.name}
                        disabled={busyKeys.has("sources") || addingSource}
                        className="vl-switch"
                        checked={src.enabled}
                        onCheckedChange={(checked) =>
                          void runAction("sources", async () => {
                            const next = await getVeloomClient().extensions.toggleMarketplaceSource(
                              src.id,
                              checked
                            );
                            setSourcesList(next);
                            await onRefreshCatalog(false);
                          })
                        }
                      >
                        <Switch.Thumb className="vl-switch-thumb" />
                      </Switch.Root>
                      {!src.builtin && (
                        <button
                          type="button"
                          className="vl-icon-button vl-icon-btn-xs"
                          title={t("pc.dialogs.deleteSource")}
                          aria-label={t("pc.dialogs.deleteSourceAria", { name: src.name })}
                          disabled={busyKeys.has("sources") || addingSource}
                          onClick={() => {
                            void confirmAction({
                              title: t("pc.dialogs.deleteSourceConfirmTitle", { name: src.name }),
                              description: t("pc.dialogs.deleteSourceConfirmDesc"),
                              confirmLabel: t("pc.common.delete"),
                              tone: "danger",
                            }).then((ok) => {
                              if (!ok) return;
                              void runAction("sources", async () => {
                                const next = await getVeloomClient().extensions.removeMarketplaceSource(
                                  src.id
                                );
                                setSourcesList(next);
                                await onRefreshCatalog(false);
                              });
                            });
                          }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <form
              className="vl-mp-add-source-form"
              onSubmit={(e) => {
                e.preventDefault();
                void runAction("sources", () => handleAddCustomSource(e));
              }}
            >
              <h4>{t("pc.dialogs.addSourceHeading")}</h4>
              <div className="vl-detail-config-grid">
                <input
                  type="text"
                  value={newSourceName}
                  onChange={(e) => setNewSourceName(e.target.value)}
                  placeholder={t("pc.dialogs.sourceNamePlaceholder")}
                />
                <input
                  type="text"
                  value={newSourceUrl}
                  onChange={(e) => setNewSourceUrl(e.target.value)}
                  placeholder={t("pc.dialogs.sourceUrlPlaceholder")}
                  required
                />
              </div>
              <div className="vl-dialog-footer">
                <button
                  type="submit"
                  className="vl-mp-primary-btn"
                  disabled={addingSource || busyKeys.has("sources") || !newSourceUrl.trim()}
                >
                  {addingSource ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                  <span>{t("pc.dialogs.addAndFetch")}</span>
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* =========================================================
          DIALOG 2: ADD CUSTOM MCP SERVER
          ========================================================= */}
      <Dialog.Root
        open={mcpModalOpen}
        onOpenChange={(open) => {
          if (!open) resetMcpForm();
          onMcpModalOpenChange(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            onCloseAutoFocus={restoreDialogFocus}
            onEscapeKeyDown={(e) => {
              if (isImeComposing(e)) e.preventDefault();
            }}
            className="vl-dialog-content vl-mp-dialog"
          >
            <div className="vl-mp-dialog-head">
              <Dialog.Title>{t("pc.dialogs.mcpTitle")}</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  data-tooltip={t("pc.common.closeEsc")}
                  aria-label={t("common.close")}
                >
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">{t("pc.dialogs.mcpDesc")}</Dialog.Description>
            {notice?.kind === "error" && (
              <p role="alert" className="vl-detail-test-out err">
                {notice.text}
              </p>
            )}
            <form
              className="vl-detail-config-form"
              onSubmit={(e) => {
                e.preventDefault();
                void runAction("create-mcp", () => handleCreateMcpModal(e));
              }}
            >
              <div className="vl-detail-config-grid">
                <label className="vl-field">
                  <span>{t("pc.dialogs.mcpNameLabel")}</span>
                  <input
                    type="text"
                    value={newMcpName}
                    onChange={(e) => setNewMcpName(e.target.value)}
                    placeholder={t("pc.dialogs.mcpNamePlaceholder")}
                    required
                  />
                </label>
                <label className="vl-field">
                  <span>{t("pc.dialogs.mcpTransportLabel")}</span>
                  <select
                    value={newMcpTransport}
                    onChange={(e) => setNewMcpTransport(e.target.value as "http" | "stdio")}
                  >
                    <option value="http">Remote MCP (HTTP / HTTPS)</option>
                    <option value="stdio">{t("pc.dialogs.mcpTransportStdio")}</option>
                  </select>
                </label>
              </div>
              {newMcpTransport === "http" ? (
                <>
                  <label className="vl-field">
                    <span>{t("pc.detail.infoEndpoint")}</span>
                    <input
                      type="url"
                      value={newMcpUrl}
                      onChange={(e) => setNewMcpUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      required
                    />
                  </label>
                  <label className="vl-field">
                    <span>{t("pc.dialogs.mcpHeadersLabel")}</span>
                    <textarea
                      rows={2}
                      value={newMcpHeaders}
                      onChange={(e) => setNewMcpHeaders(e.target.value)}
                      placeholder="Authorization: Bearer ..."
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="vl-field">
                    <span>{t("pc.dialogs.mcpCommandLabel")}</span>
                    <input
                      type="text"
                      value={newMcpCommand}
                      onChange={(e) => setNewMcpCommand(e.target.value)}
                      placeholder="npx"
                      required
                    />
                  </label>
                  <label className="vl-field">
                    <span>{t("pc.mcpAuth.argsLabel")}</span>
                    <input
                      type="text"
                      value={newMcpArgs}
                      onChange={(e) => setNewMcpArgs(e.target.value)}
                      placeholder={'["-y", "@modelcontextprotocol/server-memory"]'}
                    />
                  </label>
                  <label className="vl-field">
                    <span>{t("pc.dialogs.mcpEnvLabel")}</span>
                    <textarea
                      rows={2}
                      value={newMcpEnv}
                      onChange={(e) => setNewMcpEnv(e.target.value)}
                      placeholder="TOKEN=..."
                    />
                  </label>
                </>
              )}
              <div className="vl-dialog-footer">
                <button
                  type="button"
                  className="vl-mp-secondary-btn"
                  onClick={() => {
                    resetMcpForm();
                    onMcpModalOpenChange(false);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  className="vl-mp-primary-btn"
                  disabled={busyKeys.has("create-mcp") || !newMcpName.trim()}
                >
                  {t("pc.dialogs.saveAndEnable")}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* =========================================================
          DIALOG 3: REGISTER LOCAL CLI PLUGIN
          ========================================================= */}
      <Dialog.Root
        open={cliModalOpen}
        onOpenChange={(open) => {
          if (!open) resetCliForm();
          onCliModalOpenChange(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content
            onCloseAutoFocus={restoreDialogFocus}
            onEscapeKeyDown={(e) => {
              if (isImeComposing(e)) e.preventDefault();
            }}
            className="vl-dialog-content vl-mp-dialog"
          >
            <div className="vl-mp-dialog-head">
              <Dialog.Title>{t("pc.dialogs.cliTitle")}</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  data-tooltip={t("pc.common.closeEsc")}
                  aria-label={t("common.close")}
                >
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">{t("pc.dialogs.cliDesc")}</Dialog.Description>
            {notice?.kind === "error" && (
              <p role="alert" className="vl-detail-test-out err">
                {notice.text}
              </p>
            )}
            <form
              className="vl-detail-config-form"
              onSubmit={(e) => {
                e.preventDefault();
                void runAction("create-cli", () => handleCreateCliModal(e));
              }}
            >
              <div className="vl-detail-config-grid">
                <label className="vl-field">
                  <span>{t("pc.dialogs.cliNameLabel")}</span>
                  <input
                    type="text"
                    value={newCliName}
                    onChange={(e) => setNewCliName(e.target.value)}
                    placeholder={t("pc.dialogs.cliNamePlaceholder")}
                    required
                  />
                </label>
                <label className="vl-field">
                  <span>{t("pc.dialogs.cliCommandLabel")}</span>
                  <div className="vl-field-inline">
                    <input
                      type="text"
                      value={newCliCommand}
                      onChange={(e) => {
                        newCliGeneration.current++;
                        setNewCliProbe(null);
                        setNewCliCommand(e.target.value);
                      }}
                      placeholder="gh"
                      required
                    />
                    <button
                      type="button"
                      className="vl-mp-secondary-btn"
                      disabled={busyKeys.has("probe-new-cli")}
                      onClick={() =>
                        void runAction("probe-new-cli", async () => {
                          if (!newCliCommand.trim()) return;
                          const generation = newCliGeneration.current;
                          const res = await getVeloomClient().extensions.probeCli(
                            newCliCommand.trim(),
                            readArgs(newCliVersionArgs)
                          );
                          if (newCliGeneration.current === generation) setNewCliProbe(res);
                        })
                      }
                    >
                      {t("pc.dialogs.probeBtn")}
                    </button>
                  </div>
                </label>
              </div>
              {newCliProbe && (
                <div className={`vl-detail-test-out ${newCliProbe.installed ? "ok" : "err"}`}>
                  {newCliProbe.installed
                    ? t("pc.cli.found", {
                        path: newCliProbe.cliPath ?? "",
                        version: newCliProbe.version ? ` (${newCliProbe.version})` : "",
                      })
                    : newCliProbe.error || t("pc.dialogs.cliNotFound")}
                </div>
              )}
              <label className="vl-field">
                <span>{t("pc.cli.descLabel")}</span>
                <input
                  type="text"
                  value={newCliDesc}
                  onChange={(e) => setNewCliDesc(e.target.value)}
                  placeholder={t("pc.dialogs.cliDescPlaceholder")}
                />
              </label>
              <label className="vl-field">
                <span>{t("pc.dialogs.cliInstructionsLabel")}</span>
                <textarea
                  rows={3}
                  value={newCliInstructions}
                  onChange={(e) => setNewCliInstructions(e.target.value)}
                  placeholder={t("pc.dialogs.cliInstructionsPlaceholder")}
                />
              </label>
              <div className="vl-dialog-footer">
                <button
                  type="button"
                  className="vl-mp-secondary-btn"
                  onClick={() => {
                    resetCliForm();
                    onCliModalOpenChange(false);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="submit"
                  className="vl-mp-primary-btn"
                  disabled={busyKeys.has("create-cli") || !newCliName.trim() || !newCliCommand.trim()}
                >
                  {t("pc.dialogs.createPlugin")}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
