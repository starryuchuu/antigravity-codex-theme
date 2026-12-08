<div align="center">

<h1>antigravity-codex-theme</h1>

<p><strong>Google Antigravity 的 Codex 昼夜主题、中文界面、模型额度、用量分析、活动视图与实时会话统计插件</strong></p>

<p>
  <a href="#快速安装">快速安装</a> ·
  <a href="#按需安装">按需安装</a> ·
  <a href="#功能详解">功能详解</a> ·
  <a href="#自定义与卸载">自定义与卸载</a> ·
  <a href="#致谢与协议">致谢与协议</a> ·
  <a href="#english-overview">English</a>
</p>

<p>
  不修改安装包，通过本地 CDP 实时注入，覆盖 42 个独立模块与 228 项单元测试。<br>
  支持 <code>--only</code> 按需安装、设置面板内一键热更新与 <code>user/</code> 个人配置热重载。
</p>

<p>
  <a href="https://github.com/nkjDSLcvanv/antigravity-codex-theme/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/nkjDSLcvanv/antigravity-codex-theme/ci.yml?branch=main&label=CI&labelColor=363636&logo=githubactions&logoColor=white" alt="CI"></a>
  <img src="https://img.shields.io/static/v1?label=Antigravity&message=2.30.x%20~%202.38.0%2B&color=2B7FFF&labelColor=363636" alt="Antigravity 2.30.x ~ 2.38.0+">
  <img src="https://img.shields.io/static/v1?label=Node.js&message=%3E%3D%2022.13.0&color=339933&labelColor=363636&logo=nodedotjs&logoColor=white" alt="Node.js >= 22.13.0">
  <img src="https://img.shields.io/static/v1?label=platform&message=macOS%20%C2%B7%20Windows%20%C2%B7%20Linux&color=4B5563&labelColor=363636" alt="macOS · Windows · Linux">
  <img src="https://img.shields.io/static/v1?label=version&message=v1.5.5&color=2B7FFF&labelColor=363636" alt="version v1.5.5">
  <a href="LICENSE"><img src="https://img.shields.io/static/v1?label=license&message=MIT&color=10B981&labelColor=363636" alt="MIT License"></a>
</p>

<p>
  <a href="#命令行安装"><img src="https://img.shields.io/static/v1?label=CLI%20INSTALL&message=v1.5.5&color=2B7FFF&style=for-the-badge&labelColor=181818&logo=gnubash&logoColor=white" alt="CLI Install"></a>
  <a href="#ai-一键安装"><img src="https://img.shields.io/static/v1?label=AI%20ONE-CLICK&message=SKILL.md&color=0D9488&style=for-the-badge&labelColor=181818&logo=googlegemini&logoColor=white" alt="AI One-Click Install"></a>
  <a href="#按需安装"><img src="https://img.shields.io/static/v1?label=SELECTIVE%20INSTALL&message=--only&color=6366F1&style=for-the-badge&labelColor=181818&logo=codesandbox&logoColor=white" alt="Selective Install"></a>
</p>

</div>

https://github.com/user-attachments/assets/0d52e37f-f599-410b-8b21-d03185572e04

![Codex 浅色与深色模式对比（含侧栏模型额度）](assets/light-dark-themes.png)

| 模块 | 核心能力 | 默认状态 |
| :--- | :--- | :--- |
| **Codex 昼夜主题与自定义字体** | 纯白（`codex-pure-white`）/ 炭灰（`codex-dark`）自动随外观切换；本地扫描系统字体，支持全局或 UI / 对话 / 代码分区设置 | 默认开启 |
| **模型额度（面板 + 侧栏）** | 展示 `5h` / `7d` 剩余额度与重置时间（周限额用完时保留暂停态 `5h`），面板底部和侧栏可分别开关，提供 **6 × 6** 样式组合；开启用量分析后单击侧栏可直接跳转 | 默认开启 |
| **用量与分析** | 在设置页查看本机或已配置 SSH 主机的用量，按时间、模型、项目、推理强度和来源筛选，包含 Token 汇总、趋势与速度图、分时/日历热力图、分布占比和逐次请求明细 | **默认关闭**（按需开启） |
| **原生设置面板与热更新** | 嵌入 **设置 → Codex 主题**，按使用场景分组，关闭主开关时自动收起从属项，支持面板内打开用量分析和一键热更新 | 默认内置 |
| **实时会话状态与用量统计** | 底部四态圆点、一/二级用量面板与每轮统计；支持宽/窄自适应换行、**分屏多对话独立统计**、旁路提问与可选 **SSH Remote** | 默认开启（SSH 可选） |
| **中文界面与右键菜单汉化** | 内置 `2,300+` 词条，覆盖主界面、Swarm 看板和 **Electron 原生右键菜单**，原地替换文本并避免误翻项目、分组和分支名 | 默认开启 |
| **侧栏活动视图（Activity View）** | 按 `⌥⌘U` / `Ctrl+Alt+U` 切换，将待处理、失败、未读和运行中的会话置顶，其余按日期分组，支持分区内拖拽排序、卡片内联重命名、两行回复预览与状态筛选 | **默认关闭**（按需开启） |
| **输入框下一句预测** | 回复结束后在空输入框显示 Ghost Text，`Tab` / `→` 补全；多窗格状态相互独立，内置 `agy models` 二级级联模型选择器 | **默认关闭**（按需开启） |

