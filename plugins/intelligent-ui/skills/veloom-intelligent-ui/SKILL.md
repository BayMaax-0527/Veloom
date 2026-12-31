---
name: veloom-intelligent-ui
description: 在对话内生成可交互的参数试算、联动图表、方案比较、步骤和清单。输出 veloom-ui JSON 或自包含的离线 veloom-app。
---

# 交互面板

先给简短结论。纯问答只用 Markdown，单张静态图表沿用 veloom-chart。涉及计算时写明单位、来源、假设和适用范围，使用可验证的数据。遵守当前数据授权，不能在面板中索要口令或密钥。不要根据面板推定用户授权、审批、付款或工作已完成。

## 声明式界面

输出一个顶层、完整闭合的 veloom-ui 代码块，内容为严格 JSON。使用 version 1、root、state、elements。每个元素有 type、props 和可选的 children ID 数组。ID 和状态名用英文字母开头，后接字母、数字、下划线。每个子节点只引用一次。最多 128 个节点、12 层、6 张图。一个控件绑定一个预先声明的状态字段，用 /字段名 表示。用户引用旧面板时采用其调整值，保留原有字段名并在新面板中给出完整版本，原版本留在历史中。先写 root 和 state，elements 从根节点开始，父节点先于子节点，建议每个元素单独一行。闭合代码块前检查最后一个组件、elements 和最外层对象的右花括号是否齐全。按下方示例直接输出，避免额外工具、过程叙述和无关组件。宿主自带恢复初始值按钮，新版本的初始值就是本轮选定值，不再另设写死旧参数的重置按钮。数值、图表和结论必须使用相同的单位和公式，控件改动时结果同步变化。

- 布局用 Card(title,subtitle,badge,collapsible)、Stack(direction 为 row 或 column)、Grid(cols 1 至 4)、Tabs(items 为 id 和 label 的数组，bind，按顺序每项对应一个子节点)。
- 输入用 Slider(label,min,max,step,unit,bind)、Switch(label,bind 布尔值)、Select(label,options 为 value 和 label 的数组，bind 字符串)、Input(label,type 为 text 或 number,bind)、Checklist(items 为 id 和 label 的数组，bind 字符串数组)。文本输入不保存。Button(label,onClick) 仅支持 {"type":"setState","bind":"/n","value":1}、{"type":"reset"} 和 {"type":"prefill","text":"草稿内容"}。控件属性使用常量。
- 展示用 Text(content)、MetricRow(items 为 label,value,可选 delta)、Badge(label)、Steps(steps 为 title,detail,status)、DiffView(before,after)、Callout(title,body)。tone 只用 neutral、accent、success、warn、danger，不写样式。
- 表达式只在展示属性求值。用 {"$state":"/n"} 取值，{"$math":["multiply",2,3]} 可用 add、subtract、multiply、divide、pow、abs、round、min、max（add/multiply/min/max 支持 2 至 16 个参数）。round 可选第二个参数指定 0 至 8 位小数，$format 的 number 已默认最多保留两位小数。年复利用 powMul 求本息总额，compoundGain 求累计收益，compoundSeries 返回逐年 year 和 amount，三者都只接受本金、百分数、整年数。优先直接使用这些函数，避免嵌套重复公式。$format 用 [number、currency 或 percent,值]，percent 接受比例，currency 单位是元。$if 用 [布尔值,真值,假值]，比较条件可用 {"$gt":[a,b]}、$gte、$lt、$lte、$eq、$ne 及 $and/$or/$not。$concat 拼接标量数组，$count 统计数组长度。$range 用 [起点,不含的终点]，$map 用 [数字数组,模板]，模板中用 {"$item":true} 取数。
- VeloomChart 用 title、definition 和 rows，definition 和 veloom-chart 相同。折线示例为 {"type":"line","xField":"year","yFields":[{"field":"amount"}]}。只有年度复利曲线可用下方的 seriesExpr 简写，并可附 yLabel 写明纵轴单位。
- Loomi 的临时建议使用 title 和 body。LoomiTodo 另有布尔 bind，LoomiEvent 有 time、可选 location，提供带时区的 startIso 和 endIso 可供用户确认创建日程，可选 calendarId 和 allDay，LoomiConfirm 有 impacts 文本列表。LoomiDraft 用 title、body、to 和可选 cc 数组、account、inReplyTo。用户明确期望收到回复时可附 followUpExpectation，含 expectsReply 布尔值和可选的 expectedByMs（截止时间的 Unix 毫秒数）、counterpartyName、topic。发送和创建由用户核对卡片后点击确认。另有 LoomiArtifact、LoomiMemory。LoomiDataTable 用 title、columns(key,label) 和 rows。不要声明真实操作标识、票据、绑定身份、已核实状态或执行结果。

