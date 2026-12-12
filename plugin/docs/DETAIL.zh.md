# 外部智能体桥接

让别的智能体——Claude Code、Codex，或任意脚本——驱动一段**在本应用里始终可见**的
DeepSeek Harness 对话。

[English](DETAIL.md) | **中文**

## 和 ACP / SDK profile 的区别

那两个 profile 是自动化接口：跑在自己的进程里，没有界面。它们的 README 明确写着，
需要人看计划卡片、todo 或审批弹窗时请避开。这样起的会话在这里是看不见的。

本插件跑在桌面宿主内部，所以它创建的每个会话都是**正常宿主会话**：会持久化、
会绑定到所在目录的 Workspace、会出现在侧边栏，你可以打开它并看着工具执行。

## 配置步骤

1. 在**插件**里启用**外部智能体桥接**。Host 部分通过 HMR 激活。
2. 首次激活时，插件会写 `~/.dsh/external-bridge/endpoint.json`（端口与路由前缀），
   并生成 `~/.dsh/external-bridge/token`（权限 0600）。
3. 把你的 MCP 客户端指向随包的服务器：

```bash
claude mcp add dsh -- node /path/to/plugin/mcp/dsh-mcp.mjs
```

MCP 服务器不需要参数：它从 `~/.dsh/external-bridge/` 读端点和 token。
当应用用的是别的 harness home 时，用 `DSH_BRIDGE_URL` 和 `DSH_BRIDGE_TOKEN` 覆盖。

## 工具

| 工具 | 作用 |
|---|---|
| `ask_dsh` | 建会话跑一个任务，返回答复与 session id |
| `continue_dsh` | 往该会话追加一轮，保留历史与工作目录 |
| `dsh_status` | 读进度：当前答复、运行中还是空闲、工具调用、审批记录 |
| `list_dsh_sessions` | 列出本桥接正在驱动的全部会话 |
| `set_dsh_effort` | 改思考等级，下一步起生效 |
| `set_dsh_permission` | 改该会话的沙箱档位 |
| `set_dsh_approval_mode` | 选择审批由谁应答 |
| `stop_dsh` | 取消当前这一轮，保留会话 |
| `answer_dsh` | 回答 DSH 正在等的问题，让同一轮继续 |
| `set_dsh_team` | 为会话开启/关闭智能体团队（建议创建时开启） |

## 图片

`ask_dsh` 与 `continue_dsh` 接受 `images` 数组，图片会**直接进入这一轮的上下文**，
模型一开始就看得到，不需要它再调用 `read_image` 去打开。两种给法：

- `{"path": "截图.png"}` —— 与本应用同机时用，相对路径按 `cwd` 解析
- `{"data": "<base64>"}` —— 跨机器时用，只有字节没有路径

格式由**字节魔数**判定（PNG / JPEG / WebP / GIF），不看扩展名，所以改了后缀的文件会在这里
就以明确的错误被拒绝，而不是在存储层深处失败。上限沿用附件服务的默认值：单图 50 MiB、
单条消息 20 张 / 200 MiB。

模型侧要求该路由声明图片输入。随附目录里 `deepseek-flash` 声明了
`inputModalities: ['text', 'image']`；`deepseek-v4-pro` **没有声明**，因此切到 pro 时
图片可能被拒——需要看图就留在 flash 上。

反过来，DSH 产出的图片仍是文件：它告诉你路径，你在客户端本地打开。桥接不回传图片字节。

## 审批

三种模式，按会话设置，运行中也能改：

- **allow**（默认）——驱动方对每次询问都答 `allowed-once`。每次决定都记入会话的
  `approvals` 列表，所以自动批过什么，用 `dsh_status` 查得到。
- **deny**——全部拒绝。当不希望驱动方给自己扩权时，配 `read-only` 一起用。
- **gui**——插件用 `next()` 交出去，请求会到达本应用正常的审批框，由人来答。
  **必须在本应用里打开该会话，弹窗才可见**；否则请求一直等着，这一轮就卡住。
  只有你在盯着这个对话时才用 `gui`。

本插件的应答者排在组合好的 GUI 应答者之前。没有这个顺序，桥接会话的审批会被 GUI
那条路接走——而它会等一个无头运行永远不会打开的浏览器——整轮就无限挂起。

## 智能体团队（Team）

