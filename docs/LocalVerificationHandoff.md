# 本机实机补充验证与交接清单（Local Verification Handoff）

> **用途**：本文件汇总在远程 Linux 沙箱中无法真实执行的**真机 / macOS 原生 API / 真账号实网 / 真实 OAuth 与第三方 CLI**验收项，供用户本地 macOS 上的 Antigravity 逐项接续补测、核对并留存证据。
> **关联文档**：[桌面体验升级路线图](DesktopExperienceRoadmap.md) · [开发待办](TODO.md) · [架构与安全总纲](architecture.md)

---

## 0. 通用前置与自动化复跑（在本地 macOS 终端执行）

在本地 macOS 检出最新 `main` 后，先执行一轮本地全量守卫（包含 macOS 上不再跳过的 Darwin 专属用例）：

```bash
npm run check:rules
npm run check:supply-chain
npm run format:check
npm run lint
npm run typecheck
npm run build
npm run check:bundle
npm run release:preflight
node --import tsx scripts/PackageRelease.ts --dry-run
npm run bench:scale
npm run test:ui
npm run test:e2e
npm run visual:baseline
npm run test:surface
npm run test:loom-eval
npm run test:audit
```

### 本地 macOS 实机自动化验收与全案审计记录

- [x] **本地 macOS（arm64）全量 16 项门禁与 Darwin 专属用例复跑通过**（零跳过）：
  - 静态与构建门禁：`check:rules`（铁则 / 视觉含 45 项 WCAG AA 与 JSX 内联审计 / 架构单向依赖 / 正则基线 / Biome 告警基线 / 文档真源同步）、`check:supply-chain`、`format:check`、`lint`、`typecheck`（8 个环境隔离 tsconfig）、`build`、`check:bundle`、`release:preflight`、`PackageRelease.ts --dry-run`（已验证 macOS `Info.plist` 隐私说明键与 entitlements）、`bench:scale` 全绿；
  - 自动化测试门禁：`test:ui`（32 文件 / 226 项）、`test:e2e`（真实 Electron 无头打包产物、0 CSP 违规、SQLite IPC 往返）、`visual:baseline`（亮/暗 15 场景共 30 张截图 + 114 项几何/溢出断言，含 `onboarding_step1/2/3_en`、`settings_general_en`、`shell_chat_en` 英文界面逐张视觉核验无截断、无残留中文）、`test:surface`、`test:loom-eval`、`test:audit`（1711 / 1711 通过，含 macOS 原生 `B3-01` JXA 桥接与 `B2-04` 真实 macOS EventKit 只读预检，0 跳过）。
- [x] **全方案端到端审计与集中修复已完成**（覆盖 Phase 2 联网搜索与分支重答、Phase 3 Gmail/M365 OAuth / 多群 CLI 隔离 / 日历与 `.ics`、Phase 4 敏感附件/RFC 5322/CLI 外发信任与诚实回执/macOS 日历写入、独立项 `B3-01` macOS 外部划词与 `B4-03` 中英双语完整任务路径及排版）。
- 以下第 1–5 节保留为**真账号 / 真 API 密钥 / 真机交互式 GUI 人工抽检清单**（需使用用户本机真实第三方账号、密钥、macOS 辅助功能/日历系统授权弹窗及真实桌面软件打开核对）。

---

## 1. 第一阶段（找回、追问、导出、模板）实机抽检

- [ ] **B4-02 导出文件实机打开核对**：在 macOS 上通过「导出本轮 / 导出简报」分别导出 `.md`、`.docx`、`.pdf` 到本地目录：
  - 将整个 Markdown 导出目录（含随文图片子目录）移动到另一目录，在本地 Markdown 阅读器打开确认图片与表格完好；
  - 用 Microsoft Word / Apple Pages 打开 `.docx`，确认中文排版、金额对齐、长表与 2x 图表无乱码/截断；
  - 用 macOS 预览（Preview）打开 `.pdf`，确认长表跨页、页眉标题与图表清晰度。
