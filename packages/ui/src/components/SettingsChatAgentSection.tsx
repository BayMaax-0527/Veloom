import { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { ArrowUpRight, RotateCcw } from "lucide-react";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import type { ProvidersSubTab } from "./SettingsProvidersSection.js";

const INSTRUCTION_PRESETS: ReadonlyArray<{ label: string; text: string }> = [
  {
    label: "办公精炼汇报",
    text: "回复始终使用简体中文，结论先行、要点分条呈现；涉及文档或方案输出时优先给出可执行步骤、责任人与风险提示，避免冗余客套。",
  },
  {
    label: "严谨研发协作",
    text: "修改代码或脚本前先说明改动范围与潜在影响；命令与路径保持准确，优先复用现有工具与约定，不引入多余依赖。",
  },
  {
    label: "双语商务沟通",
    text: "默认使用简体中文沟通；如遇英文邮件、合同或技术文档，先给出中文核心摘要，再保留关键英文原文术语。",
  },
];

interface SettingsChatAgentSectionProps {
  preferences: AppPreferences;
  providers: ProviderInfo[];
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenProviders?: (tab?: ProvidersSubTab) => void;
  onNotice?: (message: string | null) => void;
}

export function SettingsChatAgentSection({
  preferences,
  providers,
  onUpdatePreferences,
  onOpenProviders,
  onNotice,
}: SettingsChatAgentSectionProps) {
  const agent = preferences.agent ?? {
    customInstructions: "",
    autoCompactEnabled: true,
    autoCompactThresholdPercent: 80,
    autoCompactKeepRecentMessages: 6,
    maxToolRounds: 12,
    postChatAutoDistill: true,
    loomAutoCycleEnabled: true,
    defaultTodoDomain: "work" as const,
  };

  const visibleProviders = providers.filter((p) => !p.hidden);
  const readyProviders = visibleProviders.filter((p) => p.ready);
  const targetProviderId = preferences.defaultProviderId ?? readyProviders[0]?.id ?? null;

  const [defaultProviderCfg, setDefaultProviderCfg] = useState<ProviderConfigState | null>(null);
  const [loadingDefaultCfg, setLoadingDefaultCfg] = useState(false);
  const [apiProfiles, setApiProfiles] = useState<ApiProviderProfile[]>([]);
  const [instructions, setInstructions] = useState(agent.customInstructions);

  const defaultThoughtLevels = thoughtLevelsForModel(defaultProviderCfg, preferences.defaultModelId);

  useEffect(() => {
    setInstructions(agent.customInstructions);
  }, [agent.customInstructions]);

  useEffect(() => {
    if (!targetProviderId || typeof window.veloom?.providers?.getConfig !== "function") {
      setDefaultProviderCfg(null);
      setLoadingDefaultCfg(false);
      return;
    }
    let cancelled = false;
    setDefaultProviderCfg(null);
    setLoadingDefaultCfg(true);
    void window.veloom.providers
      .getConfig(targetProviderId, null)
      .then((cfg) => {
        if (!cancelled) setDefaultProviderCfg(cfg);
      })
      .catch(() => {
        if (!cancelled) setDefaultProviderCfg(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDefaultCfg(false);
      });
    return () => {
      cancelled = true;
    };
  }, [targetProviderId, providers]);

  useEffect(() => {
    if (typeof window.veloom?.providers?.listApiProfiles !== "function") return;
    let active = true;
    void window.veloom.providers
      .listApiProfiles()
      .then((list) => {
        if (active) setApiProfiles(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [providers]);

  const instructionsDirty = instructions !== agent.customInstructions;

  const { flushNow: flushInstructions } = useDebouncedAutoSave({
    dirty: instructionsDirty,
    changeKey: instructions,
    delayMs: 700,
    onSave: async () => {
      await onUpdatePreferences({ agent: { customInstructions: instructions } });
    },
  });

  const enabledApiProfiles = apiProfiles.filter((p) => p.enabled);

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>对话与 Agent</h2>
        <p>配置新对话默认使用的引擎与模型、全局回答指令、上下文自动压缩以及工具执行上限。</p>
      </header>

      <section className="vl-settings-section">
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div>
            <h3>默认对话模型</h3>
            <p>新建会话与定时任务默认使用的模型服务，可在会话输入框随时临时切换。</p>
          </div>
          {onOpenProviders && (
            <button type="button" className="vl-modal-text-btn" onClick={() => onOpenProviders()}>
              <span>管理模型服务</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </header>

        <div className="vl-settings-list">
          {readyProviders.length === 0 && onOpenProviders && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">尚未就绪任何模型服务</div>
                <p>请先在「模型服务」登录本机 CLI (ACP) 或添加直连 API 通道。</p>
              </div>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                onClick={() => onOpenProviders("api")}
              >
                <span>前往配置</span>
              </button>
            </div>
          )}

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">默认引擎</div>
            </div>
            <select
              className="text-input vl-settings-select"
              aria-label="默认引擎"
              value={preferences.defaultProviderId ?? ""}
              onChange={(e) => {
                const nextId = (e.target.value || null) as ProviderId | null;
                void onUpdatePreferences({
                  defaultProviderId: nextId,
                  defaultModelId: null,
                  defaultThoughtLevel: null,
                });
              }}
            >
              <option value="">自动选择首个就绪引擎</option>
              {preferences.defaultProviderId &&
                !visibleProviders.some((p) => p.id === preferences.defaultProviderId) && (
                  <option value={preferences.defaultProviderId} disabled>
                    {preferences.defaultProviderId} · 不可用
                  </option>
                )}
              {visibleProviders.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.ready}>
                  {p.label}（{p.kind === "api" ? "直连 API" : p.vendor}）{p.ready ? "" : " · 未就绪"}
                </option>
              ))}
            </select>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">默认模型</div>
              <p>
                {loadingDefaultCfg
                  ? "正在读取该引擎可用模型列表…"
                  : defaultProviderCfg?.models.length
                    ? `当前引擎已发现 ${defaultProviderCfg.models.length} 个可用模型。`
                    : "将跟随目标引擎的默认模型。"}
              </p>
            </div>
            <select
              className="text-input vl-settings-select"
              aria-label="默认模型"
              disabled={loadingDefaultCfg || !defaultProviderCfg?.models.length}
              value={preferences.defaultModelId ?? ""}
              onChange={(e) => void onUpdatePreferences({ defaultModelId: e.target.value || null })}
            >
              <option value="">
                {defaultProviderCfg?.currentModelId
                  ? `跟随引擎 · ${defaultProviderCfg.currentModelId}`
                  : "使用引擎默认模型"}
              </option>
              {preferences.defaultModelId &&
                !defaultProviderCfg?.models.some((m) => m.value === preferences.defaultModelId) && (
                  <option value={preferences.defaultModelId} disabled>
                    {preferences.defaultModelId} · {loadingDefaultCfg ? "读取中" : "未在列表中"}
                  </option>
                )}
              {(defaultProviderCfg?.models ?? []).map((m) => (
                <option key={m.value} value={m.value}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>

          {defaultThoughtLevels.length > 0 && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">默认思考强度</div>
              </div>
              <select
                className="text-input vl-settings-select"
                aria-label="默认思考强度"
                value={preferences.defaultThoughtLevel ?? ""}
                onChange={(e) => void onUpdatePreferences({ defaultThoughtLevel: e.target.value || null })}
              >
                <option value="">使用引擎默认档位</option>
                {defaultThoughtLevels.map((lvl) => (
                  <option key={lvl.value} value={lvl.value}>
                    {lvl.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {targetProviderId && (defaultProviderCfg?.modes?.length ?? 0) > 0 && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">默认官方授权模式 (ACP)</div>
                <p>新建会话启动该 CLI 时自动带入此官方授权模式。</p>
              </div>
              <select
                className="text-input vl-settings-select"
                aria-label="默认官方授权模式"
                value={preferences.defaultModesByProvider?.[targetProviderId] ?? ""}
                onChange={(e) =>
                  void onUpdatePreferences({
                    defaultModesByProvider: {
                      [targetProviderId]: e.target.value || null,
                    },
                  })
                }
              >
                <option value="">
                  {defaultProviderCfg?.currentModeId
                    ? `跟随 CLI 默认 · ${defaultProviderCfg.modes?.find((m) => m.value === defaultProviderCfg.currentModeId)?.name ?? defaultProviderCfg.currentModeId}`
                    : "跟随 CLI 默认授权模式"}
                </option>
                {(defaultProviderCfg?.modes ?? []).map((mode) => (
                  <option key={mode.value} value={mode.value}>
                    {mode.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">新对话默认开启「Velo」引用</div>
              <p>允许新对话按需查询已授权的记忆和工作进展。采集对话内容需另行授权。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="新对话默认开启 Velo 引用"
              checked={Boolean(preferences.defaultLoomReferenceEnabled)}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ defaultLoomReferenceEnabled: checked }).catch((error) =>
                  onNotice?.(formatIpcError(error, "无法保存 Velo 引用偏好"))
                )
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>全局自定义指令</h3>
          <p>自动注入每一次新对话的系统上下文中，适用于所有直连 API 与本机 CLI 引擎。</p>
        </header>
        <div className="vl-settings-list">
          <div
            className="vl-settings-row"
            style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}
          >
            <div className="vl-settings-preset-chips">
              {INSTRUCTION_PRESETS.map((preset) => {
                const isActive = instructions.trim() === preset.text;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    className={`vl-modal-pill-btn${isActive ? " is-active" : ""}`}
                    onClick={() => {
                      setInstructions(preset.text);
                      void onUpdatePreferences({ agent: { customInstructions: preset.text } });
                      onNotice?.(`已套用「${preset.label}」全局指令模板`);
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
              {instructions.trim() && (
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  onClick={() => {
                    setInstructions("");
                    void onUpdatePreferences({ agent: { customInstructions: "" } });
                    onNotice?.("已清空全局自定义指令");
                  }}
                >
                  <RotateCcw size={12} />
                  <span>清空</span>
                </button>
              )}
            </div>
            <textarea
              className="text-input vl-settings-textarea"
              rows={4}
              aria-label="全局自定义指令"
              placeholder="例如：默认使用简体中文、结论先行；生成周报和方案时按「背景 / 结论 / 行动项」结构输出…"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              onBlur={() => void flushInstructions()}
            />
            <div className="vl-settings-inline-hint">
              <span>{instructions.length} / 6000 字</span>
              <span>{instructionsDirty ? "自动保存中…" : "已自动保存"}</span>
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>上下文管理与执行步数</h3>
          <p>防止长对话超出模型上下文窗口或陷入无限工具调用循环。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">自动上下文压缩</div>
              <p>当单次会话的上下文占用达到阈值后，自动将早期轮次浓缩为摘要并保留最近消息。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="自动上下文压缩"
              checked={agent.autoCompactEnabled}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ agent: { autoCompactEnabled: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          {agent.autoCompactEnabled && (
            <>
              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">自动压缩触发阈值</div>
                  <p>上下文占用达到该比例时，在当前轮完成后自动浓缩。</p>
                </div>
                <div className="vl-segmented" role="tablist" aria-label="自动压缩触发阈值">
                  {[65, 75, 80, 90].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      role="tab"
                      aria-selected={agent.autoCompactThresholdPercent === pct}
                      className="vl-segmented-tab"
                      onClick={() =>
                        void onUpdatePreferences({ agent: { autoCompactThresholdPercent: pct } })
                      }
                    >
                      <span>{pct}%</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">压缩后保留最近消息条数</div>
                  <p>确保最近几轮细节不被过度概括，同时显著释放历史上下文空间。</p>
                </div>
                <div className="vl-segmented" role="tablist" aria-label="保留最近消息条数">
                  {[4, 6, 8, 12].map((count) => (
                    <button
                      key={count}
                      type="button"
                      role="tab"
                      aria-selected={agent.autoCompactKeepRecentMessages === count}
                      className="vl-segmented-tab"
                      onClick={() =>
                        void onUpdatePreferences({ agent: { autoCompactKeepRecentMessages: count } })
                      }
                    >
                      <span>{count} 条</span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">对话摘要与上下文压缩专用模型</div>
              <p>
                长对话自动压缩与 <code>/compact</code> 手动浓缩时优先使用的轻量直连 API 模型，兼顾速度与成本。
              </p>
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-end",
                gap: 6,
                flexShrink: 0,
              }}
            >
              <select
                className="text-input vl-settings-select"
                aria-label="对话摘要与压缩引擎"
                value={preferences.summaryProviderId ?? ""}
                onChange={(e) =>
                  void onUpdatePreferences({
                    summaryProviderId: (e.target.value || null) as ProviderId | null,
                    summaryModelId: null,
                  })
                }
              >
                <option value="">跟随当前会话或首个可用 API</option>
                {enabledApiProfiles.map((p) => (
                  <option key={p.id} value={`api:${p.id}`}>
                    {p.name}（直连 API）
                  </option>
                ))}
              </select>
              {(() => {
                const sid = preferences.summaryProviderId;
                const matchedProfile = sid?.startsWith("api:")
                  ? enabledApiProfiles.find((p) => `api:${p.id}` === sid)
                  : null;
                if (!matchedProfile || matchedProfile.models.length === 0) return null;
                return (
                  <select
                    className="text-input vl-settings-select"
                    aria-label="对话摘要与压缩模型"
                    value={preferences.summaryModelId ?? ""}
                    onChange={(e) => void onUpdatePreferences({ summaryModelId: e.target.value || null })}
                  >
                    <option value="">使用该通道默认模型（{matchedProfile.defaultModel}）</option>
                    {matchedProfile.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                );
              })()}
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">单轮最大工具调用步数</div>
              <p>限制直连 API 模式下 AI 单轮连续调用读写、MCP 与命令工具的上限，避免失控消耗。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="单轮最大工具调用步数">
              {[6, 12, 20, 30].map((rounds) => (
                <button
                  key={rounds}
                  type="button"
                  role="tab"
                  aria-selected={agent.maxToolRounds === rounds}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ agent: { maxToolRounds: rounds } })}
                >
                  <span>{rounds} 步</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
