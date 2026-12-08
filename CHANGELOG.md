# 修复说明（P0 / P1 安全与稳定性加固）

分支：`fix/p0-p1-security-stability`  
基线版本：`v1.5.5`（已同步上游 `fcc9575`）

本次变更针对 `antigravity-codex-theme` 的 Daemon 后端、Installer/CLI/系统服务、以及注入式 Runtime 进行了全面代码审查与 **P0（Critical + 核心安全 High）+ P1（稳定性、原子替换与卸载完整度）** 加固，并新增 **20 项回归测试**。

---

## 一、P0 安全修复（Critical & High）

### 1. [C1] 修复 Origin 前缀校验绕过与可伪造的宿主判定
- **问题**：`isAllowedOrigin()` 仅使用 `.startsWith()` 比对 `localhost`/`127.0.0.1`，可被 `http://localhost.attacker.tld/`、`http://127.0.0.1@attacker.tld/` 绕过；`verifyHostTarget()` 信任页面可写属性（`window.__APP_CONFIG__`、`body[data-agy-theme]`），导致内置浏览器中的不可信页面可获取 `__agApplyPluginUpdate`、`__agUpdateSettings` 等特权 CDP 绑定。
- **修复**：
  - `core/shared.mjs`：改用 `new URL()` 严格解析协议、主机名与端口，拒绝含内嵌凭据（`username`/`password`）的 URL。
  - `core/daemon/cdp-bridge.mjs`：宿主校验要求 `vscode-file:` 或顶层 `window.electronNative` 桥接 + 应用标记；所有 8 个特权 CDP 绑定统一经 `canUsePrivilegedBindings()` 二次门控；在 `Page.frameNavigated` 导航离开白名单源时撤销确认并断开连接。

### 2. [C2 + H4] 修复 `ps` 无 UID 隔离与 80 列截断、AppleScript 命令注入及跨用户可执行文件劫持
- **问题**：macOS/Linux 上 `ps -axo pid=,etime=,command=` 未按当前用户过滤且缺少 `-ww`（管道输出 80 列截断，导致 `--remote-debugging-port=0` 误判引发冷启动误杀）；macOS `osascript` 直接插值 `p.appPath` 存在命令注入；`relaunch` 直接启动从全用户 `ps` 采样的 `appPath`/`exePath`。
- **修复**：
  - `core/installer/cdp-launch.mjs` & `core/daemon/cdp-relaunch.mjs`：POSIX `ps` 统一限定当前 UID 并启用 `-ww`（`-u <uid> -ww -o pid=,etime=,command=`）。
  - `core/installer/cdp-launch.mjs`：macOS `osascript` 改为 `on run argv` 参数传递（`osascript ... -- <appPath>`），消除字符串插值注入。
  - 两处均对 `realpathSync` 规范化后的目标路径校验：拒绝危险字符、临时目录（`/tmp` 等）、非当前用户/root 属主，以及解析后非 Antigravity 文件名/Bundle 的软链接伪装。

### 3. [H1] 补齐自更新 `install.mjs` SHA-256 校验、严格 `ref` 白名单与防降级保护
- **问题**：`core/manifest.json` 仅校验 `core/` 内文件，更新下载并执行的顶层 `install.mjs` 未经 SHA-256 校验；`ref` 未拒绝 `..` 且无版本降级拦截。
- **修复**：
  - `core/installer/manifest.mjs` & `core/manifest.json`：扩展 `topLevel` 字段，记录 `install.mjs`、`package.json`、`README.md`、`SKILL.md`、`LICENSE` 的 LF 归一化 SHA-256 哈希。
  - `core/daemon/updater.mjs` & `install.mjs`：限制 `ref` 仅允许 `main` 或严格 SemVer tag；默认拒绝低于当前版本的降级；在替换 `core/` 与执行 `install.mjs` 前强制 fail-closed 校验 `topLevel['install.mjs']` SHA-256（含 `install.mjs update` 传入 `requireVerifiedInstaller: true` 及透传子进程退出码）。

### 4. [H3 + H6] 迁出共享 `/tmp` 锁与日志、消除单例启动互杀竞态、修复 `Buffer.allocUnsafe` 堆内存泄露
- **问题**：守护进程 PID 文件、`cdp-relaunch-guard.json` 及 macOS 日志位于共享 `/tmp` 且跟随软链接；双 Daemon 并发启动无原子互斥锁会导致互杀；`trimLogFileIfOversized` 与 `ls-log.mjs` 使用 `Buffer.allocUnsafe` 并忽略 `fs.readSync` 返回字节数。
- **修复**：
  - `core/shared.mjs`：新增 `sanitizeChannelKey`、`getPrivateRuntimeDir`（`~/.gemini/antigravity/codex-theme/run`，`0o700` 且 `lstatSync` 拒绝软链）、`getCdpRelaunchGuardPath`、`getDaemonLogPaths`（macOS 日志迁至 `~/Library/Logs/antigravity-codex-theme/`）。
  - `core/daemon/cdp-bridge.mjs`：引入 `wx` 原子启动互斥锁（含过期锁恢复），`isOwner()` 校验真实 Daemon PID；移除过宽的 `'theme-patch'` 查杀模式。
  - `core/installer/service.mjs`：同步扫描私有运行目录并对 `.pid` 读写/删除做 `lstatSync` 校验；补全 LaunchAgent plist XML 与 systemd `ExecStart` 转义，用 `spawnSync('launchctl', ...)` 替换 `execSync`。
  - `core/daemon/cdp-bridge.mjs` & `core/daemon/ls-log.mjs`：改用 `Buffer.alloc` + 校验 `bytesRead` 切片，并在日志裁剪时拒绝软链接。