- [ ] **B3-04 中文输入法（IME）合成态实机核对**：使用 macOS 简体拼音输入法在常规对话、Loomi 主窗、Loomi 小窗输入 `/zhoubao` 拼音候选期间按 `Enter`，确认先完成选字而不提前触发模板展开，再按 `Enter` 展开并定位到首个待填槽位。

---

## 2. 第二阶段（联网搜索与换模型重答）真密钥实网抽检

按 [DesktopExperienceRoadmap.md](DesktopExperienceRoadmap.md) §8.2，在本地使用用户自有 API Key 抽检（自动化层已覆盖协议回放、SSRF/代理重定向拦截与组件交互）：

- [ ] **OpenAI Responses / Chat Search**：配置真实 OpenAI Key，开启「本轮允许搜索」，验证 `/responses` `web_search` 与 Chat Search `url_citation` 引用跳转及美元计费入账；关闭搜索确认零搜索调用。
- [ ] **Gemini `googleSearch`**：配置真实 Gemini Key，开启搜索后验证 `groundingMetadata` 引用展示与 Google Search Suggestions 芯片渲染（刷新/重启后不落盘）。
- [ ] **Perplexity `sonar`**：配置真实 Perplexity Key，验证开启与关闭（`disable_search: true`）两种状态下是否分别返回/屏蔽联网引用。
- [ ] **宿主搜索服务（Brave / Tavily / Exa / SearXNG / DuckDuckGo 免密钥）**：在「设置 → 数据与环境 → 网络与环境」填入真实 Key 点击「测试搜索」，并在常规对话与 Loomi 中实测逐次确认 / 本会话允许 / 撤回许可。
- [ ] **B3-03 换模型分支重答实网抽检**：在同一问题下从模型 A 切换为模型 B「在新分支回答（推荐）」，确认双向跳转条、原分支保留与新分支首轮回答正常。

---

## 3. 第三阶段（Gmail/M365 OAuth、多群采集、macOS 日历读与 `.ics` 导出）实机验收

- [ ] **B2-01 Gmail OAuth 2.0 + PKCE 实机登录**：
  - 在「设置 → 扩展与连接 → 通用邮箱直连」选择 Gmail，填写或使用配置好的 Google Cloud Desktop OAuth Client ID（环境变量 `VELOOM_GOOGLE_MAIL_OAUTH_CLIENT_ID` 或表单高级栏），点击「用浏览器登录」；
  - 验证系统浏览器拉起、回调 `http://127.0.0.1:<port>/oauth/callback` 成功闭环、不询问应用密码、显示「已登录」与 `收件箱 / 已发箱 / 发件` 能力；
  - 在 Google 账号安全页撤销应用授权后，在 Veloom 触发读取/测试，确认状态变为「需重新登录」且停止重试，重新用浏览器登录后恢复同步且历史游标不丢。
- [ ] **B2-01 Microsoft 365 / Outlook OAuth 2.0 + PKCE 实机登录**：
  - 配置 Microsoft Entra Desktop Client ID（`VELOOM_MICROSOFT_MAIL_OAUTH_CLIENT_ID` 或高级栏），点击「用浏览器登录」验证 IMAP XOAUTH2 + SMTP 587 STARTTLS；
  - 若测试租户禁用了 `SMTP AUTH`（返回 `535 5.7.139`），确认账号显示「已登录（仅只读）」且不影响收发箱整理与测试连接通过。
- [ ] **B2-03 多群只读采集实机核对（钉钉 `dws` / 飞书 `lark-cli` / 企微 `wecom-cli`）**：
  - 本机安装并登录对应官方 CLI，在插件详情页点击「拉取群列表」，核实分页、同名群组织/ID 消歧、个人/机器人身份标签及 10 群上限；
  - 在「Loomi → 视野」仅勾选其中 1–2 个群，确认未勾选群不被采集；切换 CLI 账号后确认候选列表自动清空且不会串读另一账号的群。
