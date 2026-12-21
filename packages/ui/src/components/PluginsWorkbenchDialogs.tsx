import type React from "react";
import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import { Loader2, Plus, Trash2, X } from "lucide-react";
import type {
  CliProbeResult,
  MarketplaceCatalogResponse,
  MarketplaceSourceConfig,
} from "../../../shared/src/Types.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import { readArgs } from "./PluginPresentation.js";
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

  useEffect(() => {
    if (!sourceManagerOpen) return;
    void runAction("sources", async () => {
      setSourcesList(await window.veloom.extensions.listMarketplaceSources());
    });
  }, [sourceManagerOpen]);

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
      const res = await window.veloom.extensions.addMarketplaceSource({
        name: newSourceName.trim() || undefined,
        url: newSourceUrl.trim(),
      });
      if (!res.ok) {
        showNotice(res.error || "添加市场源失败", "error");
        return;
      }
      setSourcesList(res.sources ?? []);
      setNewSourceName("");
      setNewSourceUrl("");
      showNotice("已添加自定义市场源，正在拉取目录…");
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
      await window.veloom.extensions.upsertMcpServer({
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
      showNotice(`已新增 MCP 服务「${cleanName}」。`);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "新增 MCP 服务失败", "error");
    }
  }

  async function handleCreateCliModal(e: React.FormEvent) {
    e.preventDefault();
    if (!newCliName.trim() || !newCliCommand.trim()) return;
    try {
      const res = await window.veloom.extensions.createCliPlugin({
        name: newCliName.trim(),
        command: newCliCommand.trim(),
        versionArgs: readArgs(newCliVersionArgs),
        description: newCliDesc.trim() || `本机 CLI 工具（${newCliCommand.trim()}）`,
        instructions: newCliInstructions.trim() || undefined,
      });
      if (!res.ok) {
        showNotice(res.error || "登记本机 CLI 失败", "error");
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
      showNotice(`已登记本机 CLI 插件「${createdName}」。`);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "登记本机 CLI 失败", "error");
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
            <Dialog.Title>卸载{uninstallTarget?.displayName}</Dialog.Title>
            <Dialog.Description>将从本机移除此插件的安装配置。</Dialog.Description>
            <div className="vl-dialog-footer">
              <Dialog.Close asChild>
                <button className="vl-mp-secondary-btn" type="button" autoFocus>
                  取消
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
                确认卸载
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root open={sourceManagerOpen} onOpenChange={onSourceManagerOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content onCloseAutoFocus={restoreDialogFocus} className="vl-dialog-content vl-mp-dialog">
            <div className="vl-mp-dialog-head">
              <Dialog.Title>管理插件市场源</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  data-tooltip="关闭 (Esc)"
                  aria-label="关闭"
                >
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">
              管理内置 Veloom 插件库，并支持添加符合标准格式的自定义 marketplace.json 市场源。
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
                        {src.builtin && <span className="vl-mp-scope-tag">内置</span>}
                        {st && !st.available && <span className="vl-mp-scope-tag">本机未安装</span>}
                      </div>
                      <div className="vl-mp-source-sub">
                        {src.url ? src.url : st ? `已发现 ${st.count} 项` : "通过官方 CLI 自动发现"}
                      </div>
                    </div>
                    <div className="vl-mp-source-ops">
                      <Switch.Root
                        title={src.enabled ? `停用 ${src.name}` : `启用 ${src.name}`}
                        aria-label={`启用 ${src.name}`}
                        disabled={busyKeys.has("sources") || addingSource}
                        className="vl-switch"
                        checked={src.enabled}
                        onCheckedChange={(checked) =>
                          void runAction("sources", async () => {
                            const next = await window.veloom.extensions.toggleMarketplaceSource(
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
                          title="删除自定义市场源"
                          disabled={busyKeys.has("sources") || addingSource}
                          onClick={() =>
                            void runAction("sources", async () => {
                              const next = await window.veloom.extensions.removeMarketplaceSource(src.id);
                              setSourcesList(next);
                              await onRefreshCatalog(false);
                            })
                          }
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
              <h4>添加自定义市场源（marketplace.json）</h4>
              <div className="vl-detail-config-grid">
                <input
                  type="text"
                  value={newSourceName}
                  onChange={(e) => setNewSourceName(e.target.value)}
                  placeholder="显示名称（可选，如团队插件库）"
                />
                <input
                  type="text"
                  value={newSourceUrl}
                  onChange={(e) => setNewSourceUrl(e.target.value)}
                  placeholder="https://.../marketplace.json 或本地路径"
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
                  <span>添加并拉取</span>
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* =========================================================
          DIALOG 2: ADD CUSTOM MCP SERVER
          ========================================================= */}
      <Dialog.Root open={mcpModalOpen} onOpenChange={onMcpModalOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content onCloseAutoFocus={restoreDialogFocus} className="vl-dialog-content vl-mp-dialog">
            <div className="vl-mp-dialog-head">
              <Dialog.Title>新增 MCP 服务</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  data-tooltip="关闭 (Esc)"
                  aria-label="关闭"
                >
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">
              支持标准 Remote MCP (Streamable HTTP) 与本机 Stdio 命令，一次配置全引擎共享。
            </Dialog.Description>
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
                  <span>服务名称</span>
                  <input
                    type="text"
                    value={newMcpName}
                    onChange={(e) => setNewMcpName(e.target.value)}
                    placeholder="如 github / internal-docs"
                    required
                  />
                </label>
                <label className="vl-field">
                  <span>传输协议</span>
                  <select
                    value={newMcpTransport}
                    onChange={(e) => setNewMcpTransport(e.target.value as "http" | "stdio")}
                  >
                    <option value="http">Remote MCP (HTTP / HTTPS)</option>
                    <option value="stdio">本机进程 (Stdio)</option>
                  </select>
                </label>
              </div>
              {newMcpTransport === "http" ? (
                <>
                  <label className="vl-field">
                    <span>Remote MCP URL</span>
                    <input
                      type="url"
                      value={newMcpUrl}
                      onChange={(e) => setNewMcpUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      required
                    />
                  </label>
                  <label className="vl-field">
                    <span>自定义 Header（可选，每行 Header: Value）</span>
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
                    <span>命令</span>
                    <input
                      type="text"
                      value={newMcpCommand}
                      onChange={(e) => setNewMcpCommand(e.target.value)}
                      placeholder="npx"
                      required
                    />
                  </label>
                  <label className="vl-field">
                    <span>参数（JSON 字符串数组）</span>
                    <input
                      type="text"
                      value={newMcpArgs}
                      onChange={(e) => setNewMcpArgs(e.target.value)}
                      placeholder={'["-y", "@modelcontextprotocol/server-memory"]'}
                    />
                  </label>
                  <label className="vl-field">
                    <span>环境变量（可选，每行 KEY=VALUE）</span>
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
                  onClick={() => onMcpModalOpenChange(false)}
                >
                  取消
                </button>
                <button type="submit" className="vl-mp-primary-btn">
                  保存并启用
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* =========================================================
          DIALOG 3: REGISTER LOCAL CLI PLUGIN
          ========================================================= */}
      <Dialog.Root open={cliModalOpen} onOpenChange={onCliModalOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="vl-dialog-overlay" />
          <Dialog.Content onCloseAutoFocus={restoreDialogFocus} className="vl-dialog-content vl-mp-dialog">
            <div className="vl-mp-dialog-head">
              <Dialog.Title>登记本机 CLI 工具插件</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="vl-settings-close"
                  data-tooltip="关闭 (Esc)"
                  aria-label="关闭"
                >
                  <X size={14} />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="vl-mp-dialog-desc">
              把本机已安装的命令行工具（如 gh、gcloud、ffmpeg）封装为标准 Skill 插件，全引擎可用。
            </Dialog.Description>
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
                  <span>插件名称</span>
                  <input
                    type="text"
                    value={newCliName}
                    onChange={(e) => setNewCliName(e.target.value)}
                    placeholder="如 GitHub CLI"
                    required
                  />
                </label>
                <label className="vl-field">
                  <span>命令名 / 路径</span>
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
                          const res = await window.veloom.extensions.probeCli(
                            newCliCommand.trim(),
                            readArgs(newCliVersionArgs)
                          );
                          if (newCliGeneration.current === generation) setNewCliProbe(res);
                        })
                      }
                    >
                      探测
                    </button>
                  </div>
                </label>
              </div>
              {newCliProbe && (
                <div className={`vl-detail-test-out ${newCliProbe.installed ? "ok" : "err"}`}>
                  {newCliProbe.installed
                    ? `已找到：${newCliProbe.cliPath}${newCliProbe.version ? ` (${newCliProbe.version})` : ""}`
                    : newCliProbe.error || "未找到该命令"}
                </div>
              )}
              <label className="vl-field">
                <span>简介</span>
                <input
                  type="text"
                  value={newCliDesc}
                  onChange={(e) => setNewCliDesc(e.target.value)}
                  placeholder="一句话说明这个工具的用途"
                />
              </label>
              <label className="vl-field">
                <span>AI 使用指引（自动生成 SKILL.md）</span>
                <textarea
                  rows={3}
                  value={newCliInstructions}
                  onChange={(e) => setNewCliInstructions(e.target.value)}
                  placeholder="列出推荐子命令、输出格式与只读/写入边界…"
                />
              </label>
              <div className="vl-dialog-footer">
                <button
                  type="button"
                  className="vl-mp-secondary-btn"
                  onClick={() => onCliModalOpenChange(false)}
                >
                  取消
                </button>
                <button type="submit" className="vl-mp-primary-btn">
                  创建插件
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