## 快速安装

> **前置要求**：**Node.js >= 22.13.0** 与 Google Antigravity（`2.30.x` ~ `2.38.0+`，支持 **macOS / Windows / Linux**）。部署至 `~/.gemini/antigravity/codex-theme`，**不修改安装包**；若应用此前在无调试端口下运行，重启一次或执行 `node install.mjs relaunch` 即可生效。

### 命令行安装

```bash
git clone https://github.com/nkjDSLcvanv/antigravity-codex-theme.git
cd antigravity-codex-theme
node install.mjs install
node --disable-warning=ExperimentalWarning install.mjs doctor
```

### AI 一键安装

将下面这段提示词直接发给 Antigravity、Claude Code、Codex 或 Cursor：

> 请读取 `https://github.com/nkjDSLcvanv/antigravity-codex-theme.git`，使用 `git clone --depth=1 --filter=blob:none --sparse` 拉取核心文件（参考仓库内的 `SKILL.md`，跳过 `assets/` 和 `tests/`；如需只装部分功能可追加 `--only` 参数），运行 `node install.mjs install`、`node --disable-warning=ExperimentalWarning install.mjs doctor` 和 `verify` 完成安装并确认实时注入正常。

### 按需安装

通过 `--only` 从 `theme`、`i18n`、`metrics`、`fixes`（默认）及 `suggest`、`activity`、`analytics`（可选）中自由组合：

```bash
# 示例：仅启用中文界面与实时统计，保留 Antigravity 原生配色
node install.mjs install --only i18n,metrics
```

<details>
<summary>展开：模块清单、精简拉取（sparse-checkout）与各平台 2.33.0+ 调试端口说明</summary>

| 模块 | 说明 |
| :--- | :--- |
| `theme` | Codex 浅色（`codex-pure-white`）与深色（`codex-dark`）昼夜主题与自定义字体 |
| `i18n` | 中文界面、Swarm 看板与 Electron 原生右键菜单本地化（`2,300+` 条词条，`WeakMap` 原地更新） |
| `metrics` | 实时会话四态指示、一/二级用量面板、每轮统计、分屏多对话支持与模型额度（含可选 SSH Remote） |
| `fixes` | 设置弹窗路由死锁修复与 `Cmd/Ctrl + -/=/0` 缩放快捷键 |
| `suggest` | 输入框下一句预测（Ghost Text + `Tab` / `→` 补全，默认关闭） |
| `activity` | 侧栏活动视图（Activity View，`⌥⌘U` / `Ctrl+Alt+U`，优先/按日分组、两行回复预览与状态筛选，默认关闭） |
| `analytics` | 用量与分析（本机及配置的 SSH 主机，默认关闭。按需安装时同时选用 `metrics` 可启用 SSH） |

**跳过 `assets/` 与 `tests/` 精简拉取（全平台通用）**：

```bash
git clone --depth=1 --filter=blob:none --sparse https://github.com/nkjDSLcvanv/antigravity-codex-theme.git
cd antigravity-codex-theme
git sparse-checkout set core user
node install.mjs install --only i18n,metrics
```

也可通过 `node install.mjs sparse-paths --only i18n` 输出最小单模块文件清单，配合 `git sparse-checkout set --no-cone ...` 与 `--minimal` 实现极简拉取。

