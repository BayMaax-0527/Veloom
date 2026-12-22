# 本机实机补充验证与交接清单（Local Verification Handoff）

> **用途**：本文件汇总在远程 Linux 沙箱中无法真实执行的**真机 / macOS 原生 API / 真账号实网 / 真实 OAuth 与第三方 CLI**验收项，供用户本地 macOS 上的 Antigravity 逐项接续补测、核对并留存证据。
> **关联文档**：[桌面体验升级路线图](DesktopExperienceRoadmap.md) · [开发待办](TODO.md) · [架构与安全总纲](architecture.md)

---

## 0. 通用前置与自动化复跑（在本地 macOS 终端执行）

在本地 macOS 检出最新 `main` 后，先执行一轮本地全量守卫（包含 macOS 上不再跳过的 43 项 Darwin 专属用例）：

```bash
npm run check:rules
npm run lint
npm run typecheck
npm run build
npm run test:ui
npm run test:e2e
npm run visual:baseline
npm run test:audit
```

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

## 4. 第四阶段与独立事项实机验收（随开发进度持续补充）

> 将在完成第四阶段（`B2-02` 邮件附件与显式抄送、`B2-03` 飞书/企微群发与任务、`B2-04` macOS 日历写入）及独立事项（`B3-01` macOS 外部划词、`B3-05` 核对、`B4-03` 中英双语视觉抽检）后补齐本节具体清单。
