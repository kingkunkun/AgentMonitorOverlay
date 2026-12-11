# WorkStudio 安全接入 Cage Claude Code（2026-12-03）

> 状态：进行中（核心隔离运行时与全量 Token 合并统计已落盘，待真机实测后标「做完」）。

## 用户决定（2026-12-03）

- **不改 Cage 源码**：直接调用本机通过 `Lee-xeo/Claude-Cage` 安装的 `D:\Cage\resources\cage.exe`，全部改动收口在 `D:\Codex\AgentMonitorOverlay\studio`。
- **WorkStudio 纯聊天指挥、Cage 内部干活**：WorkStudio 只发送用户输入的聊天指令并流式展示回复与客机工具进度，不在 Windows 本机执行命令或挂本机 MCP；工程目录由用户在 Cage 内预先选好，WorkStudio 只读解析复用，不触发新目录自动共享；不在 UI 额外增加权限下拉切换。
- **五项代码层硬隔离**：
  1. 绝不操作或读取 Cage 内任何 Claude 账号、登录状态与凭据（不引入 `CredentialReader`、`ClaudeAccounts`、`claude-usage.ts`）。
  2. 绝不向 Cage 传递 Windows 本机 Claude 信息（剔除 `CLAUDE*`/`ANTHROPIC_*`/`MCP_*`；拦截本机渠道与 `cage` 之间的跨渠道接续与分支；跳过 `composeRoleUpdate` 与 `--system-prompt`；报错零回退本机 Claude）。
  3. 绝不向 Cage 传递 Windows 语言/区域（白名单环境剥离 `LANG`/`LC_*`/`LANGUAGE`/`CAGE_LANGUAGE`/`PYTHONUTF8`）。
  4. 绝不向 Cage 传递 Windows 时区与本地时间戳（白名单环境剥离 `TZ`；`stdin` 仅发原始纯文本）。
  5. 绝不向 Cage 传递 Windows 网络与代理设置（剥离大小写 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 及自定义 CA 变量）。
- **Token 统计全量并入 Claude**：WorkStudio 发起的 Cage 聊天每轮直接从 `result.usage` 记账；打开 `设置 → 统计` 且 Cage 运行时，在客机内只读扫描 `~/.claude/projects/**/*.jsonl` 聚合成按 UTC 小时的纯数字报表传回（不碰 `.credentials.json`、不传出任何正文），在 Host 侧按 `sessionRef` 去重并转本地日期后统一合并计入 `Claude`。

## 为什么这样做

- `Claude-Cage` 的防封依赖客机 Debian 13 指纹、官方 `claude` 二进制以及与代理出口同步的时区/语言。若宿主机将 `LANG`/`TZ`/`HTTP_PROXY`/`ANTHROPIC_*` 或本地 Claude 历史混入客机，或在 Windows 侧直连 `/api/oauth/usage`，会破坏隔离边界。
- 通过独立 `SessionRuntime = "cage"` 与严格白名单 `buildCageEnv`，把边界约束固化在类型、运行时和单测中。
