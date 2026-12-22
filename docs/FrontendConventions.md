# Veloom 前端工程与视觉设计系统约定

本文件面向所有协作者与 AI 代理，记录 `packages/ui` 的强制设计系统契约与渐进工程规范，与 [AGENTS.md](../AGENTS.md) 共同构成前端开发基线。

## 1. 三层 Token 架构（单一真源）

所有视觉变量必须统一归口于 `packages/ui/src/styles/tokens/`：

- **Layer 1（原语与标尺）**：`TokenPrimitives.css` — 原始色板 `--vl-palette-*`、4/8px 间距 `--vl-space-*`、圆角 `--vl-radius-*`、整数字阶 `--vl-text-*`（联动 `--vl-font-scale`）、字重 `--vl-weight-*`、Z 轴分层 `--vl-z-*`、动效 `--vl-ease`/`--vl-duration-*`。
- **Layer 2/3（语义与组件 Token）**：`TokenSemanticLight.css`（亮色）与 `TokenSemanticDark.css`（暗色）。

**强制红线（由 `scripts/CheckVisualRules.ts` 自动拦截）**：

1. **禁止组件级暗色补丁**：组件 CSS 中严禁出现 `[data-theme=...]` 选择器；亮/暗差异必须通过语义 Token 表达。
2. **禁止裸写颜色与原语泄漏**：组件 CSS 中禁止裸写 `#hex`、`rgb()`/`rgba()`/`hsl()` 色值，也禁止直接引用 `--vl-palette-*` 原语色值（必须走 `--vl-bg`、`--vl-ink`、`--vl-accent`、`--vl-on-accent`、`--vl-danger-border` 等语义 Token 或 `color-mix()`）。
3. **禁止幽灵变量、语义错配与旧别名扩散**：
   - CSS 与 `.tsx` 内联样式中的任何 `var(--*)` 必须有明确定义；
   - 禁止 CSS 属性与 Token 语义错配（例如 `color` 误用 `--vl-bg`/`--vl-surface`，`background` 误用字号/圆角 token，`border-radius` 误用非圆角 token）；
   - 禁止新增 `--vl-accent-blue*`、`--shadow-sm/md` 或非 `--vl-*` 遗留别名（`--primary-bg`、`--primary-fg`、`--danger`、`--bg-surface`、`--ink`、`--border` 等，须统一使用 `--vl-*` 规范语义变量）；
   - JSX `className` 中的全局 `vl-*` 类名必须在全局样式中有明确定义（禁止引用幽灵类名）。
4. **严格标尺与对比度**：
   - 字号必须走 `--vl-text-*`（支持 `--vl-font-scale` 缩放）；字重仅允许 `400 / 500 / 600`；
   - 圆角必须走 `--vl-radius-*`（或 `0` / `50%`）；Z 轴必须走 `--vl-z-*`（或 `0` / `-1` / `auto`）；
   - 间距遵循 4/8px 网格（`≤ 18px` 允许 2px 偶步长，`> 19px` 须为 4px 倍数）；
   - 亮/暗所有关键前景/背景配对均须达到 WCAG AA **≥ 4.5:1**。

### 首选语义 Token 速查表（Canonical Token Cheat Sheet）

新增或重构组件时，每类用途优先选用下表中的唯一推荐 Token，不再凭猜测混用同义历史变量：

| 类别 | 首选 Token | 适用场景 | 禁止/弃用写法 |
| --- | --- | --- | --- |
| 页面与表面 | `--vl-bg` / `--vl-side` / `--vl-surface` / `--vl-subtle` / `--vl-card-fill` | 主画布 / 侧栏 / 卡片浮层 / 次级底块 / 轻底块 | `--bg-canvas`、`--bg-surface`、`--bg-subtle` |
| 文字与图标 | `--vl-ink` / `--vl-ink-2` / `--vl-muted` / `--vl-caption` / `--vl-icon` | 主文案 / 次级正文 / 辅助说明 / 弱提示 / 图标 | `--ink`、`--ink-2`、`--ink-3`、`--icon` |
| 边框 | `--vl-border-l1` / `--vl-border-l2` / `--vl-border` / `--vl-border-strong` | 极细分割 / 卡片描边 / 控件描边 / 聚焦与强调边框 | `--border`、`--border-strong` |
| 主按钮与强调色 | `--vl-primary-bg` / `--vl-primary-fg` / `--vl-accent` / `--vl-accent-soft` / `--vl-on-accent` | 黑白主按钮 / 品牌强调色 / 浅底高亮 / 反白文字 | `--primary-bg`、`--primary-fg`、`--vl-accent-blue*`、`--running-blue` |
| 状态色 | `--vl-success-ink` / `--vl-success-soft` / `--vl-warning-ink` / `--vl-warn-soft` / `--vl-danger` / `--vl-danger-soft` | 成功 / 告警 / 危险前景色与浅底色 | `--status-ready`、`--danger`、`--danger-soft` |
| 交互反馈 | `--vl-hover` / `--vl-selected` / `--vl-focus-ring` | 悬停底色 / 选中态 / 键盘焦点描边 | `--bg-hover`、`--bg-selected` |
| 几何标尺 | `--vl-space-*`、`--vl-radius-sm/md/lg/panel/pill`、`--vl-text-2xs..lg`、`--vl-control-sm/md/lg`、`--vl-z-*` | 4/8px 网格间距、圆角、整数字阶、控件高度、层级 | 裸写像素字号/圆角/z-index、`--shadow-sm/md` |