DSH 自带**智能体团队**：一棵 subagent 树共享一块持久化任务板
（`@deepseek-ai/dsh-agent-team`），提供 `team_task_create` / `team_task_list` /
`team_task_get` / `team_task_update` 四个工具。它在 DSH 里**默认关闭**，按会话开启。

本插件让它可以从桥接侧开启：

```json
{ "task": "...", "cwd": "...", "team": true }
```

开启后模型第一步就能看到那四个工具，子 agent 继承同一模式，界面右侧的团队任务板
也会显示这块板。

**必须在创建会话时开启。** 运行中关闭有效（后续步骤立即看不到 Team 工具），
但运行中**开启无效**——Team 工具是在会话创建时纳入该 agent 工具视图的，
之后再打开不会补进去。要开就用 `team: true` 新建一个会话。

`/team` 路由在运行中开启时会返回一条 `note` 说明这一点。

判定依据：创建时开 → 模型列出并成功调用了四个工具；运行中开 → 工具缺失；
运行中关 → 工具立即消失。


## 长任务与连接保持

长任务曾经看起来"失败"：调用方报连接错误，但 DSH 里任务其实跑完了。两个独立原因：

**1. 空的响应流。** `/ask` 在等待期间一个字节都不发，而客户端对空闲流有超时
（Claude Code 自己默认 3 分钟）。超时后调用方报"连接失败"，DSH 却继续跑。
现在等待中的响应每 `heartbeatMs`（默认 15 秒）发一个空格——前导空白是合法 JSON，
最终载荷照常解析。

**2. 客户端自己的 MCP 超时。** 即使有心跳，把连接挂十几分钟仍可能被客户端的
MCP 工具超时切断。所以请求支持 `wait: false`：建好会话、排入 turn 就**立即返回**，
任务在 DSH 里继续跑，之后用 `dsh_status` 轮询。长任务应该用这个模式。

```json
// 立即返回
{ "task": "...", "cwd": "...", "wait": false }
// → { "sessionId": "...", "pending": true }
```

**任务本身从不依赖连接存活。** 连接断了不影响 DSH 继续执行，会话和结果都在
`~/.dsh/external-bridge/sessions.json` 与 DSH 的会话日志里。


## 会话不会消失

桥接的会话表曾只存在内存里，所以插件一重载（改配置、禁用再启用、安装别的插件）
所有会话就从列表里消失——尽管 DSH 自己的会话日志完好。现在改成：

- 会话元数据写入 `~/.dsh/external-bridge/sessions.json`，每次状态变化都落盘
- 插件重新加载时**自动恢复列表**，条目带 `restored: true`
- **首次使用时才 resume agent**（`followup` / `answer` / `resume` 均可触发），
  历史完整保留；不为了列一个会话就把 30 个 agent 全拉起来
- 恢复失败时条目**仍然保留**，并在 `error` 里写明原因，不会凭空消失
- 注册表文件损坏时拒绝覆盖，保留原文件供恢复

`restored: true` 只表示"还没有活 agent"，不是"会话丢了"。


## 提问（ask_user_question）

DSH 自己也会提问。这类请求走 `user-questions/request`，和审批是同一形状的 waterfall，
但默认落到应用的问答界面——**你不打开那个会话，它就一直在等**。

插件把这个问题截下来，**交回驱动方**：

1. `ask_dsh` / `continue_dsh` 不再干等，而是**立刻返回**，带上 `pending: true` 和
   `question: { callId, questions: [...] }`
2. 驱动方（或它的主人）决定后调用 `answer_dsh`
3. 答案交回去，同一轮继续跑，`answer_dsh` 返回下一站：最终答复，或下一个问题

```json
// ask_dsh 的返回
{ "sessionId": "...", "pending": true,
  "question": { "questions": [
    { "id": "color_preference",
      "question": "Which colour do you prefer, red or blue?",
      "options": [ { "label": "Red" }, { "label": "Blue" } ] } ] } }

// answer_dsh 的调用
{ "sessionId": "...", "answers": { "color_preference": "Blue" } }
```

答案的形式：字符串表示选一个选项标签，数组表示多选，
`{"selected": [...], "custom": "..."}` 可附带自由文本。

**每个问题 id 都必须有答案**，漏一个会以 400 明确指出缺哪个 id；写错的 id 也会被指出来。
没有待答问题时调用 `answer_dsh` 返回 409。