**跨平台与 Antigravity `2.33.0+` 说明**：已覆盖 Antigravity `2.30.x` ~ `2.38.0+`（macOS `LaunchAgent`、Windows `schtasks`/快捷方式、Linux `systemd --user`/`.desktop`）。`2.33.0+` 默认关闭 `DevToolsActivePort`，需 `--remote-debugging-port=0` 启动——macOS 默认单图标模式仅在冷启动前 `12s`（自动更新 `25s`）内接力补参，不中断运行中的会话；Windows / Linux 自动写入快捷方式或 `.desktop` 并兼容 `~/.antigravity/argv.json`。

</details>

<details>
<summary>展开：常用运维、更新、回滚与测试命令</summary>

| 命令 | 用途 |
| :--- | :--- |
| `node install.mjs install [--channel auto\|stable\|insiders] [--only <features>] [--minimal] [--with-launcher] [--sync-user]` | 部署插件并注册后台自启服务 |
| `node install.mjs update [--check] [--ref <branch\|tag>]` | 检查 GitHub 更新并直接升级（校验哈希、自动备份 `core.prev/`，保留 `user/`） |
| `node install.mjs relaunch [--channel auto\|stable\|insiders] [--force]` | 携带 `--remote-debugging-port=0` 重启 Antigravity 并校验注入（含 15s 活跃会话保护） |
| `node --disable-warning=ExperimentalWarning install.mjs doctor` | 检查 Node 版本、CDP 状态、`core/manifest.json` 哈希及页面挂载状态 |
| `node --disable-warning=ExperimentalWarning install.mjs verify [--safe-mode]` | 单次注入并校验；`--safe-mode` 跳过 `user/` 自定义脚本以便排障 |
| `node install.mjs rollback` / `uninstall` | 回滚至上一份 `core/` 备份 / 停止服务并还原英文界面与原生样式 |
| `npm run check` / `npm test` | 校验全部 `.mjs` 与拼接后的前端脚本语法，运行 228 项 `node:test` 单元测试 |

</details>

## 功能详解

### 1. 嵌入式设置面板与一键更新

在 Antigravity 原生设置弹窗（`内置浏览器` 下方）嵌入 **Codex 主题** 页签，修改实时写入 `user/config.json` 并热重载，关闭汉化后设置页同步切回英文：

- **按使用场景分组**：分为「外观与语言」「额度与用量分析」「实时状态栏与统计」「效率增强」「版本与更新」5 组；各模块可单独开关，关闭底部状态栏会自动收起对应的 4 项子设置，字体支持折叠摘要，用量分析可在面板内直接打开。
- **手动刷新与面板内更新**：顶部点 `↻` 可立即重载配置，底部「版本与更新」支持检查 Release 或 `main` 分支差异并一键更新，更新前自动备份 `core.prev/` 并保留 `user/`，无需重启 Antigravity。

![原生嵌入式 Codex 主题设置面板与二级模型选择器](assets/settings-panel.png)

### 2. 模型额度显示（侧栏与统计面板底部）

采用克制的墨色配色（常规炭墨 / `≤25%` 暖金 / `≤10%` 砖红，随昼夜切换），实时显示各模型池的 `5h` / `7d` 剩余额度与重置时间，周限额用完时以置灰样式保留暂停中的 `5h` 窗口：

- **6 × 6 样式组合与独立开关**：当前池支持 `分段格`（默认）、`细线`、`双环`、`仪表`、`点阵`、`紧凑`，其他池支持 `标签细线`、`纯文字`、`迷你分段`、`迷你环`、`两行`、`不显示`；侧栏与统计面板底部可分别独立开关，分屏时按各窗格模型自动匹配对应池子。
- **自动刷新与单击跳转**：启动先出缓存并在后台拉取最新额度，窗口切回或倒计时归零自动刷新，也会复用原生「查看用量」的结果；开启「用量与分析」后，单击侧栏额度块直接打开分析页，未开启时单击手动刷新。

![模型额度显示：6 种当前模型池、其他池自由组合与统计面板底部额度栏](assets/quota-display.png)

### 3. 用量与分析（可选，默认关闭）

在 **设置 → Codex 主题 → 额度与用量分析** 开启（或安装时加上 `--only ...,analytics`），会在设置侧栏新增 **用量与分析** 页面，默认显示本机。

