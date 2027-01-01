# Veloom L4 原生系统能力发布前 5 分钟核对清单

本清单覆盖自动化脚本（L1 契约守卫 + L2 Playwright UI 全链路 + L3 API/ACP 双引擎实测）无法完全替代的最后 **~5% 操作系统原生交互面**。建议在每次大版本发布或发版包验收前执行一次（约 5 分钟）。

## 自动化测试入口（先确保全绿）

```bash
npm run showcase:build                      # 生成/刷新学习案例与外置边界测试夹
npm run check:rules                         # L1 铁则 + 视觉 + 架构 + 跨层契约一致性（ACP/API/图标/案例）
npm run test:ui-flow                        # L2 Playwright 无头 Electron 15 大套组全链路 UI 路径 + 0 报错遥测
npm run test:dual-eval                      # L3 预检 12 个双引擎场景与本机可用引擎清单（加 --live 执行真模型对测）
```

## 原生系统 5 分钟人工抽检表

| # | 能力域 | 实操步骤（打开学习案例 `云帆科技-2026年度复盘与新品发布`） | 预期结果 | 结论 |
| --- | --- | --- | --- | --- |
| 1 | 离线语音输入与标点恢复 | 打开「设置 → 语音输入」确认高精度/轻量离线模型就绪；在对话输入框按语音键朗读 15 秒中文（含逗号/问号语义） | 实时出字流畅、断句自动补齐中文标点、无安装死循环或权限崩溃 | [ ] |
| 2 | macOS 日历写入与系统授权 | 在「插件 → 通用 → 日历」触发系统日历授权，或在对话中确认写入一条测试日程并删除 | 系统授权弹窗清晰、写入与回读一致、取消授权时有明确降级提示 | [ ] |
| 3 | Computer Use 真实窗口指示与急停 | 授权屏幕录制与辅助功能后，发起一次受控桌面操作，观察外沿柔和呼吸指示条并按下全局急停热键 `⌘⇧Esc`（Windows `Ctrl+Shift+Esc`） | 外沿指示克制优雅无顶沿胶囊遮挡；按下急停后 1 秒内立即中断并释放鼠标键盘控制权 | [ ] |
| 4 | 外置目录挂载与废纸篓保护 | 在外置边界夹 `~/Documents/Veloom/外置边界测试夹/自定义外置备份目录` 设置自动备份并执行「立即快照」；删除一份临时草稿 | 备份包准确落盘到应用数据目录之外；删除的草稿可直接在系统废纸篓中找回 | [ ] |
| 5 | 正式签名包冷启动与还原 | 安装最新 DMG / NSIS / AppImage 包，首次冷启动核对不自动建空项目文件夹，并用「从备份恢复」导入口令加密 `.vbackup` | 零签名/公证告警，还原后项目、对话与凭据完整恢复且原项目文件夹毫发无损 | [ ] |

## 关联资产与规范

- 学习案例源目录：[examples/showcase/00-从这里开始学习.md](../examples/showcase/00-从这里开始学习.md)
- L1 契约守卫：[scripts/CheckContractParity.ts](../scripts/CheckContractParity.ts)
- L2 Playwright UI 全链路：[scripts/RunPlaywrightUiSuite.ts](../scripts/RunPlaywrightUiSuite.ts)
- L3 双引擎（API vs ACP）对测：[scripts/RunDualEngineEval.ts](../scripts/RunDualEngineEval.ts)
