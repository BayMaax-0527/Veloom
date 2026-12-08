---
name: volcengine-cli
description: 配合本机火山引擎官方 CLI（ve / @volcengine/cli）查询与管理火山引擎云资源、OpenAPI 服务与部署运维任务。
---

# 火山引擎官方 CLI（`ve`）云运维工作流

1. **检查安装与凭证配置**：
   - 运行 `ve --version` 与 `ve configure list`（或 `ve --help`）确认本机 CLI 及默认 Profile 可用。
   - 若尚未配置 AK/SK 与默认区域，引导用户在终端执行 `ve configure`。
2. **只读巡检优先**：
   - 先使用只读 `Describe*` / `List*` / `Get*` 命令查询实例、监控、存储桶或方舟模型部署状态。
   - 执行前通过 `ve <service> --help` 确认服务名与动作参数。
3. **高风险变更严格二次确认**：
   - 任何涉及创建、扩容、重启、删除资源、修改安全组或费用变更的操作，必须先列出精确命令、目标地域与影响范围，经用户确认后再执行。