- [ ] **B2-04 macOS EventKit 日历读取与 `.ics` 导出实机核对**：
  - 在 macOS「设置 → 扩展与连接 → 日历与会议上下文」选择「macOS 系统『日历』应用」：
    - 未授权日历权限时确认仅显示系统设置引导且后台不弹窗索权；
    - 授权后点击「刷新列表」，确认按 iCloud / Exchange / 本机账号分组展示并区分「可写 / 只读」；
    - 绑定一个日历后，在 Apple 日历 App 中将该日历**重命名**，回到 Veloom 点击「测试读取」，确认依赖 `calendarIdentifier` 仍可正常读取且去重/清除范围不漂移；
  - 在 Loomi 日程卡与右栏日程详情分别点击「导出 .ics」，双击导出的 `.ics` 文件用 Apple Calendar 与 Outlook 导入，确认中文标题/地点/备注、时区/跨天全天日程无偏移，且默认不猜测参会人邮箱。

---

## 4. 第四阶段（邮件显式抄送与附件、飞书/企微群发与任务、macOS 日历写入）实机验收

- [ ] **B2-02 真实邮箱显式抄送（Cc）与空间附件发送实测**：
  - 在 Loomi 回信草稿编辑器中手动添加 1–2 个测试抄送邮箱，勾选 1 个已授权空间 `.xlsx` 文件（≤ 512 KiB），核对确认页清晰列出主收件人、全部抄送人、附件名、体积与 SHA-256 摘要（且无密送入口）；
  - 确认发送后在发件箱（Sent）与收件箱核对：收件人与抄送人均收到同一封带完整 `.xlsx` 附件的邮件，回执状态由「已受理」核验为「已核验」；
  - 边界核对：在界面尝试勾选超出 4 个文件或合计 > 512 KiB 的空间文件，确认界面立即提示 512 KiB 回执可核验上限并阻止加入（注：当前版本保持已验证的 512 KiB 回执核验上限；如后续扩展 20 MB 真实邮局直发，须另在真实 Gmail / M365 / 企业邮局测试服务端拒收与已发箱回执策略）。
- [ ] **B2-03 飞书 / 企微群发与飞书创建任务实测（隔离测试群）**：
  - 在已登录真实 `lark-cli` 的隔离测试群中，通过原生确认窗分别执行「发送飞书群消息」与「创建飞书任务」（核对标题、负责人、截止时间与任务清单），确认结果停留在「已受理，待核验」而不虚报「已核验」，且在飞书客户端内可见实际消息与任务；
  - 在已登录真实 `wecom-cli` 的隔离测试群中执行「发送企业微信群消息」，验证受控确认与回执记录。
- [ ] **B2-04 macOS EventKit 日历直接写入实机核对（隔离测试日历）**：
  - 在 Apple「日历」新建一个专用测试可写日历（如「Veloom 测试」），在 Veloom 中刷新绑定并在「Loomi → 视野」设为可读详情（非仅忙闲）；
  - 在 Loomi 日程详情中点击「写入系统日历」，核对审阅页与系统原生确认窗显示目标账号、目标日历、起止时间、时区、冲突提示与「仅创建本人日程，不发送参会邀请；若开启云端同步将同步至云端」说明；
  - 确认写入后，打开 Apple 日历确认：该事件精准落入目标测试日历、标题/起止时间/时区/地点准确、**无任何参会人/未发送外部邀请**，且 Veloom 回执经 EventKit 回读升格为「已核验」；
  - 尝试绑定只读订阅日历或系统设置撤回日历写入权限后触发写入，确认发送前被拦截且仍可随时点击「导出 .ics」兜底。

---

## 5. 独立事项实机验收（`B3-01`、`B3-05`、`B4-03`）

