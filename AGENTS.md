# Veloom 工程约定与铁则

本文件记录 Veloom 仓库的强制工程铁则，所有协作者与 AI 代理在新增、修改或重构任何代码文件时必须严格遵守，严禁绕过。

## 三大强制铁则（不可违背）

1. **单代码文件行数上限 ≤ 950 行**
   - 仓库内所有代码文件（`.ts`、`.tsx`、`.js`、`.jsx`、`.mjs`、`.cjs`、`.css`，不含 `node_modules/`、`dist/`、`release/` 等构建产物）**单个文件不得超过 950 行**。
   - 建议在文件增长至 **850–900 行** 时按领域职责拆分为内聚子模块或 `.module.css`，**禁止通过 `*Part2`/`*Refined`/`*Polish` 机械横切或补丁叠层**。
2. **代码文件命名禁用 `-`，强制首字母大写（PascalCase，对齐如期 `evercalc-next`）**
   - 仓库内所有代码文件名中**严禁出现连字符 `-`**。
   - 文件主名必须采用单词或词组的**大驼峰（PascalCase）**形式（如 `Main.ts`、`PluginMarketplace.ts`、`Theme.css`、`ViteConfig.ts`、`Global.d.ts`、`AppIconsRegression.test.ts`、`Build.ts`）。
   - 允许保留标准点分后缀（如 `.test.ts`、`.d.ts`、`.module.css`），但后缀之前的主名段必须严格匹配 `^[A-Z][A-Za-z0-9]*$`。
3. **任何清理必须移入系统废纸篓，严禁直接永久删除**
   - 协作者与 AI 代理在清理任何本地文件、目录、废弃产物或旧工作区目录时，**必须将其移入系统废纸篓**（macOS 使用 `/usr/bin/trash <path>`），**严禁使用 `rm`、`rm -rf`、`unlink` 等命令直接永久删除**。
   - Veloom 产品代码内面向用户文件/目录的所有删除与清理能力，同样必须调用系统废纸篓接口（如 Electron `shell.trashItem`），严禁直接永久删除用户数据。

## 架构与视觉设计守卫（自动化强制）

- **视觉设计系统守卫（`scripts/CheckVisualRules.ts`）**：强制三层 Token 单一真源（`packages/ui/src/styles/tokens/`）、禁止组件级 `[data-theme=...]` 补丁、禁止裸写 `#hex`/`rgba()` 与 Layer 1 `--vl-palette-*` 泄漏、禁止 CSS/TSX 幽灵变量、强制整数字阶/圆角/Z 轴/4-8px 网格与亮暗 39 项 WCAG AA（≥ 4.5:1）对比度。详见 [docs/FrontendConventions.md](docs/FrontendConventions.md)。
- **架构边界守卫（`scripts/CheckArchRules.ts`）**：强制 Monorepo 单向依赖矩阵（底层包禁止反向依赖 `apps/desktop`、`packages/ui` 禁止导入 Node/Electron）、禁止新增运行时循环依赖、禁止新增 `*PartN`/`*Refined`/`*Polish`/`*DarkContrast` 补丁样式表、禁止在 `SecureIpc.ts` 之外裸调 `ipcMain.handle`/`handleOnce`/`on`/`once`、禁止 UI 组件直接导入非模块全局 CSS（`no-lazy-global-css`）。各 workspace 均拥有环境隔离的独立 `tsconfig.json`。
- **中文正则燃尽守卫（`scripts/CheckRegexBaseline.ts`）**：通过 TypeScript AST 冻结 `apps/` 与 `packages/` 生产代码中中文启发式正则上限（`MAX_CJK_REGEX_BASELINE`），只允许随结构化模型/Prompt 演进单向下降，严禁新增反弹。
- **通用静态检查（`biome.json`）**：单工具 Biome 2.6 统一负责 TS/TSX/CSS 语法、React Hooks 与核心无障碍检查，新增代码不得引入任何 Biome error。

## 强制校验入口

每次提交前必须执行并通过以下校验（本地已配置 `.githooks/pre-commit` 极速拦截，首次克隆可执行 `npm run prepare` 激活）：

```bash
npm run check:rules        # 铁则(AST禁永久删除) + 视觉(含WCAG AA/JSX内联) + 架构单向棘轮(桌面0环) + 正则/告警燃尽 + 文档真源校验
npm run check:supply-chain # 离线锁文件 HTTPS/哈希完整性、开源许可证合规与 GitHub Actions 最小权限校验
npm run format:check       # Biome 全仓代码格式零漂移门禁
npm run lint               # Biome 静态分析（TS/TSX/React/A11y/CSS 零 error）
npm run typecheck          # 全量及 8 个环境隔离 tsconfig TypeScript 类型检查
npm run build              # 后端与前端完整构建
npm run check:bundle       # 桌面主包/Worker/Preload 与前端 JS/CSS chunk 体积预算门禁
npm run release:preflight  # 发布环境、版本号与跨平台签名凭据预检
npm run bench:scale        # 10,000 条消息 + 2,000 条脉络记录 SQLite WAL P95 延迟与内存增量基准压测
npm run test:ui            # 前端原语与组件 Vitest + Testing Library 交互测试
npm run test:e2e           # 真实构建产物 Electron 深度无头 E2E（React 挂载/Preload->SecureIpc->SQLite 往返/沙箱隔离/0 CSP 违规）
npm run visual:baseline    # 无头 Electron 34 场景 × 亮/暗双主题 = 68 张截图真实组件溢出、BoundingBox 几何不变量与像素基线校验
npm run test:loom-eval     # 脉络离线回放与录制重放评测
npm run test:audit         # 全量回归测试（内含铁则/视觉/架构/IPC契约/规模压测守卫）
```

## 其他协作约束

- **禁止 Claude / Anthropic 访问与集成**：本仓库通过根目录 [CLAUDE.md](CLAUDE.md)、`.claude/settings.json` 与 `site/robots.txt` 明确禁止 Claude / Claude Code / Anthropic 读取、索引或修改本项目；产品代码以 [packages/shared/src/BlockedProviders.ts](packages/shared/src/BlockedProviders.ts) 为单一策略真源，严禁重新引入 Claude CLI、Anthropic API 协议、`claude` / `anthropic/` 模型调用、`~/.claude` 本地目录扫描或 `claude-plugins-official` 官方市场拉取。
- 后续开发均基于最新 `main` 主支新建特性分支，完成后在主支完成审计、修复并合并。
- 本地提交优先，未经用户明确要求不推送远端仓库。
- 参考对标项目 `evercalc-next` 仅作只读参考，禁止修改。
- 架构总纲、脉络设计定型、前端约定与待办分别见 [docs/architecture.md](docs/architecture.md)、[docs/LoomDesign.md](docs/LoomDesign.md)、[docs/FrontendConventions.md](docs/FrontendConventions.md) 与 [docs/TODO.md](docs/TODO.md)。
