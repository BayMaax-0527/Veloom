import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { RotateCcw } from "lucide-react";
import type { AppPreferences, AppPreferencesPatch } from "../../../shared/src/Types.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";

interface SettingsAgentSectionProps {
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onNotice?: (message: string | null) => void;
}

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

export function SettingsAgentSection({
  preferences,
  onUpdatePreferences,
  onNotice,
}: SettingsAgentSectionProps) {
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

  const [instructions, setInstructions] = useState(agent.customInstructions);

  useEffect(() => {
    setInstructions(agent.customInstructions);
  }, [agent.customInstructions]);

  const instructionsDirty = instructions !== agent.customInstructions;

  const { flushNow: flushInstructions } = useDebouncedAutoSave({
    dirty: instructionsDirty,
    changeKey: instructions,
    delayMs: 700,
    onSave: async () => {
      await onUpdatePreferences({ agent: { customInstructions: instructions } });
    },
  });

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>Agent 与脉络</h2>
        <p>统一控制 AI 的全局回答风格、长对话上下文自治、工具执行步数与脉络（Loom）后台整理策略。</p>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>全局自定义指令</h3>
          <p>自动注入每一次新对话的系统上下文中，适用于所有直连 API 与官方 CLI 引擎。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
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
          <h3>上下文管理与执行步数上限</h3>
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
              <div className="vl-setting-label">单轮最大工具调用步数</div>
              <p>限制直连 API 模式下 AI 单轮连续调用读写/MCP/命令工具的上限，避免失控消耗。</p>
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

      <section className="vl-settings-section">
        <header>
          <h3>脉络与待办默认策略</h3>
          <p>管理个人脉络在对话中的默认联动方式及待办归属偏好。</p>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">新对话默认开启「脉络」引用</div>
              <p>开启后，每次新建对话默认允许按需查阅个人脉络，并在结束后沉淀新增要点。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="新对话默认开启脉络"
              checked={Boolean(preferences.defaultLoomReferenceEnabled)}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ defaultLoomReferenceEnabled: checked })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">对话结束后自动静默沉淀</div>
              <p>开启脉络的会话静置片刻后，后台自动提炼决策结论与待办，无需手动点击整理。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="对话结束后自动静默沉淀"
              checked={agent.postChatAutoDistill}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ agent: { postChatAutoDistill: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">允许后台自动脉络整理周期</div>
              <p>关闭后将暂停所有自动后台脉络整理，仅保留手动点击「检查更新」触发。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="允许后台自动脉络整理周期"
              checked={agent.loomAutoCycleEnabled}
              onCheckedChange={(checked) =>
                void onUpdatePreferences({ agent: { loomAutoCycleEnabled: checked } })
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">快捷新建待办默认归属域</div>
              <p>影响行内快捷新建、⌘K 即时创建与文档选区转待办时的默认分类。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="快捷新建待办默认归属域">
              <button
                type="button"
                role="tab"
                aria-selected={agent.defaultTodoDomain === "work"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ agent: { defaultTodoDomain: "work" } })}
              >
                <span>工作事项</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={agent.defaultTodoDomain === "personal"}
                className="vl-segmented-tab"
                onClick={() => void onUpdatePreferences({ agent: { defaultTodoDomain: "personal" } })}
              >
                <span>个人事务</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
