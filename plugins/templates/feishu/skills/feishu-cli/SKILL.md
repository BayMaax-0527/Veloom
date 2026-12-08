---
name: feishu-cli
description: 配合本机飞书官方 CLI（lark-cli / @larksuite/cli）检索与操作飞书文档、多维表格、日历、消息、邮件与任务，并将关键进展沉淀到「脉络」。
---

# 飞书官方 CLI（`lark-cli`）协作工作流

1. **先确认安装与授权状态**：
   - 运行 `lark-cli --version` 与 `lark-cli auth status`（或 `lark-cli --help`）确认本机 CLI 可用且已完成授权。
   - 若尚未配置或登录，引导用户在终端执行 `lark-cli config init` 与 `lark-cli auth login`。
2. **先探查子命令再执行**：
   - 飞书官方 CLI 覆盖文档（docs/wiki）、多维表格（base/bitable）、日历（calendar）、消息（im）、任务（task）、邮件（mail）等 200+ 命令。
   - 调用具体子命令前，优先通过 `lark-cli <module> --help` 核对精确参数，避免臆测 flag。
3. **只读优先、外发前必须确认**：
   - 检索消息、文档、日程、任务等只读操作可直接执行并提炼结构化结论。
   - 发送群消息、修改云文档、创建对外会议或变更权限等写操作，必须先向用户展示草稿与目标对象并获得明确确认。
4. **配合「脉络」沉淀**：
   - 若「脉络」MCP 工具可用，将提炼出的项目结论、关键风险与待办承诺合并更新至对应专题笔记，不写入无意义寒暄噪音。