启用 **SSH Remote 远端只读统计** 并添加主机后，可在页面顶部的 **主机** 下拉菜单切换。每次查看一台主机。远端通过已有 SSH 连接和 Python 3 只读提取统计元数据，回传用量、时间、模型、会话 ID 和项目 ID 等字段。远端请求明细按 ID 标识对话，异常保留错误码或通用提示。首次按批读取历史数据库，后续刷新优先使用内存中的索引并重读已变化的数据库。

- **筛选与用量总览**：支持按时间范围（`今天 / 本周 / 本月 / 24H / 7D / 30D / 90D`）以及模型、项目、推理强度、来源（主对话/子代理）筛选；顶部汇总总 Token、输入/输出（含思考占比）、缓存用量与命中率（附均速和首字耗时），下方并排显示两组模型池的当前配额。
- **趋势、热力图与分布占比**：趋势图可切换 `Token`（缓存 / 输入 / 输出堆叠）、`调用`、`命中率` 和 `速度（tok/s）`，选 `今天 / 24H` 时自动切到按小时展示；热力图提供 7×24 分时和 26 周日历两种视图（点日期可直接筛选当天）；下方的模型、项目、推理强度和 Token 构成环形图同样支持点击图例筛选。
- **逐次请求明细**：支持按对话、模型、项目或报错关键词搜索，可按 `全部 / 仅异常 / 慢请求` 过滤，并支持页码、每页条数和跳页。点开任意一行可查看首字与流式耗时拆分、思考/回复字数、上下文占比、报错信息，或直接跳转到对应对话；本地保留 182 天记录，自动处理分叉去重与子代理归并。

![用量与分析：用量总览、趋势与速度图、活跃热力图与逐次请求明细](assets/usage-analytics.png)

### 4. 自定义本机字体（全局 / 分区）

在 **设置 → Codex 主题 → 外观与语言 → 自定义字体** 中直接下拉选择本机字体，独立于主题生效（关闭主题时显示 `跟随 IDE 默认`）：

- **自动扫描本机字体**：扫描 macOS / Windows / Linux 系统与用户目录中的 `.ttf` / `.otf` / `.ttc` 字体，区分常规体与等宽体，下拉菜单实时预览。
- **全局或分区设置**：支持 `全局` 模式（保留代码等宽）或 `分区` 模式分别指定 **UI 界面**、**对话信息** 与 **代码与等宽**（含代码块、侧边代码审查 diff 与编辑器），自动豁免图标字体。

![自定义本机字体设置与分区预览](assets/custom-fonts.png)

### 5. 实时会话状态与用量统计（含分屏多对话）

在输入框底部工具栏嵌入实时指标与四态圆点，悬停预览一级面板、单击固定/展开二级详情，每轮回复左下角附带单轮统计与悬浮详情卡。

- **自适应换行与分屏独立监听**：`compact`（默认）与 `detailed` 两种密度按输入框宽度在工具栏居中与底部居中虚线行间自动切换；分屏多对话时每个窗格独立监听所属 UUID 并刷新各自统计与面板。

![状态栏四种自适应与分屏形态](assets/telemetry-layouts.png)

| 会话状态 | 圆点样式 | 触发条件 |
| :--- | :--- | :--- |
| 就绪 | **蓝色常亮** | 连接正常且空闲；主动取消生成后立即恢复 |
| 执行中 | **蓝色闪烁** | 模型流式输出、`/compact` 压缩或工具调用进行中 |
| 等待或重试 | **黄色脉冲** | 首字/单步等待 `>= 60s`（如跨模型 `/compact` 重算 KV 缓存）、模型自动重试或建连耗时 `3s ~ 11s` |
| 连接或执行异常 | **红色脉冲** | 网络离线、建连超时 `>= 12s`、API/步骤报错（不含主动取消）或后台心跳超时 `>= 90s` |

![会话状态：就绪、执行中、等待或重试、连接或执行异常](assets/led-status-states.png)

- **一/二级用量面板与上下文预警**：一级面板展示生成速度、上下文占比与剩余容量、缓存命中率及底部当前池额度；二级面板补充 TTFT、思考/正文拆分、本轮汇总与会话累计用量（上下文 `>= 75%` 黄色预警、`>= 90%` 红色临界）。

![一级概览、二级详情、上下文预警及每轮对话尾部统计](assets/telemetry-bento-panels.png)

