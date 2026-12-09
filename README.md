# AgentGlass

AgentGlass 是一个 Windows 桌面工作台，用来推进有 AI Agent 参与的项目。你在看板上安排任务，在画布上梳理依赖，在会话里和模型一起工作。同一个任务可以开多个会话，分别用 Codex、Claude 或 DeepSeek 来规划、实现和复核。对话、工具审批、Git 差异和代码批注都能在工作台里完成。

桌面包还包含可独立使用的 **AMO Reviewer** 和 **AMO 便签**。Android / iOS 客户端可以连接电脑上的 AgentGlass，继续处理聊天。

**[安装与快速开始](studio/README.md)** · [手机端连接](studio/mobile/README.md) · [上游动画演示](https://kadhygh.github.io/AgentMonitorOverlay/) · [上游详细教程](https://kadhygh.github.io/AgentMonitorOverlay/tutorial.html)

[![上游 AMO Studio 演示，展示多个模型在看板中并行处理任务](docs/images/showcase.png)](https://kadhygh.github.io/AgentMonitorOverlay/)

以下部分截图来自上游 AMO Studio，展示的是对应的工作流程，界面名称和位置以 AgentGlass 当前版本为准。

## 功能一览

### 看板与任务会话

![任务看板](docs/images/board.png)

看板按待办、进行中、待审阅和完成组织任务。任务卡片能看到所属项目、会话状态以及待处理的审批。可以按项目或专题进入任务，也可以用搜索重新打开已有聊天。

![任务会话](docs/images/task.png)

一个任务可以有多个会话。回复以 Markdown 显示，代码改动可以打开差异。想换个方向时，可以在同一任务另开会话，或在支持分支的运行时从已有回合分出一条新线。在输入框下方可以调整渠道提供的模型、推理深度和权限。

### 审批、提问与 Focus

![对话中的提问卡片](docs/images/question.png)

按会话权限需要确认的命令和文件修改会出现在对话里。Agent 提问时，你可以选择选项或补写文字。需要盯住任务时，桌面上的 **Focus** 悬浮窗可以集中查看待处理的审批和问题，也能跳回原会话。

### 专题画布与协作

![专题画布和任务依赖](docs/images/canvas.png)

用专题画布把相关任务放在一处，借助分组、依赖箭头和便签整理上下游关系。尚未开工的事项可以先记进待办，之后再转成任务。受管会话可通过 AMO MCP 读取项目、任务、会话和画布信息，也可按权限写进度、交接和待决策事项。

### Git Review、查看器与批注

![Git Review 中的文件差异](docs/images/review.png)

**AMO Reviewer** 支持查看工作区改动、分支对比、单个提交和提交范围。你可以在差异行或文件的指定行上写批注，再把批注和上下文带回会话。Agent 也可以把改动、文件和重点行整理成查看包，便于集中审阅。Reviewer 可以脱离工作台独立启动。 [Reviewer 命令行用法](studio/README.md#日常怎么用)

### 便签、模板与手机接续

- **AMO 便签**可从托盘或全局快捷键呼出，支持文字和图片，也能单独运行。
- **提示词模板**适合保存重复使用的工作要求，可以按项目或全局调用。
- **手机远程**通过电脑端的手机服务连接，可查看和接续 AgentGlass 聊天。会话、模型调用与命令仍在电脑的 Host 上执行。 [手机端说明](studio/mobile/README.md)

## 下载与安装

本仓库的发布页列出当前构建。下载 Portable 压缩包后，解压到可写的目录，双击相应的 Windows 程序。 [AgentGlass Releases](https://github.com/kingkunkun/AgentMonitorOverlay/releases)

| 便携包 | 包含内容 |
| --- | --- |
| `AMO-Studio-<版本>-portable.zip` | 完整桌面工作台，随带 AMO Reviewer 和 AMO 便签 |
| `AMO-Reviewer-<版本>-portable.zip` | 独立 Git Review 和文件查看器 |
| `AMO-Notes-<版本>-portable.zip` | 独立托盘便签 |

工作台包的启动程序为 `WorkStudio.exe`。首次启动时可以选择数据目录，默认使用程序旁边的 `data/`。本机后台 Host 负责保存任务与会话，关掉工作台窗口后仍能继续运行。 [安装与数据目录说明](studio/README.md#安装与首次启动portable)

## 模型渠道

| 渠道 | 如何接入 |
| --- | --- |
| **Codex / GPT** | 通过本机 Codex CLI 和 app-server 使用已登录的账号 |
| **Claude** | 安装 Claude Code，并使用本机登录或在设置里配置长期令牌 |
| **DeepSeek Harness** | 连接本机的 DeepSeek Harness 运行时 |
| **第三方兼容渠道** | 在「设置 → 模型」添加渠道并填写对应凭据 |

Portable 包通过本机已安装的 CLI 接入这些渠道。可在「设置 → 模型」查看各渠道的安装与登录状态。

## 从源码运行

需要 **Node.js 24 LTS** 和 **Git**。在 Windows 终端运行以下命令。

```powershell
git clone https://github.com/kingkunkun/AgentMonitorOverlay.git
cd AgentMonitorOverlay/studio
npm ci
npm start
```

也可以双击 `studio/start-studio.cmd`，由它检查依赖并启动工作台。开发版默认把数据保存在 `studio/.data`。单独运行便签可用 `npm run notes`，单独运行 Reviewer 可用 `npm run reviewer -- <文件夹>`。

## 文档与许可

- [安装与使用](studio/README.md)
- [手机端连接与构建](studio/mobile/README.md)
- [开发交接](studio/HANDOFF.md)
- [上游 kadhygh/AgentMonitorOverlay](https://github.com/kadhygh/AgentMonitorOverlay)
- [MIT 许可](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
