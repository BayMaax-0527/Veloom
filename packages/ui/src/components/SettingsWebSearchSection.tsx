import * as Switch from "@radix-ui/react-switch";
import type {
  WebSearchChannelPreference,
  WebSearchConfigPatch,
  WebSearchProviderId,
  WebSearchPublicConfig,
  WebSearchTestResult,
} from "@veloom/shared/Types.js";
import { WEB_SEARCH_PROVIDER_ORDER, WEB_SEARCH_TEST_QUERY } from "@veloom/shared/WebSearchTypes.js";
import { Activity, Loader2, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import styles from "./SettingsWebSearchSection.module.css";

interface ProviderMeta {
  id: WebSearchProviderId;
  label: string;
  badge: string;
  desc: string;
  needsApiKey: boolean;
  needsBaseUrl?: boolean;
  needsSearchEngineId?: boolean;
  sunsetWarning?: string;
}

const PROVIDER_META: Record<WebSearchProviderId, ProviderMeta> = {
  brave: {
    id: "brave",
    label: "Brave Search API",
    badge: "推荐 · 结构化",
    desc: "独立索引、支持时间范围筛选，API Key 通过系统钥匙串加密保存。",
    needsApiKey: true,
  },
  tavily: {
    id: "tavily",
    label: "Tavily Search API",
    badge: "适合 AI 检索",
    desc: "面向研究与事实查证优化，返回摘要与发布时间。",
    needsApiKey: true,
  },
  exa: {
    id: "exa",
    label: "Exa Search API",
    badge: "语义搜索",
    desc: "擅长技术文档与深度公开网页检索。",
    needsApiKey: true,
  },
  searxng: {
    id: "searxng",
    label: "SearXNG（自建实例）",
    badge: "免商业 Key",
    desc: "连接你信任的自建 SearXNG JSON 端点（禁止内网/私网 SSRF 地址）。",
    needsApiKey: false,
    needsBaseUrl: true,
  },
  duckduckgo: {
    id: "duckduckgo",
    label: "DuckDuckGo（免 Key 兜底）",
    badge: "零配置免 Key",
    desc: "无需额外 API Key，通过 HTML/Lite 端点检索；若遇验证码或限流将如实报错并引导配置独立 Key。",
    needsApiKey: false,
  },
  google_cse: {
    id: "google_cse",
    label: "Google Custom Search（过渡期兼容）",
    badge: "2027-01-01 下线",
    desc: "仅用于老用户兼容。Google Custom Search JSON API 已进入下线倒计时，建议迁移至 Brave、Tavily 或 Exa。",
    needsApiKey: true,
    needsSearchEngineId: true,
    sunsetWarning: "Google Custom Search JSON API 将于 2027-01-01 停止服务，请尽早迁移至其他搜索源。",
  },
};

export interface SettingsWebSearchSectionProps {
  onNotice?: (message: string | null) => void;
}

export function SettingsWebSearchSection({ onNotice }: SettingsWebSearchSectionProps) {
  const [config, setConfig] = useState<WebSearchPublicConfig | null>(null);
  const [apiKeyDrafts, setApiKeyDrafts] = useState<Partial<Record<WebSearchProviderId, string>>>({});
  const [baseUrlDrafts, setBaseUrlDrafts] = useState<Partial<Record<WebSearchProviderId, string>>>({});
  const [engineIdDrafts, setEngineIdDrafts] = useState<Partial<Record<WebSearchProviderId, string>>>({});
  const [testingId, setTestingId] = useState<WebSearchProviderId | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<WebSearchProviderId, WebSearchTestResult>>>(
    {}
  );

  const loadConfig = useCallback(async () => {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.getConfig) return;
    try {
      const next = await client.webSearch.getConfig();
      setConfig(next);
      setBaseUrlDrafts({ searxng: next.providers.searxng.baseUrl ?? "" });
      setEngineIdDrafts({ google_cse: next.providers.google_cse.searchEngineId ?? "" });
    } catch {
      // ignore initial load error in minimal harnesses
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  async function applyPatch(patch: WebSearchConfigPatch, successMessage?: string) {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.setConfig) return;
    try {
      const updated = await client.webSearch.setConfig(patch);
      setConfig(updated);
      if (successMessage) onNotice?.(successMessage);
    } catch (err) {
      onNotice?.(formatIpcError(err, "保存搜索源配置失败"));
    }
  }

  async function handleTestProvider(providerId: WebSearchProviderId) {
    const client = tryGetVeloomClient();
    if (!client?.webSearch?.testProvider) return;
    setTestingId(providerId);
    try {
      const meta = PROVIDER_META[providerId];
      const res = await client.webSearch.testProvider({
        providerId,
        ...(apiKeyDrafts[providerId]?.trim() ? { apiKey: apiKeyDrafts[providerId]?.trim() } : {}),
        ...(meta.needsBaseUrl && baseUrlDrafts[providerId] !== undefined
          ? { baseUrl: baseUrlDrafts[providerId]!.trim() }
          : {}),
        ...(meta.needsSearchEngineId && engineIdDrafts[providerId] !== undefined
          ? { searchEngineId: engineIdDrafts[providerId]!.trim() }
          : {}),
      });
      setTestResults((prev) => ({ ...prev, [providerId]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [providerId]: {
          ok: false,
          provider: providerId,
          query: WEB_SEARCH_TEST_QUERY,
          endpointLabel: PROVIDER_META[providerId].label,
          latencyMs: 0,
          resultCount: 0,
          sampleTitles: [],
          timeRangeSupported: false,
          error: formatIpcError(err, "测试搜索失败"),
        },
      }));
    } finally {
      setTestingId(null);
    }
  }

  if (!config) return null;

  return (
    <section className="vl-settings-section" aria-label="公开资料联网搜索">
      <header>
        <h3>公开资料联网搜索</h3>
      </header>
      <div className="vl-settings-list">
        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">首选搜索渠道</div>
            <p>
              API 对话按授权模式审批查询。自动选择时优先使用已授权的搜索 MCP，其次使用宿主搜索源。CLI
              内部搜索由引擎管理。
            </p>
          </div>
          <select
            className="text-input vl-settings-select"
            aria-label="首选搜索渠道"
            value={config.preferredChannel}
            onChange={(e) =>
              void applyPatch(
                { preferredChannel: e.target.value as WebSearchChannelPreference },
                "已更新首选搜索渠道"
              )
            }
          >
            <option value="auto">自动选择可用渠道</option>
            <option value="native">仅模型原生搜索（API 对话不可用）</option>
            <option value="mcp">仅已连接搜索 MCP</option>
            <option value="host">仅宿主受控搜索源</option>
          </select>
        </div>

        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">默认宿主搜索源</div>
            <p>这个选项只决定由 Veloom 发起查询时使用的服务。</p>
          </div>
          <select
            className="text-input vl-settings-select"
            aria-label="默认宿主搜索源"
            value={config.preferredHostProvider}
            onChange={(e) =>
              void applyPatch(
                { preferredHostProvider: e.target.value as WebSearchProviderId },
                "已更新默认宿主搜索源"
              )
            }
          >
            {WEB_SEARCH_PROVIDER_ORDER.map((id) => (
              <option key={id} value={id}>
                {PROVIDER_META[id].label}
              </option>
            ))}
          </select>
        </div>

        <div className="vl-settings-row">
          <div>
            <div className="vl-setting-label">原生不支持时默认允许受控单次回退</div>
            <p>
              仅适用于已授权原生搜索的任务。参数不兼容且尚未输出或计费时可换用一次备用服务。前台对话不会自动换服务。
            </p>
          </div>
          <Switch.Root
            className="switch-root"
            aria-label="原生不支持时默认允许受控单次回退"
            checked={config.allowControlledFallback}
            onCheckedChange={(checked) =>
              void applyPatch(
                { allowControlledFallback: checked },
                checked ? "已允许受控单次回退" : "已关闭默认回退（不兼容时由你手动选择）"
              )
            }
          >
            <Switch.Thumb className="switch-thumb" />
          </Switch.Root>
        </div>

        <div className={styles.providerGrid}>
          {WEB_SEARCH_PROVIDER_ORDER.map((id) => {
            const meta = PROVIDER_META[id];
            const entry = config.providers[id];
            const result = testResults[id];
            const isTesting = testingId === id;
            return (
              <div className={styles.card} key={id}>
                <div className={styles.cardHead}>
                  <div className={styles.cardTitleRow}>
                    <span className={styles.cardTitle}>{meta.label}</span>
                    <span className={meta.sunsetWarning ? styles.badgeWarn : styles.badge}>{meta.badge}</span>
                    {meta.needsApiKey && entry.hasApiKey && !entry.credentialsUnavailable && (
                      <span className={styles.badgeOk}>API Key 已加密保存</span>
                    )}
                    {entry.credentialsUnavailable && (
                      <span className={styles.badgeDanger}>凭据不可用，请重新保存</span>
                    )}
                  </div>
                  <Switch.Root
                    className="switch-root"
                    aria-label={`启用 ${meta.label}`}
                    checked={entry.enabled}
                    onCheckedChange={(checked) =>
                      void applyPatch(
                        { providers: { [id]: { enabled: checked } } },
                        `${checked ? "已启用" : "已停用"} ${meta.label}`
                      )
                    }
                  >
                    <Switch.Thumb className="switch-thumb" />
                  </Switch.Root>
                </div>

                <p className={styles.desc}>{meta.sunsetWarning ?? meta.desc}</p>

                <div className={styles.fields}>
                  {meta.needsApiKey && (
                    <div className={styles.inputRow}>
                      <input
                        type="password"
                        className={`text-input ${styles.inputGrow}`}
                        aria-label={`${meta.label} API Key`}
                        placeholder={
                          entry.hasApiKey ? "已加密保存（输入新密钥可覆盖）" : `输入 ${meta.label} API Key`
                        }
                        value={apiKeyDrafts[id] ?? ""}
                        onChange={(e) => setApiKeyDrafts((prev) => ({ ...prev, [id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        disabled={!apiKeyDrafts[id]?.trim()}
                        onClick={() => {
                          const key = apiKeyDrafts[id]?.trim();
                          if (!key) return;
                          void applyPatch(
                            { providers: { [id]: { apiKey: key, enabled: true } } },
                            `已加密保存 ${meta.label} 密钥`
                          ).then(() => setApiKeyDrafts((prev) => ({ ...prev, [id]: "" })));
                        }}
                      >
                        保存密钥
                      </button>
                      {entry.hasApiKey && (
                        <button
                          type="button"
                          className="vl-modal-pill-btn is-icon"
                          aria-label={`清除 ${meta.label} 密钥`}
                          title="清除已保存密钥"
                          onClick={() =>
                            void applyPatch(
                              { providers: { [id]: { clearApiKey: true } } },
                              `已清除 ${meta.label} 密钥`
                            )
                          }
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  )}

                  {meta.needsBaseUrl && (
                    <div className={styles.inputRow}>
                      <input
                        type="url"
                        className={`text-input ${styles.inputGrow}`}
                        aria-label="SearXNG 端点地址"
                        placeholder="https://search.example.com"
                        value={baseUrlDrafts[id] ?? ""}
                        onChange={(e) => setBaseUrlDrafts((prev) => ({ ...prev, [id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => {
                          const nextUrl = (baseUrlDrafts[id] ?? "").trim();
                          void applyPatch(
                            {
                              providers: {
                                [id]: { baseUrl: nextUrl, ...(nextUrl ? { enabled: true } : {}) },
                              },
                            },
                            nextUrl ? "已保存并启用 SearXNG 地址" : "已清除 SearXNG 地址"
                          );
                        }}
                      >
                        保存地址
                      </button>
                    </div>
                  )}

                  {meta.needsSearchEngineId && (
                    <div className={styles.inputRow}>
                      <input
                        type="text"
                        className={`text-input ${styles.inputGrow}`}
                        aria-label="Google CSE Engine ID (cx)"
                        placeholder="输入 Search Engine ID (cx)"
                        value={engineIdDrafts[id] ?? ""}
                        onChange={(e) => setEngineIdDrafts((prev) => ({ ...prev, [id]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => {
                          const nextEngineId = (engineIdDrafts[id] ?? "").trim();
                          void applyPatch(
                            {
                              providers: {
                                [id]: {
                                  searchEngineId: nextEngineId,
                                  ...(nextEngineId && entry.hasApiKey ? { enabled: true } : {}),
                                },
                              },
                            },
                            "已保存 Google CSE Engine ID"
                          );
                        }}
                      >
                        保存 ID
                      </button>
                    </div>
                  )}

                  <div className={styles.inputRow}>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      disabled={isTesting}
                      onClick={() => void handleTestProvider(id)}
                    >
                      {isTesting ? <Loader2 size={13} className="spin" /> : <Activity size={13} />}
                      <span>测试搜索</span>
                    </button>
                    <span className={styles.desc}>固定测试查询：{WEB_SEARCH_TEST_QUERY}</span>
                  </div>

                  {result && (
                    <div
                      role="status"
                      className={`${styles.testResult} ${result.ok ? styles.testResultOk : styles.testResultErr}`}
                    >
                      {result.ok
                        ? `测试通过（${result.latencyMs}ms · 返回 ${result.resultCount} 条${result.sampleTitles[0] ? ` · 示例：${result.sampleTitles[0]}` : ""}）`
                        : result.error || "测试未通过"}
                      {result.note ? ` · ${result.note}` : ""}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