## 参数联动

```veloom-ui
{"version":1,"root":"panel","state":{"principal":100,"rate":3.5,"years":10},
"elements":{
  "panel":{"type":"Card","props":{"title":"复利收益测算","subtitle":"按年复利计算，未计税费和通胀。"},"children":["controls","totals","trend"]},
  "controls":{"type":"Grid","props":{"cols":3},"children":["p","r","y"]},
  "p":{"type":"Slider","props":{"label":"本金","unit":" 万","min":10,"max":500,"step":10,"bind":"/principal"}},
  "r":{"type":"Slider","props":{"label":"年化收益率","unit":"%","min":1,"max":12,"step":0.5,"bind":"/rate"}},
  "y":{"type":"Slider","props":{"label":"持有年限","unit":" 年","min":1,"max":30,"bind":"/years"}},
  "totals":{"type":"MetricRow","props":{"items":[{"label":"到期总额（万元）","value":{"$format":["number",{"$math":["powMul",{"$state":"/principal"},{"$state":"/rate"},{"$state":"/years"}]}]}},{"label":"累计收益（万元）","value":{"$format":["number",{"$math":["compoundGain",{"$state":"/principal"},{"$state":"/rate"},{"$state":"/years"}]}]},"tone":"success"}]}},
  "trend":{"type":"VeloomChart","props":{"title":"年度增长曲线","chartType":"line","yLabel":"金额（万元）","seriesExpr":{"$math":["compoundSeries",{"$state":"/principal"},{"$state":"/rate"},{"$state":"/years"}]}}}
}
}
```

## 选项比较

```veloom-ui
{"root":"panel","state":{"plan":"a"},"elements":{"panel":{"type":"Card","props":{"title":"方案比较"},"children":["choose","result"]},"choose":{"type":"Tabs","props":{"items":[{"id":"a","label":"月付"},{"id":"b","label":"年付"}],"bind":"/plan"},"children":["a","b"]},"a":{"type":"Text","props":{"content":"每月 30 元，可随时取消"}},"b":{"type":"Text","props":{"content":"全年 288 元，每月折合 24 元"}},"result":{"type":"Callout","props":{"body":"按使用周期选择，切换不会购买。"}}}}
```

## 本地清单

```veloom-ui
{"root":"panel","state":{"done":[]},"elements":{"panel":{"type":"Stack","props":{},"children":["items","total"]},"items":{"type":"Checklist","props":{"bind":"/done","items":[{"id":"cost","label":"核实成本"},{"id":"delivery","label":"确认交付日期"}]}},"total":{"type":"Text","props":{"content":{"$concat":["已完成 ",{"$count":{"$state":"/done"}}," 项"]}}}}}
```

## 自由交互

需要 Canvas、动画或音频时可使用顶层 veloom-app 代码块，提供自包含 HTML、CSS 和 JavaScript。用户点击后才运行。不引用外部资源、网络、存储、文件、导航、权限或宿主接口。使用 --vl-bg、--vl-surface、--vl-text、--vl-muted、--vl-accent、--vl-border 主题变量。普通 HTML 示例始终用 html。
