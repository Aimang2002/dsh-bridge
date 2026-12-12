# dsh-bridge

让别的智能体（Claude Code、Codex、任何 MCP 客户端）驾驭 DeepSeek Harness，
而且整个对话在界面里看得见、点得进去、随时能插手。

**中文** | [English](README.en.md)

## 为什么需要它

DeepSeek Harness 自带的 `acp` 和 `sdk` profile 是**纯自动化接口**：独立进程、没有界面。
它们的 README 明确写着，需要人看计划卡片、todo、审批弹窗时请避开。
这样起的会话在应用里是看不见的——你只能等结果。

如果你想要的是「Claude Code 派活，我全程看着 DeepSeek 干活，做完 Claude Code 品控再报给我」，
那就需要下面两种形态中的一种。

```mermaid
flowchart LR
    subgraph A["形态 A · ACP 客户端"]
        A1["你的智能体"] --> A2["dsh-run.mjs"] --> A3["dsh --profile acp<br/>独立进程"]
        A3 -.->|"界面里看不到"| A4["看不见的会话"]
    end
    subgraph B["形态 B · Host 插件"]
        B1["你的智能体"] --> B2["MCP 服务器"] --> B3["Host 插件<br/>跑在应用进程内"]
        B3 --> B4["侧边栏可见的会话"]
    end
```

| | 形态 A · ACP | 形态 B · 插件 |
|---|---|---|
| 会话在界面可见 | 否 | 是 |
| 能中途插手 | 否 | 是 |
| 依赖 Claude Code | 否 | 否（只要 MCP 客户端） |
| 接入成本 | 一个脚本 | 装插件 + 注册 MCP |
| 会话能否续 | 是（`--session`） | 是（`sessionId`） |

## 形态 B：Host 插件（推荐）

插件跑在 GUI 进程里，`ctx.agents.create()` 造出来的是**真正的宿主会话**：会持久化、
挂上 agent preset 的工具集、绑定到 Workspace，因此出现在侧边栏。你可以点进去看它调工具，
也可以随时改思考等级和沙箱档位。

### 安装

```bash
# 从插件市场索引安装
git+https://github.com/Aimang2002/dsh-bridge.git#84ed4d2794cd6f2d3e1f56c445a4a56a9ba646bf&path:/plugin
```

或者把上面这串贴进 **插件** › **添加插件**。

**本机开发用本地链接安装**，改完不必重启应用：

```bash
# profile 里记录为 link:，指向本目录
# 在插件页把 plugin/ 目录加进来即可，或：
#   plugin_manager install_bundle <本仓库绝对路径>/plugin
```

用 link 安装时 `~/.dsh/profiles/desktop/node_modules/@local/dsh-external-bridge`
是指向本目录的符号链接，所以编辑 `plugin/index.js` 就是编辑实际运行的代码。

### 改完怎么让它生效

| 改动 | 生效方式 |
|---|---|
| `plugin/index.js`（JS 模块） | 插件页**禁用再启用**该 bundle —— 会重新加载模块，**不用重启应用** |
| `cordis.patch.yml`（配置） | 同样禁用再启用；已实测 `timeoutMs` 重载后变为新值 |
| `mcp/dsh-mcp.mjs` | 不涉及 DSH；MCP 客户端下次连上来会拉起新进程 |
| `market/`、`README` | 只是文档与发布脚本，不影响运行 |

已验证：禁用再启用后 `index.js` 的新代码立即生效，且配置被重新读取
（`/x-external/health` 的 `defaults` 会报告 `timeoutMs` 和 `maxBodyBytes`，
可以直接对照运行时值，不必靠时间推断）。
换成 git spec 安装则会变成独立副本，本地改动不再生效。

### 接入 MCP

```bash
claude mcp add dsh --scope user -- node /path/to/dsh-bridge/plugin/mcp/dsh-mcp.mjs
```

MCP 服务器不需要参数：它从 `~/.dsh/external-bridge/` 读端点文件和 token（插件首次激活时生成，权限 0600）。

### 用

```
用 dsh 让 DeepSeek 在 /path/to/project 里实现 X，做完了我来验。
```

### 工具