- [ ] **B3-01 macOS 全局快捷键外部划词实机验收**：
  - 在「设置 → Loomi → 运行与快捷方式」开启「`⌥Space` 唤起 Loomi 时带入当前外部划词（macOS 辅助功能）」并按指引在「系统设置 → 隐私与安全性 → 辅助功能」授予 Veloom 权限（确认未请求且未触发屏幕录制权限，也未在未授权时后台反复弹窗）。
  - **剪贴板零污染校验**：先在终端执行 `printf 'KEEP_CLIPBOARD_TOKEN' | pbcopy` 写入标记值；随后在 Safari / VS Code / Apple Notes 中划选一段含中英文与金额的文本，按下 `⌥Space` 唤起 Loomi 小窗：
    - 确认顶部出现「来自 Safari / Code / Notes 的选区」临时卡片并正确显示字数与折叠预览；
    - 执行 `pbpaste`，确认剪贴板内容仍严格为 `KEEP_CLIPBOARD_TOKEN`（零模拟 `⌘C` / 零读写剪贴板）。
  - **安全与敏感排除校验**：
    - 在浏览器密码框（`AXSecureTextField`）或终端开启 Secure Keyboard Entry 时按 `⌥Space`，确认小窗干净打开、**不带入**任何文字；
    - 在 1Password / Bitwarden / 钥匙串访问（Keychain Access）/ Apple 密码（Passwords）/ 系统设置 / 支付宝 / 已配置 `always_deny` 的应用内划词后按 `⌥Space`，确认全部跳过且不显示卡片；
    - 在 Veloom 主窗口内部划词后按 `⌥Space`，确认不自我回采。
  - **生命周期与零泄露校验**：
    - 验证关闭小窗、`Esc`、非置顶失焦隐藏、切换项目、在设置中关闭总开关后，临时卡片立即清空且不残留；
    - 验证连续快速按下 `⌥Space` 开关时，无延迟到达的旧选区闪回；置顶状态（Pin）及点开本地文件选择器返回后，当前选区卡片保持稳定；
    - 在小窗未点击发送/存为记录/建待办前，核对 `localStorage`、收集箱、脉络数据库与运行日志中均**不包含**外部选区明文，且无任何联网请求发出。
- [ ] **B3-05 交互面板参数延续实机抽检**：
  - 在常规对话与 Loomi 中分别渲染带控件的 `veloom-ui` / `veloom-app` 交互面板，修改参数后直接追问，确认输入栏上方显示已勾选面板参数引用条、超 2 面板时提示省略说明、关闭勾选后不自动回填，且连续快速追问（排队发送）时各轮参数快照互不串扰。
- [ ] **B4-03 中英双语完整任务路径与视觉实机抽检**：
  - **首次引导与动态切换**：分别在英文系统与中文系统上启动全新配置，确认首次默认跟随系统（老配置文件升级保留中文）；在首次引导顶栏及「设置 → 常规 → 界面语言」实时切换 `跟随系统 / 简体中文 / English`：
    - 确认在常规对话/Loomi 已输入未发送草稿、且存在待确认权限卡时切换语言，**不刷新页面、不丢失未发送草稿、不清空待审批项**；
    - 确认主窗口与 Loomi 小窗实时同步语言、`document.documentElement.lang` 同步更新。
  - **系统级原生文案核对（macOS 菜单栏托盘 & 原生确认窗）**：
    - 切到 `English` 后，点开 macOS 顶部菜单栏托盘菜单，确认待跟进汇总、暂停/恢复自动整理、立即运行、打开主窗口、退出等条目均为英文；切回 `简体中文` 立即恢复中文；
    - 在 `English` 态触发一次邮件/日历/插件受控交付审阅，核对 macOS 系统原生确认弹窗标题、字段（`From` / `To` / `Cc` / `Attachment` / `Target calendar`）与按钮均为清晰英文。
  - **英文长文本排版与无障碍抽检**：
    - 在浅色/深色双主题、窄窗口与不同系统缩放下完整走通「Onboarding → 设置搜索（搜 `language`/`proxy`）→ 权限拒绝一次 → 搜索与导出」路径，确认无残留中文、无按钮截断或水平溢出，并抽查 VoiceOver 朗读关键控件标签。