`gui` 审批模式仍然保留：那是刻意交给人来点的，和这里的“不阻塞”目标相反，
只在你就盯着那个会话时使用。


## 思考等级

创建时生效，之后可用 `set_dsh_effort` 修改，写入会话的持久化 model selection。
不同于 ACP profile（那边每次换模型后都得重新设，因为该选项会被重新推导），
这条路径没有那个坑：选择是按会话记录的。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `basePath` | `/x-external` | 应用自身 HTTP 监听上的路由前缀 |
| `provider` | `deepseek-official` | 新建会话使用的提供方路由 |
| `model` | `deepseek-flash` | 默认模型 |
| `effort` | `max` | 默认思考等级 |
| `permission` | `workspace-write` | 默认沙箱档位 |
| `approvalMode` | `allow` | 默认审批应答模式 |
| `timeoutMs` | `600000` | 一轮最多等多久，超时调用返回 `pending` |
| `allowedRoots` | `[]` | 非空时，`cwd` 必须落在其中某个目录内 |
| `token` | 自动生成 | Bearer token；省略则使用生成的文件 |

## 可移植性

两半的迁移能力不同。

**MCP 服务器（`mcp/dsh-mcp.mjs`）是通用的。** 它用标准 MCP over stdio，
没有任何厂商专属逻辑，所以任何 MCP 客户端都能驱动它：Claude Code、Codex、Cursor，
或者另一个 DeepSeek Harness。它会协商协议版本（`2024-11-05`、`2025-03-26`、
`2025-06-18`），所以只支持某个版本的客户端也能拿回自己的版本。另一个 DSH 不需要
替代 shim：它的 `mcp-manager` 原生支持 stdio 与 streamable-HTTP，一条
`transport: stdio` + `command: node` + shim 路径的条目就够了。

**Host 这一半是 DeepSeek Harness 专属的，不能移植。** 它组合了 `agents`、
`agentPresets`、`permissionPresets`、`workspaceRegistry` 和 `webServer`——正是这个
组合让会话能持久化、拿到工具集、带有沙箱档位、并出现在侧边栏。驱动非 DSH 的智能体，
或者一个没装本 bundle 的 DSH，在构造上就不在范围内。

要在另一台 DSH 上复刻：复制 `plugin/`，用**插件** › **添加插件**安装，
然后让那台机器的 MCP 客户端指向 shim。

**默认同机。** shim 读 `~/.dsh/external-bridge/` 并访问 `127.0.0.1`。
`DSH_BRIDGE_URL` 与 `DSH_BRIDGE_TOKEN` 可同时覆盖两者，这是让另一个容器或主机上的
客户端连进来的方式——但插件只把路由注册在应用的监听器上，除非给
`dsh-host-webserver` 配了别的 `host`，它只绑回环地址。那条路径上 bearer token 是
明文传输的，因为本插件不加 TLS；请放在隧道或反向代理后面，不要直接暴露监听器。

## 限制

- **并非所有界面动作都暴露。** 桥接覆盖对话轮次和上面那两个策略开关；不暴露会话
  fork、标题编辑、归档、图片提示词。
- **`gui` 审批模式需要在应用里打开该会话。** 否则被转交的弹窗无处显示，这一轮会等。
- **仅限本机。** 路由注册在应用的监听器上，由 bearer token 保护。本插件自身不提供
  TLS、来源策略或限流——不要把监听器暴露到回环之外。
- **是轮次，不是流。** `ask_dsh` 在这一轮结束后才返回。MCP 上没有增量 token 流；
  想知道进度请轮询 `dsh_status`。
- **活跃 agent 常驻。** 会话会一直持有其 agent，直到插件卸载或调用 `dispose`，
  所以长对话保持快速，但占内存。
- **一次一个提示词。** 上一轮结束后，会话才接受新任务；排队是调用方的事。
- **一轮可能比 HTTP 调用更久。** `timeoutMs` 限制的是等待，不是工作本身：超过后调用
  返回 `pending: true`，这一轮继续跑。

## 说明：为什么这里没有图

本页由应用内渲染，而 DeepSeek Harness 整个安装里没有 Mermaid 渲染器，
所以这里不放图示。仓库 README 中的 Mermaid 图在 GitHub 上能正常渲染。
