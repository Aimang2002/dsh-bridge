# External agent bridge

Let another agent — Claude Code, Codex, or any script — drive a DeepSeek Harness
conversation that stays visible in this app.

**English** | [中文](DETAIL.zh.md)

## What makes this different from the ACP and SDK profiles

Those profiles are automation surfaces. They run in their own process, they have
no GUI, and their README explicitly says to avoid them when a human needs to see
plan cards, todos, or approval prompts. A session they create is invisible here.

This plugin runs inside the desktop host instead, so every session it creates is a
normal host session: it persists, it is attached to the Workspace for its
directory, and it appears in the sidebar, where you can open it and watch the
tools run.

## Setup

1. Enable **External agent bridge** in Plugins. The Host half activates through HMR.
2. The plugin writes `~/.dsh/external-bridge/endpoint.json` (port and route prefix)
   and mints `~/.dsh/external-bridge/token` (mode 0600) on first activation.
3. Point your MCP client at the bundled server:

```bash
claude mcp add dsh -- node /path/to/plugin/mcp/dsh-mcp.mjs
```

The MCP server needs no arguments: it reads the endpoint and token from
`~/.dsh/external-bridge/`. Set `DSH_BRIDGE_URL` and `DSH_BRIDGE_TOKEN` to
override that when the app runs with a different harness home.

## Tools

| Tool | Effect |
|---|---|
| `ask_dsh` | Create a session, run one task, return the answer and its session id. |
| `continue_dsh` | Send another turn to that session, keeping history and workspace. |
| `dsh_status` | Read progress: answer so far, running or idle, tools, approvals. |
| `list_dsh_sessions` | List every session this bridge is driving. |
| `set_dsh_effort` | Change reasoning effort, effective from the next step. |
| `set_dsh_permission` | Change the sandbox tier for that session. |
| `set_dsh_approval_mode` | Choose who answers approval prompts. |
| `stop_dsh` | Cancel the running turn, keeping the conversation. |
| `answer_dsh` | Answer a question DSH is blocked on and let the same turn continue. |
| `set_dsh_team` | Turn Agent Teams on or off for a session (prefer at creation) |

## Images

`ask_dsh` and `continue_dsh` accept an `images` array. Those images are placed
**directly into the turn's context**, so the model sees them from the start instead of
deciding to call `read_image`. Two forms:

- `{"path": "shot.png"}` — for a client on the same machine; relative paths resolve
  against `cwd`
- `{"data": "<base64>"}` — for a client that has bytes but no path

The format is determined from the **magic bytes** (PNG / JPEG / WebP / GIF), never the
file extension, so a renamed file is rejected here with a clear message rather than
deep inside storage. Limits follow the attachment service defaults: 50 MiB per image,
20 images and 200 MiB per message.

The model route must declare image input. The bundled catalogue gives
`deepseek-flash` `inputModalities: ['text', 'image']`; `deepseek-v4-pro` declares
**no** modalities, so images may be refused there — stay on flash when you need to show
pictures.

In the other direction DSH still produces files: it reports a path and the client opens
it locally. The bridge does not return image bytes.

## Approvals

Three modes, per session, changeable while it runs:

- **allow** (default) — the driving agent answers every prompt with `allowed-once`.
  Each decision is recorded in the session's `approvals` list, so what was
  auto-approved stays auditable from `dsh_status`.
- **deny** — every prompt is rejected. Pair with `read-only` when the driver must
  not be able to widen its own sandbox.
- **gui** — the plugin delegates with `next()`, so the prompt reaches this app's
  normal approval composer and the human answers it. **The session must be open in
  this app for the prompt to be visible**; otherwise the request simply waits and
  the turn stalls. Use `gui` only when you are watching the conversation.

The answerer runs ahead of the composed GUI answerer. Without that ordering, a
bridge session's approval is claimed by the GUI path — which then waits for a
browser that a headless run never opens — and the turn hangs indefinitely.

