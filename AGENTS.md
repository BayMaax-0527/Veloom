# Veloom 工程约定与铁则

本文件记录 Veloom 仓库的强制工程铁则，所有协作者与 AI 代理在新增、修改或重构任何代码文件时必须严格遵守，严禁绕过。

## 三大强制铁则（不可违背）

1. **单代码文件行数上限 ≤ 950 行**
   - 仓库内所有代码文件（`.ts`、`.tsx`、`.js`、`.jsx`、`.mjs`、`.cjs`、`.css`，不含 `node_modules/`、`dist/`、`release/` 等构建产物）**单个文件不得超过 950 行**。
   - 建议在文件增长至 **850–900 行** 时即按职责拆分为内聚子模块或独立样式表，禁止堆砌超大单文件。
2. **代码文件命名禁用 `-`，强制首字母大写（PascalCase，对齐如期 `evercalc-next`）**
   - 仓库内所有代码文件名中**严禁出现连字符 `-`**。
   - 文件主名必须采用单词或词组的**大驼峰（PascalCase）**形式（如 `Main.ts`、`PluginMarketplace.ts`、`Theme.css`、`ViteConfig.ts`、`Global.d.ts`、`AppIconsRegression.test.ts`、`Build.ts`）。
   - 允许保留标准点分后缀（如 `.test.ts`、`.d.ts`、`.module.css`），但后缀之前的主名段必须严格匹配 `^[A-Z][A-Za-z0-9]*$`。
3. **任何清理必须移入系统废纸篓，严禁直接永久删除**
   - 协作者与 AI 代理在清理任何本地文件、目录、废弃产物或旧工作区目录时，**必须将其移入系统废纸篓**（macOS 使用 `/usr/bin/trash <path>`），**严禁使用 `rm`、`rm -rf`、`unlink` 等命令直接永久删除**。
   - Veloom 产品代码内面向用户文件/目录的所有删除与清理能力，同样必须调用系统废纸篓接口（如 Electron `shell.trashItem`），严禁直接永久删除用户数据。

## 强制校验入口

每次提交前必须执行并通过以下校验：

```bash
npm run check:rules     # 校验代码铁则（单文件 ≤ 950 行 + PascalCase 命名无 "-" + 禁止永久删除）
npm run typecheck       # TypeScript 全量类型检查
npm run build           # 后端与前端完整构建
npm run test:loom-eval  # 脉络离线回放与录制重放评测
npm run test:audit      # 全量回归测试（内含铁则自动化守卫）
```

## 其他协作约束

- 后续开发均基于最新 `main` 主支新建特性分支，完成后在主支完成审计、修复并合并。
- 本地提交优先，未经用户明确要求不推送远端仓库。
- 参考对标项目 `evercalc-next` 仅作只读参考，禁止修改。
- 架构总纲、脉络设计定型与待办分别见 [docs/architecture.md](docs/architecture.md)、[docs/LoomDesign.md](docs/LoomDesign.md) 与 [docs/TODO.md](docs/TODO.md)。