| 工具 | 作用 |
|---|---|
| `ask_dsh` | 建会话跑一个任务，返回最终文本和 `sessionId` |
| `continue_dsh` | 往同一会话追加一轮，保留历史和工作目录 |
| `dsh_status` | 读某个会话的进度、工具调用、审批记录 |
| `list_dsh_sessions` | 列出桥接正在驱动的全部会话 |
| `set_dsh_effort` | 改思考等级，下一步起生效 |
| `set_dsh_permission` | 改沙箱档位 |
| `set_dsh_approval_mode` | 改审批由谁应答 |
| `stop_dsh` | 取消当前这一轮，保留会话 |
| `answer_dsh` | 回答 DSH 正在等的问题，让同一轮继续 |
| `set_dsh_team` | 开/关智能体团队（需创建时指定 `team: true`） |

## 形态 A：ACP 客户端

`dsh-run.mjs` 是标准 ACP 客户端：它 spawn `dsh --profile acp`，跑一轮，打印答复。

```bash
# 跑一个任务
node dsh-run.mjs --cwd /path/to/project --task "给 src/fetch.ts 加重试，然后跑测试"

# 续同一个线程（品控往返靠这个）
node dsh-run.mjs --cwd /path/to/project --session <id> \
  --task "前两个测试过了，但 test_api 挂了，修掉"

# 列出该工作目录下可续的会话
node dsh-run.mjs --cwd /path/to/project --list
```

`~/.claude/agents/dsh-worker.md` 是一个 Claude Code 子智能体定义，把「派给 dsh-run、原样带回、带 sessionId」这套约定封装好了。

## 长任务

等待中的响应每 15 秒发一个心跳字节，客户端不会因为"流空闲"而超时断开。
但更稳的做法是长任务用非阻塞模式：

```json
{ "task": "...", "cwd": "...", "wait": false }
```

立即返回 `sessionId` 和 `pending: true`，任务在 DSH 里继续跑，之后用 `dsh_status` 查结果。
连接断了也不影响任务继续——它从不依赖连接存活。

## 会话不会消失

之前桥接的会话表只在内存里，插件一重载会话就全没了（DSH 自己的日志其实还在）。
现在元数据落盘到 `~/.dsh/external-bridge/sessions.json`，重载后**列表自动恢复**，
agent 在下次用到时才 resume，历史完整。恢复失败的会话仍留在列表里并带 `error`。

## 提问不阻塞

DSH 自己也会问问题（`ask_user_question`）。默认它会落在应用的问答界面，
**你不打开那个会话，这一轮就一直等**。

现在插件把它截下来交回驱动方：

1. `ask_dsh` / `continue_dsh` **立刻返回**，带 `pending: true` 和 `question`
2. 驱动方或它的主人决定后调 `answer_dsh`
3. 答案交回去，同一轮继续，返回下一站（最终答复或下一个问题）

所以主会话能拿到问题自己判断；判断不了就让主会话来问你——**不需要你去看那个会话**。

## 图片

`ask_dsh` / `continue_dsh` 的 `images` 参数会把图片**直接放进这一轮上下文**，
模型一开始就看得到，不需要它自己调 `read_image`：

```json
{ "task": "照这张图改", "cwd": "/path/to/project",
  "images": [{ "path": "design.png" }] }
```

同机用 `path`，跨机用 `base64` 的 `data`。格式按字节魔数判定，不看扩展名。
需要看图时留在 `deepseek-flash`（它声明了图片输入）；`deepseek-v4-pro` 没声明。

反方向仍是文件：DSH 产出图片给你路径，你在本地打开，桥接不回传图片字节。

## 工作原理

形态 B 的一轮请求：

```mermaid
sequenceDiagram
    autonumber
    participant U as 你
    participant C as Claude Code
    participant M as MCP 服务器
    participant P as DSH 插件
    participant G as DSH 界面

    U->>C: 让 DeepSeek 做 X
    C->>M: tools/call ask_dsh
    M->>P: POST /x-external/ask<br/>Authorization: Bearer
    P->>P: 解析 preset、挂载工具集
    P->>P: 写入沙箱档位与思考等级
    P-->>G: 会话出现在侧边栏
    Note over P,G: 这一步起，你可以点进去看它干活
    P->>P: 跑一轮，按 approvalMode 处理审批
    P-->>M: 最终文本 + sessionId
    M-->>C: 工具结果
    C->>C: 自己读代码、跑测试做品控
    C-->>U: 品控结论
```