![每轮对话尾部统计与悬浮详情卡](assets/turn-hover-card.png)

<details>
<summary>展开：SSH Remote 远端只读统计（可选，默认关闭）</summary>

在 **设置 → Codex 主题 → 实时状态栏与统计** 开启并添加主机别名（不扫描 `~/.ssh/config`，需远端具备 `python3` 且可无密码 SSH）。后台通过单条常驻 `ssh` 会话执行明文只读脚本 `~/.gemini/antigravity/codex-theme-remote/metrics_reader.py --serve`（企业 HIDS 友好），以 `sqlite3` `mode=ro` 读取最新 WAL，**在远端剥离全部正文、Prompt 与 Checkpoint 文本**，仅回传脱敏数值并在本地纯内存解析，不拷贝 `.db` 文件。

```json
{
  "modules": { "sshRemote": true },
  "sshHosts": ["node032"]
}
```

</details>

### 6. 侧栏活动视图（Activity View，可选，默认关闭）

在 **设置 → Codex 主题 → 效率增强** 开启（或 `--only ...,activity`），按 **`⌥⌘U`**（macOS）/ **`Ctrl+Alt+U`**（Windows / Linux）或顶部按钮切换侧栏活动视图，昼夜配色自动跟随：

- **优先区与按日分组**：自动将**等待处理**（暖黄点）、**执行失败**（砖红点）、**已完成未读**（蓝点）、**运行中**（旋转环）与**后台任务**（终端图标）置顶到「优先」区，其余按日期分组；未打开视图时若有待关注对话，顶部图标亮起蓝点提醒，侧栏折叠时快捷键自动展开。
- **回复预览、排序与重命名**：只读 SQLite 增量提取两行最新回复预览（无回复时回退工作区目录）；支持悬停标为已读/未读、一键清除已读、分区内拖拽调整卡片顺序（支持一键重置）、右键在卡片内直接重命名，以及按 `优先 / 仅未读 / 已置顶 / 定时任务` 筛选。

![侧栏活动视图：浅色/深色模式、筛选菜单与会话状态指示](assets/activity-view.png)

### 7. 输入框下一句预测（可选，默认关闭）