## Agent Teams

DSH ships **Agent Teams**: a subagent tree sharing one durable task board
(`@deepseek-ai/dsh-agent-team`) with `team_task_create`, `team_task_list`,
`team_task_get`, and `team_task_update`. It is **off by default** in DSH and enabled per
session.

This plugin can turn it on from the bridge side:

```json
{ "task": "...", "cwd": "...", "team": true }
```

The four tools are then available from the model's first step, subagents inherit the
mode, and the app's Agent Teams panel shows the same board.

**Enable it when the session is created.** Turning Team *off* mid-session works — the
tools disappear on the next step — but turning it *on* mid-session does not add them:
Team tools enter the agent's tool view at creation. Start a session with `team: true`
to use the board.

The `/team` route returns a `note` saying so when asked to enable mid-session.

Evidence: created with team → the model listed and successfully called all four tools;
enabled mid-session → tools missing; disabled mid-session → tools disappeared.


## Long turns and connection liveness

A long job used to look like it had failed: the caller reported a connection error while
DSH finished the work anyway. Two independent causes:

**1. A silent response stream.** `/ask` wrote nothing while waiting, and clients enforce an
idle-stream deadline (Claude Code's own default is three minutes). On expiry the caller
reports a connection failure while the turn keeps running. A waiting response now emits a
space every `heartbeatMs` (15 s by default) — leading whitespace is legal JSON, so the
final payload parses unchanged.

**2. The client's own MCP timeout.** Even with heartbeats, holding a call open for many
minutes can be cut off by the client's MCP tool timeout. Requests accept `wait: false`:
the session is created and the turn queued, then the call **returns immediately** and the
work continues in DSH. Poll `dsh_status` for the result. Use this for long jobs.

```json
// returns at once
{ "task": "...", "cwd": "...", "wait": false }
// → { "sessionId": "...", "pending": true }
```

**The work never depends on the connection staying alive.** Dropping it does not stop DSH;
the session and its result live in `~/.dsh/external-bridge/sessions.json` and DSH's own log.


## Sessions survive a reload

The bridge registry used to live only in memory, so any plugin reload — a config
edit, a disable/enable cycle, installing another bundle — erased every session from
the list even though DSH's own logs were intact. Now:

- metadata is written to `~/.dsh/external-bridge/sessions.json` on every change
- reactivation **restores the list**, with entries marked `restored: true`
- the agent is **resumed on first use** (`followup`, `answer`, or `resume`), so history
  is preserved without spinning up thirty agents just to render a list
- a session that cannot be resumed is **still listed**, with the reason in `error`
- a damaged registry is never overwritten, so the ids remain recoverable

`restored: true` means "no live agent yet", not "the session is gone".


## Questions (`ask_user_question`)

DSH asks questions of its own. They arrive as `user-questions/request`, the same
waterfall shape as approvals, but by default they land in the app's composer — and if
you never open that conversation, the turn simply waits.

The plugin intercepts them and hands them back to the driving agent:

1. `ask_dsh` / `continue_dsh` **return immediately** with `pending: true` and
   `question: { callId, questions: [...] }` instead of blocking
2. the driving agent — or its human — decides, then calls `answer_dsh`
3. the answer is released, the same turn continues, and `answer_dsh` returns the next
   stop: the final answer, or another question

```json
// ask_dsh result
{ "sessionId": "...", "pending": true,
  "question": { "questions": [
    { "id": "color_preference",
      "question": "Which colour do you prefer, red or blue?",
      "options": [ { "label": "Red" }, { "label": "Blue" } ] } ] } }

// answer_dsh call
{ "sessionId": "...", "answers": { "color_preference": "Blue" } }
```

Answer shapes: a string selects one option label, an array selects several, and
`{"selected": [...], "custom": "..."}` adds free text.

**Every question id needs an answer.** A missing id is a 400 naming which one; an
unknown id is also named. Calling `answer_dsh` with nothing parked returns 409.

The `gui` approval mode still exists: it deliberately hands the decision to a human, the
opposite of not blocking, so use it only while you are watching that conversation.


## Reasoning effort

Applied at creation and changeable afterwards through `set_dsh_effort`, which
writes the session's durable model selection. Unlike the ACP profile — where effort
had to be re-applied after every model change because the option is re-derived —
this path has no such trap: the selection is recorded per session.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `basePath` | `/x-external` | Route prefix on the app's own HTTP listener. |
| `provider` | `deepseek-official` | Provider route for created sessions. |
| `model` | `deepseek-flash` | Default model. |
| `effort` | `max` | Default reasoning effort. |
| `permission` | `workspace-write` | Default sandbox tier. |
| `approvalMode` | `allow` | Default approval answering mode. |
| `timeoutMs` | `600000` | How long one turn may take before the call returns `pending`. |
| `allowedRoots` | `[]` | When non-empty, `cwd` must fall inside one of these directories. |
| `token` | generated | Bearer token; omit to use the generated file. |

## Portability

The two halves move differently.

**The MCP server (`mcp/dsh-mcp.mjs`) is generic.** It speaks standard MCP over
stdio and contains no vendor-specific logic, so any MCP client can drive it:
Claude Code, Codex, Cursor, or another DeepSeek Harness. It negotiates the
protocol revision (`2024-11-05`, `2025-03-26`, `2025-06-18`), so a client that
only speaks one revision still gets its own back. A second DSH needs no shim
alternatives: its `mcp-manager` owns stdio and streamable-HTTP servers, so one
entry with `transport: stdio`, `command: node` and the shim's path is enough.

**The Host half is DeepSeek-Harness-specific and does not port.** It composes
`agents`, `agentPresets`, `permissionPresets`, `workspaceRegistry` and
`webServer` — that combination is what makes a session persist, get a tool set,
carry a sandbox tier, and appear in a sidebar. Driving a non-DSH agent, or a DSH
without this bundle installed, is out of scope by construction.

To replicate on another DSH installation, copy `plugin/`, install it with
**Plugins** › **Add plugin**, then point that machine's MCP client at the shim.

**Same machine by default.** The shim reads `~/.dsh/external-bridge/` and calls
`127.0.0.1`. `DSH_BRIDGE_URL` and `DSH_BRIDGE_TOKEN` override both, which is how
a client in another container or on another host reaches the bridge — but the
plugin only registers routes on the app's listener, which binds loopback unless
`dsh-host-webserver` is given a different `host`. That path carries the bearer
token in clear text, because this plugin adds no TLS; put it behind a tunnel or
reverse proxy rather than exposing the listener directly.

## Limitations

- **Not every GUI action is exposed.** The bridge covers conversation turns and
  the two policy knobs; it does not expose session forking, title editing,
  archiving, or image prompts.
- **`gui` approval mode needs the app open on that session.** The delegated prompt
  has nowhere to appear otherwise, and the turn waits.
- **Local only.** Routes are registered on the app's listener and protected by a
  bearer token. This plugin does not add TLS, origin policy, or rate limiting of
  its own — do not expose the listener beyond loopback.
- **Turns, not streams.** `ask_dsh` returns once the turn closes. There is no
  incremental token stream over MCP; poll `dsh_status` for progress.
- **Live agents stay resident.** A session keeps its agent until the plugin
  unloads or `dispose` is called, so long conversations stay fast but hold memory.
- **One prompt at a time.** A session accepts a new task only after its previous
  turn ended; queueing more work is the caller's job.
- **A turn can outlive the HTTP call.** `timeoutMs` bounds the wait, not the work:
  past it the call returns `pending: true` and the turn keeps running.

## Note: no diagrams here

This page is rendered inside the app, and the DeepSeek Harness installation has no
Mermaid renderer anywhere, so it carries no diagrams. The Mermaid graphs in the
repository README render on GitHub.