## 思考等级

四档：`off` / `low` / `high` / `max`，桥接默认 **`max`**。

两种形态路径不同：

- **形态 B**：`agentOptions.reasoningEffort` 在创建时生效，之后用 `set_dsh_effort` 改，
  写进会话的持久化 model selection。
- **形态 A**：`dsh-acp` 的 Config 只接受 `provider` / `model` / `sessionListPageSize`，
  **没有 effort 字段**，只能每轮用 `session/set_config_option` 设。

有个坑值得记：**形态 A 里换模型会把思考等级重置成 `high`**，所以必须先设模型、后设思考，
顺序反了 `--effort max` 会静默失效。

## 权限

DSH 有两层互相独立的东西，形态 B 两层都能改。

```mermaid
flowchart TD
    S["工具请求一次沙箱升级"] --> M{"approvalMode"}
    M -->|"allow（默认）"| A["插件直接放行"]
    M -->|"deny"| D["插件直接拒绝"]
    M -->|"gui"| G["转交界面审批器"]
    A --> RA["allowed-once<br/>记入 approvals"]
    D --> RD["rejected"]
    G --> RG["等你点<br/>会话必须开着"]
```

| 层 | 取值 | 形态 B | 形态 A |
|---|---|---|---|
| 沙箱档位 | `read-only` / `workspace-write` / `danger-full-access` | `set_dsh_permission`，会话级 | 只能启动时定，**不是协议字段** |
| 审批策略 | `ask` / `never` | `set_dsh_approval_mode` | `--deny` 拒绝一切 |

**默认是 `allow`，意味着驱动方会替 DSH 批权限。** 每次决定都记进 `approvals`，`dsh_status` 查得到。
不想这样：

- 想要**硬地板**（DSH 逃不出去）：`read-only` + `deny`。已验证：写入被拒、升级请求被驳回、文件不产生。
- 想让它别问：`danger-full-access`，策略自动变成 `never`。

⚠️ `gui` 模式**会挂住**，除非你在应用里打开那个会话——弹窗只存在于已打开的会话里。

## 已验证 / 未验证

实测通过：

- 鉴权（无 token / 错 token → 401，正确 → 200）
- 会话创建、工具集正常、Workspace 归属、侧边栏可见
- 三种审批模式的行为与记账
- 运行中改思考等级与沙箱档位，非法值被拒
- 8 个 MCP 工具经**官方 `@modelcontextprotocol/client` 2.2.0** 全部通过
- 从公网 GitHub 按索引里的 spec 真实安装，装完路由可用

未验证：

- Codex / Cursor 等其它 MCP 客户端（本机没装）
- 跨机器部署（路径已留，但没实测过真实网络）
- 应用内的插件详情页（**DSH 没有 Mermaid 渲染器**，只能看文本）

## 已知限制

- 插件调用的是预发布期的内部接缝（`agents.create`、`presets.mount`、`permissionPresets.set`、
  `workspaceRegistry.attachSession`），所以 `engines.dsh` 限定 `<0.3.0`，DSH 小版本升级可能失效。
- 只做 bearer token，**没有 TLS、没有来源检查、没有限流**，监听器应留在 loopback。
- 一轮一个提示词，`ask_dsh` 是阻塞等这一轮结束，没有增量流。
- 会话的 agent 常驻内存，直到插件卸载。

## 发布到插件市场

DSH **没有可以提交的中央市场**。插件市场是用户自己填的索引 URL 列表。
详见 [market/README.md](market/README.md)，索引地址：

```
https://raw.githubusercontent.com/Aimang2002/dsh-bridge/main/market/index.json
```

## 目录结构

```
dsh-run.mjs                 形态 A：ACP 客户端
plugin/
  index.js                  Host 插件（认证入站、建会话、审批、权限）
  mcp/dsh-mcp.mjs           MCP stdio 服务器（8 个工具）
  cordis.patch.yml          插入插件行
  locale/{en,zh}.json       界面标题与描述
  docs/DETAIL.md            详情页（英文）
  docs/DETAIL.zh.md         详情页（中文）
market/
  build-index.mjs           生成格式 1 索引
  validate.mjs              用 DSH 官方解析器校验
  index.json                线上索引
```

## 许可

MIT
