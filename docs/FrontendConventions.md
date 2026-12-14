# Veloom 前端工程与视觉设计系统约定

本文件面向所有协作者与 AI 代理，记录 `packages/ui` 的强制设计系统契约与渐进工程规范，与 [AGENTS.md](../AGENTS.md) 共同构成前端开发基线。

## 1. 三层 Token 架构（单一真源）

所有视觉变量必须统一归口于 `packages/ui/src/styles/tokens/`：

- **Layer 1（原语与标尺）**：`TokenPrimitives.css` — 原始色板 `--vl-palette-*`、4/8px 间距 `--vl-space-*`、圆角 `--vl-radius-*`、整数字阶 `--vl-text-*`（联动 `--vl-font-scale`）、字重 `--vl-weight-*`、Z 轴分层 `--vl-z-*`、动效 `--vl-ease`/`--vl-duration-*`。
- **Layer 2/3（语义与组件 Token）**：`TokenSemanticLight.css`（亮色）与 `TokenSemanticDark.css`（暗色）。

**强制红线（由 `scripts/CheckVisualRules.ts` 自动拦截）**：

1. **禁止组件级暗色补丁**：组件 CSS 中严禁出现 `[data-theme=...]` 选择器；亮/暗差异必须通过语义 Token 表达。
2. **禁止裸写颜色与原语泄漏**：组件 CSS 中禁止裸写 `#hex`、`rgb()`/`rgba()`/`hsl()` 色值，也禁止直接引用 `--vl-palette-*` 原语色值（必须走 `--vl-bg`、`--vl-ink`、`--vl-accent`、`--vl-on-accent`、`--vl-danger-border` 等语义 Token 或 `color-mix()`）。
3. **禁止幽灵变量**：CSS 与 `.tsx` 内联样式中的任何 `var(--*)` 必须有明确定义；优先使用去颜色化语义变量（`--vl-accent*`），禁止新增 `--vl-accent-blue*` / `--shadow-sm` 等旧别名。
4. **严格标尺与对比度**：
   - 字号必须走 `--vl-text-*`（支持 `--vl-font-scale` 缩放）；字重仅允许 `400 / 500 / 600`；
   - 圆角必须走 `--vl-radius-*`（或 `0` / `50%`）；Z 轴必须走 `--vl-z-*`（或 `0` / `-1` / `auto`）；
   - 间距遵循 4/8px 网格（`≤ 18px` 允许 2px 偶步长，`> 19px` 须为 4px 倍数）；
   - 亮/暗所有关键前景/背景配对均须达到 WCAG AA **≥ 4.5:1**。

## 2. CSS 级联分层与模块化约束

- `packages/ui/src/styles/Theme.css` 顶层锁定 6 个级联层：`@layer tokens, base, vendor, components, themes, overrides;`。
- 第三方样式（MDXEditor、xterm、xyflow）必须经 `styles/vendor/Vendor*.css` 隔离至 `layer(vendor)`。
- **禁止新建补丁样式表**：`scripts/CheckArchRules.ts` 禁止新增任何 `*PartN.css`、`*Refined.css`、`*Polish.css`、`*DarkContrast.css` 补丁文件。
- **新组件样式隔离**：新增或重构的 UI 组件优先使用同目录 `ComponentName.module.css`（已获铁则 #2 `.module` 后缀放行），禁止在懒加载组件的全局样式中继续覆写 `.vl-segmented-tab`、`.vl-capsule-search`、`.vl-modal-pill-btn` 等共享类。

## 3. 组件与静态质量守卫

- 通用 TS/TSX/React Hooks/A11y/CSS 语法检查统一由根目录 `biome.json`（Biome 2.6）执行：提交前须保证 `npm run lint` 0 报错。
- `packages/ui/tsconfig.json` 为严格纯 DOM 环境（禁用 Node 类型），`CheckArchRules.ts` 同时禁止渲染层导入 `node:*` 或 `electron` 运行时模块。
- 新增跨包引用优先使用 `@veloom/shared/*` 等包别名，避免继续扩散深层 `../../` 相对路径。