---

## 二、P1 稳定性、原子替换与卸载完整度修复

### 5. [H2] 修复 `isInPlaceInstall` 大小写与软链接失配导致误删源码 `core/`
- **修复**：`install.mjs` 新增 `isSamePath()`，通过 `fs.realpathSync.native`（Windows 下统一转小写）与 `fs.statSync` `dev`/`ino` 比对，避免大小写或符号链接路径差异误判为非原地安装并删除 `srcCore`。

### 6. [H5] 补全子进程 `stdin` `EPIPE`、detached `spawn`、WebSocket 与异步循环错误兜底
- **修复**：
  - `core/daemon/ssh-remote.mjs` & `core/daemon/prompt-suggest.mjs`：为 `child.stdin`/`stdout`/`stderr` 注册 `'error'` 监听；修复显式 `stop()`/`syncState({ enabled: false })` 关闭连接中的 SSH worker 时误触发重新部署与连接泄漏的竞态。
  - `core/daemon/updater.mjs`、`core/daemon/cdp-relaunch.mjs`、`core/installer/cdp-launch.mjs`：为 detached `spawn()` 注册 `.on('error')`。
  - `core/daemon/cdp-bridge.mjs` & `core/daemon.mjs`：包裹 `ws.send()`（异常时清理定时器并安全返回）、异步 `open` 回调、`attachTimeout` 僵尸连接清理，以及主同步循环 `try/catch/finally`。

### 7. [H7] 修复 `enabled: false` 禁用态卸载不完整与 `localStorage` Hook 复活问题
- **修复**：`core/runtime/20-theme-sync.js` 与 `core/runtime/00-head.js` 在 `enabled: false` 或 `modules.theme === false` 时完整恢复 `localStorage.getItem`/`setItem` 包装器、取消防抖定时器、断开 Observer 并置空全局句柄，且重新启用时不重复包装。

### 8. 原子 `core/` 替换、严格只读 `verifyCoreIntegrity` 与安全 `uninstall`
- **修复**：
  - `install.mjs` & `core/daemon/updater.mjs`：采用先停旧 Daemon + 临时目录 staging + `fs.renameSync` 原子目录切换（异常自动回滚 `core.old`），复制逻辑统一使用 `lstatSync` 拒绝软链；非原地安装不再改写源码仓库的 `manifest.json`。
  - `core/installer/manifest.mjs`：`verifyCoreIntegrity()` 改为严格只读（内存计算 LF 哈希，不再覆写磁盘文件），增加 `coreDir` 路径穿越与软链包含校验及安全的 JSON/schema 校验。
  - `install.mjs`：`runUninstall()` 用 `try/finally` 确保 `user/config.json` 必定恢复，为 `daemon --once` 增加 10s 超时并清理孤儿 wrapper 脚本。

### 9. 同步上游 `v1.4.5` – `v1.5.5` 与新增 `--manual` 纯手动免杀软安装模式
- **安全适配**：将 `v1.4.5` 新增的 `__agRequestActivityPreviews` 与 `v1.5.0` / `v1.5.2` 新增的 `__agRequestUsageAnalytics`（含 SSH 远端用量查询）CDP 绑定统一纳入 `canUsePrivilegedBindings()` 权限门控；在 `v1.5.5` 合并中保留移除 `'theme-patch'` 过宽查杀规则、保留 `prompt-suggest.mjs` 的 `stdin`/`stdout`/`stderr` 错误监听并适配其惰性待机（`eagerStart: true`）行为；在 `runUninstall()` 中为 `usage-analytics` 缓存目录清理增加可注入的 `cacheDir` 参数；修复 `tests/usage-analytics.test.mjs` 在 Windows 下 `t.after` FIFO 清理顺序导致的 SQLite 句柄 `EPERM`；并重建包含 `topLevel` SHA-256 的 `v1.5.5` 清单。
- **`--manual` 模式**：`install.mjs install --manual`（及 `update --manual`）支持纯手动免杀软安装——仅原子同步 `core/`、文档与配置并关闭 `cdpAutoRelaunch`，自动清理既有开机自启（注册表 / 计划任务 / `.vbs` / LaunchAgent / systemd）、wrapper 脚本与快捷方式补丁，不启动后台常驻进程（仅执行一次 `daemon --once` 即时刷新）。

---

## 三、测试与验证

- **语法与拼接校验**：`npm run check` — **PASS**（退出码 0）。
- **单元测试**：`npm test` — **249 项测试：247 通过 / 0 失败 / 2 跳过**（跳过项为 Windows 主机缺少 `python3` 的远端脚本与 SSH 用量实测用例）。
- **新增与更新的测试文件**：
  - `tests/daemon-security-p0-p1.test.mjs`（C1 / C2 / H1 / H3 / H4 / H5 / H6 / 原子替换 / SSH 停止竞态）
  - `tests/installer-p0-p1.test.mjs`（C2 / H1 / H2 / H3 / H4 / 只读 `verifyCoreIntegrity` 与穿越防护 / 原子替换 / `uninstall` `finally` 恢复）
  - `tests/theme-disable-idempotency.test.mjs`（H7 热重载禁用与重启用幂等性）
  - `tests/manifest-hygiene.test.mjs`（修复原有 `dict.Settings` 恒真断言并校验 `core/manifest.json` 零漂移）