## 2. CSS 级联分层与模块化约束

- `packages/ui/src/styles/Theme.css` 顶层锁定 6 个级联层：`@layer tokens, base, vendor, components, themes, overrides;`。
- 第三方样式（MDXEditor、xterm、xyflow）必须经 `styles/vendor/Vendor*.css` 隔离至 `layer(vendor)`。
- **禁止新建补丁样式表**：`scripts/CheckArchRules.ts` 禁止新增任何 `*PartN.css`、`*Refined.css`、`*Polish.css`、`*DarkContrast.css` 补丁文件。
- **禁止懒加载全局 CSS（`no-lazy-global-css`）**：所有历史全局组件样式统一经 `packages/ui/src/styles/ComponentStyles.css` 按固定顺序加载；除 `Main.tsx` 与 `styles/vendor/*.css` 外，任何组件 `.tsx` 禁止直接导入非模块 `.css`。新增或重构的 UI 组件必须使用同目录 `ComponentName.module.css`（已获铁则 #2 `.module` 后缀放行）。

## 3. 原语组件库、国际化契约、Bridge 抽象与测试回归

- **原语组件优先**：`packages/ui/src/primitives/` 提供基础与桌面组合原语（`Button`、`Switch`、`Dialog`、`Tabs`、`Input`/`SearchInput`、`Select`、`SettingSection`/`SettingRow`、`Card`、`Popover`、`Badge`、`Icon`），全部纯消费 Layer 2 语义 Token 并内置键盘、防挤压布局与 ARIA 无障碍支持。新页面与重构面板应优先复用原语组件，不再手写裸 `<select className="text-input">` 或散装设置行。
- **全量国际化门禁（`scripts/CheckI18nCoverage.ts`）**：所有用户可见 UI 文案必须归口于分域词典 `packages/shared/src/i18n/{zh,en}/*.ts`（由 `ZhCn.ts`/`EnUs.ts` 聚合导出并执行编译期占位符对齐校验），组件内通过 `useT()` / `t()` 渲染；`CheckI18nCoverage.ts` 已纳入 `npm run check:rules`，按 AST 单向棘轮拦截 `packages/ui/src/` 新增硬编码中文。
- **统一组合胶囊滑动动效**：`GlobalCapsuleGlide.tsx` + `ThemeCapsuleGlide.css` 已作为全局基建接入 `Main.tsx`（含主窗口与速记浮窗）。任何组合胶囊只要使用 `.vl-segmented`、`.vl-loom-cfg-tabs`、`.vl-onboarding-steps`、`.vl-onboarding-segmented`、`.vl-domain-toggle`、`.vl-float-domain-toggle`、`.cmdk-mode-seg`、`primitives/Tabs` 或通用类 `.vl-capsule-glide` / `data-vl-capsule-glide="true"`，均会自动获得与空间/脉络顶部一致的平滑滑块切换动画（`280ms cubic-bezier(0.32, 0.72, 0, 1)`，兼容 `prefers-reduced-motion`），无需逐组件手写测量代码。
- **统一全宽展开/折叠行（Disclosure）**：卡片内展开/折叠区统一由 `ThemeDisclosure.css` 约束（`.vl-disclosure` / `.vl-settings-disclosure` / `.vl-light-disclosure` / `.vl-sched-inner-disclosure`），`<details>` 容器本身禁止设置水平 `padding`，水平内边距 `var(--vl-disclosure-px)` 统一落在 `> summary` 与展开体（`.vl-disclosure-body` 等）上，确保悬停/预选背景左右直接延伸到卡片两侧边线。
- **统一 Bridge 抽象**：优先通过 `packages/ui/src/services/VeloomClient.ts`（`useVeloomClient()` / `getVeloomClient()`）访问宿主 IPC，脱离 Electron 的单测与视觉基线统一使用 `createMockVeloomClient()` / `installMockVeloomClient()` 注入。
- **组件单测与真实渲染基线**：
  - `npm run test:ui`（`Vitest` + `React Testing Library` + `happy-dom`）：毫秒级验证原语与脱离 Electron 的业务组件交互；
  - `npm run visual:baseline`（无头 Electron）：针对亮/暗 18 个真实组件场景执行横向溢出、探针完整度、引导三步等高与可选 `--compare <dir>` 像素级 Diff 回归。
- 通用 TS/TSX/React Hooks/A11y/CSS 语法检查统一由根目录 `biome.json`（Biome 2.6）执行：提交前须保证 `npm run lint` 0 报错。
- `packages/ui/tsconfig.json` 为严格纯 DOM 环境（禁用 Node 类型），`CheckArchRules.ts` 同时禁止渲染层导入 `node:*` 或 `electron` 运行时模块。
- 新增跨包引用优先使用 `@veloom/shared/*` 等包别名，避免继续扩散深层 `../../` 相对路径。