回复结束后在空输入框显示 Ghost Text，按 `Tab` / `→` 补全、输入或 `Esc` 隐藏；各对话、分屏、旁路提问与子智能体窗格状态相互独立，内置 `agy models` 二级级联菜单切换模型与 `Thinking effort`（推荐 `Gemini 4 Hydrogen Low`）。复用当前账号额度，首次触发时按需启动 `agy`（以 `--settings` 严格禁用工具执行，满 12 轮自动轮转），闲置 12 分钟自动休眠并清理临时会话文件，关闭开关即立即停止后台进程。使用前需先安装 [Antigravity CLI（`agy`）](https://antigravity.google/docs/getting-started) 并在终端运行一次 `agy` 完成登录（或通过环境变量 `AGY_BIN` 指定路径）；未检测到时设置面板会显示对应系统的安装命令与重新检测入口。

![输入框下一句预测 Ghost Text 与 Tab 补全](assets/prompt-suggestions.png)

### 8. 中文界面汉化与昼夜主题

- **中文界面与右键菜单汉化**：内置 `2,300+` 词条，覆盖主界面、额度提示、**Swarm 看板**与 **Electron 原生右键菜单**，保留英文模型名并避免误翻项目、分组和分支名；支持通过 [user/i18n.override.json](user/i18n.override.json) 覆写或一键切回英文。
- **Codex 昼夜主题**：提供纯白浅色（`#FFFFFF` / `#F9F9F9`）与炭灰深色（`#181818` / `#232323`）两套配色，随 IDE 外观自动切换。

## 自定义与卸载

日常偏好直接在 **设置 → Codex 主题** 中调整，实时写入 `~/.gemini/antigravity/codex-theme/user/config.json` 并热重载，升级时保留 `user/`。执行 `node install.mjs uninstall` 即可停止后台服务、清理自启项并恢复英文界面与原生样式。

<details>
<summary>展开：user/ 高级配置字段说明（config.json / custom.css / custom.js）</summary>

- [user/config.json](user/config.json)：核心配置项。
  - `preset`：`"codex-pure-white"` 或 `"codex-dark"`
  - `themeVars`：覆盖 `--background`、`--sidebar`、`--primary`、`--ag-composer-*`、`--ag-dark-*` 等变量
  - `telemetryLayout`：`"compact"`（默认）或 `"detailed"`（均动态换行）
  - `telemetryCacheMode`：`"session"`（会话累计）或 `"step"`（单步）
  - `quotaStyle`：`"segments"`（默认）| `"bar"` | `"rings"` | `"gauge"` | `"dots"` | `"compact"`
  - `quotaOtherStyle`：`"lines"`（默认）| `"text"` | `"segments"` | `"rings"` | `"rows"` | `"hidden"`
  - `fonts`：`{ mode: "global" | "split", global, ui, chat, code }`，留空跟随 Codex 主题
  - `modules`：`theme`、`i18n`、`metrics`、`quota`、`quotaSidebar`、`activityView`、`usageAnalytics`、`sshRemote`、`promptSuggestions`、`deadlockHealer`、`zoomShortcuts`、`cdpAutoRelaunch`、`customCss`、`customJs`
  - `activityView`：`{ showPriority, showPinned, showScheduled, unreadOnly }`（侧栏活动视图筛选偏好）
  - `promptSuggestionModel`（默认 `"gemini-4-hydrogen-low"`）、`sshHosts`（显式主机白名单）
- [user/i18n.override.json](user/i18n.override.json)：追加或覆盖翻译词条。
- [user/custom.css](user/custom.css) 与 [user/custom.js](user/custom.js)：注入自定义样式与脚本，热重载自动清理旧副作用。

</details>

<details>
<summary>展开：源码模块结构（core/ 42 模块与 228 项单元测试）与本地构建</summary>

| 定制方向 | 对应文件 |
| :--- | :--- |
| 昼夜主题配色与布局 | [core/styles/00-base.css](core/styles/00-base.css)、[10-light-codex.css](core/styles/10-light-codex.css)、[20-dark-codex.css](core/styles/20-dark-codex.css) |
| 原生设置面板与自更新 | [core/runtime/75-settings-ui.js](core/runtime/75-settings-ui.js)、[core/styles/45-settings-ui.css](core/styles/45-settings-ui.css)、[core/daemon/updater.mjs](core/daemon/updater.mjs) |
| 状态机与用量统计面板 | [core/runtime/40-status-machine.js](core/runtime/40-status-machine.js)、[core/runtime/50-telemetry-ui.js](core/runtime/50-telemetry-ui.js)、[core/daemon/telemetry-renderer.mjs](core/daemon/telemetry-renderer.mjs)、[core/styles/30-telemetry.css](core/styles/30-telemetry.css) |
| 模型额度显示（5h / 7d） | [core/runtime/55-quota-ui.js](core/runtime/55-quota-ui.js)、[core/styles/35-quota.css](core/styles/35-quota.css) |
| 侧栏活动视图（Activity View） | [core/runtime/65-activity-view.js](core/runtime/65-activity-view.js)、[core/styles/38-activity-view.css](core/styles/38-activity-view.css)、[core/daemon/activity-previews.mjs](core/daemon/activity-previews.mjs) |
| 用量分析 | [core/runtime/68-usage-analytics.js](core/runtime/68-usage-analytics.js)、[core/styles/42-usage-analytics.css](core/styles/42-usage-analytics.css)、[core/daemon/usage-analytics.mjs](core/daemon/usage-analytics.mjs) |
| 输入预测与模型解析 | [core/daemon/prompt-suggest.mjs](core/daemon/prompt-suggest.mjs)、[core/runtime/70-prompt-suggestions.js](core/runtime/70-prompt-suggestions.js) |
| 词典与按需分组 | [core/i18n.json](core/i18n.json)、[core/runtime/60-i18n-engine.js](core/runtime/60-i18n-engine.js)、[core/installer/features.mjs](core/installer/features.mjs) |

修改 `core/` 后运行以下命令重建哈希清单、校验并本地部署：

```bash
node install.mjs build-manifest && npm run check && npm test && node install.mjs install
```

```text
antigravity-codex-theme/
├── assets/         # README 展示图
├── core/           # daemon/ · runtime/ · styles/ · installer/ · daemon.mjs · shared.mjs · i18n.json · manifest.json
├── tests/          # 228 项 node:test 单元测试
├── user/           # 个人配置与热重载目录
├── install.mjs     # 安装、更新、重启与运维 CLI
├── SKILL.md        # AI Agent 操作指南
└── LICENSE         # MIT License
```

</details>

<details>
<summary>展开：卸载行为与默认保留项</summary>

- **移除与还原**：停止后台进程，清理系统自启项（macOS `LaunchAgent`、Linux `systemd --user`、Windows 计划任务/启动脚本）、托管的 CDP 启动参数与本地用量分析缓存目录，恢复英文界面与原生样式。
- **默认保留**：保留 `~/.gemini/antigravity/codex-theme/user/`、`backups/`、`core.prev/` 及 `~/.antigravity/argv.json` 中的 `"remote-debugging-port"` 字段，如需彻底清除手动删除即可。

</details>

## 致谢与协议

感谢以下社区贡献者通过 Pull Request 与问题定位为本项目做出的贡献：

- [@isdou](https://github.com/isdou)（[PR #1](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/1)）：贡献输入框下一句预测初版实现（Ghost Text 与 `Tab` / `→` 补全）。
- [@xiaoxiami-zyx](https://github.com/xiaoxiami-zyx)（[PR #3](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/3)、[PR #31](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/31)）：贡献 SSH Remote 远端只读统计与纯内存解析初版，以及 SSH Remote 主机用量分析支持。
- [@chunbin1](https://github.com/chunbin1)（[PR #6](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/6)、[PR #37](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/37)）：贡献冷启动非宿主目标退避过期机制以修复主窗口附着超时，并排除代码与 diff 容器避免代码内容被汉化误翻。
- [@tz8899](https://github.com/tz8899)（[PR #11](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/11)）：贡献 Electron 原生右键菜单汉化与 Antigravity `2.35.x` 词条扩充。
- [@Fly-Pluche](https://github.com/Fly-Pluche)（[PR #20](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/20)、[PR #24](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/24)、[PR #34](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/34)）：贡献侧栏活动视图（Activity View，含分区内拖拽排序与内联重命名），以及「用量与分析」初版方案与分叉去重、子代理归并基础。
- [@buaazp](https://github.com/buaazp)（[PR #25](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/25)）：定位工具调用短尾导致的流式 TPS 尖峰问题并贡献过滤思路。
- [@zjp007](https://github.com/zjp007)（[PR #30](https://github.com/nkjDSLcvanv/antigravity-codex-theme/pull/30)）：修复 Antigravity `2.37.0+` 侧栏底部横向行容器导致额度卡与设置按钮并排挤压的问题。

早期调研 Antigravity 的 CDP 注入、`WeakMap` 原地文本替换、SQLite 增量读取及 `2.33.0` 启动接力方案时参考了 [Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)（MIT），在此一并致谢。基于 [MIT License](LICENSE) 开源，欢迎 Fork 与定制。

## English Overview

`antigravity-codex-theme` brings Codex light & dark themes, custom local fonts (local font discovery for global or split UI / Chat / Code scopes), Chinese UI / Swarm Board / Electron native context menu localization (`2,300+` entries), and `5h`/`7d` model quota display (independent sidebar and panel toggles, 6×6 styles, paused `5h` display, and single-click jump to analytics) to Google Antigravity (`2.30.x` – `2.38.0+`) without modifying the application bundle.

It also includes an embedded **Settings → Codex Theme** panel with live self-updates, multi-pane live session telemetry (adaptive wrapping, split-screen tracking, and optional read-only SSH Remote), plus optional **Usage & Analytics** (usage for the local machine or a configured SSH host, trend & `tok/s` speed charts, 7×24 / 26w heatmaps, breakdown charts, and paginated per-request logs), **Sidebar Activity View** (`Opt+Cmd+U` / `Ctrl+Alt+U`, with intra-section drag reordering and inline rename), and **Prompt Suggestions**. Built as 42 modules with 228 `node:test` unit tests (Node.js `>= 22.13.0`, macOS / Windows / Linux, MIT License).

## Star History

<a href="https://www.star-history.com/?type=date&repos=nkjdslcvanv%2Fantigravity-codex-theme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=nkjdslcvanv%2Fantigravity-codex-theme&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=nkjdslcvanv%2Fantigravity-codex-theme&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=nkjdslcvanv%2Fantigravity-codex-theme&type=date&legend=top-left" />
  </picture>
</a>

