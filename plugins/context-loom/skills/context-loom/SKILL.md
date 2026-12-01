---
name: context-loom
description: 读写与维护用户的「脉络」三层个人记忆库（L3 总纲 SUMMARY.md、L2 索引 INDEX.md、L1 专题脉络 notes/*.md）。当用户开启脉络插件、需要结合个人长期背景作答，或要求沉淀/整理记忆时使用。
---

# 脉络（Context Loom）使用规范

「脉络」是用户自选本地目录中的开放 Markdown 三层记忆库，由 `veloom-workspace` MCP 提供读写工具：

1. **L3 总纲（`SUMMARY.md`）**：1–2 页高密度个人画像、当前主线、核心原则与判断偏好。
2. **L2 索引（`INDEX.md`）**：全部专题脉络的轻量目录（标题、标签、摘要、更新时间）。
3. **L1 专题脉络（`notes/*.md`）**：按主题持续合并、去重、演进的专题文档（控制在 50–100 份以内，不做流水账堆砌）。

## 推荐调用链
1. **先读先验与索引**：调用 `veloom_loom_read_summary` 查看 `SUMMARY.md` 与 `INDEX.md`。
2. **按需精准查专题**：若任务涉及具体人、项目或历史决策，调用 `veloom_loom_search` 或 `veloom_loom_read_note` 仅读取 1–3 份最相关的专题脉络。
3. **归并更新而非堆砌**：
   - 有新的重要结论、长期偏好、项目进展或决策口径时，优先找到已有同类专题用 `veloom_loom_upsert_note` 合并更新（会自动同步 `INDEX.md`）。
   - 仅当个人主线、核心原则或职责盘子发生明显变化时，调用 `veloom_loom_update_summary` 精炼更新 `SUMMARY.md`，保持简明克制。
