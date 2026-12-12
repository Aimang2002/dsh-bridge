# dsh-bridge

Let another agent — Claude Code, Codex, any MCP client — drive DeepSeek Harness,
with the whole conversation visible in the app, openable, and interruptible.

[中文](README.md) | **English**

## Why this exists

DeepSeek Harness ships `acp` and `sdk` profiles that are **automation surfaces**: their
own process, no GUI. Their README says to avoid them when a human needs plan cards,
todos, or approval prompts. A session they create is invisible here — you wait for the
result and nothing else.

If what you want is "Claude Code hands out the work, I watch DeepSeek do it, then Claude
Code does QC and reports back", you need one of the two forms below.

```mermaid
flowchart LR
    subgraph A["Form A · ACP client"]
        A1["Your agent"] --> A2["dsh-run.mjs"] --> A3["dsh --profile acp<br/>separate process"]
        A3 -.->|"invisible in the app"| A4["a session you cannot see"]
    end
    subgraph B["Form B · Host plugin"]
        B1["Your agent"] --> B2["MCP server"] --> B3["Host plugin<br/>inside the app process"]
        B3 --> B4["a session in the sidebar"]
    end
```

| | Form A · ACP | Form B · plugin |
|---|---|---|
| Session visible in the app | no | yes |
| Can interrupt mid-run | no | yes |
| Needs Claude Code | no | no (any MCP client) |
| Setup cost | one script | install plugin + register MCP |
| Resume a thread | yes (`--session`) | yes (`sessionId`) |

## Form B: the Host plugin (recommended)

The plugin runs inside the GUI process, so `ctx.agents.create()` produces a **real host
session**: it persists, it gets the agent preset's tool set, it is attached to a
Workspace, and it therefore appears in the sidebar. You can open it, watch the tools run,
and change reasoning effort or sandbox tier at any time.

### Install

```bash
# from the market index
git+https://github.com/Aimang2002/dsh-bridge.git#84ed4d2794cd6f2d3e1f56c445a4a56a9ba646bf&path:/plugin
```

Paste that into **Plugins** › **Add plugin**, or clone the repository and point at
`plugin/` directly.

### Connect MCP

```bash
claude mcp add dsh --scope user -- node /path/to/dsh-bridge/plugin/mcp/dsh-mcp.mjs
```

The MCP server needs no arguments: it reads the endpoint file and token from
`~/.dsh/external-bridge/`, which the plugin writes on first activation (mode 0600).

### Which changes need what

| Change | How it takes effect |
|---|---|
| `plugin/index.js` (JS module) | Disable and re-enable the bundle in Plugins — it reloads the module. **No app restart needed.** |
| `cordis.patch.yml` (config) | Same toggle; verified that `timeoutMs` changed after a reload |
| `mcp/dsh-mcp.mjs` | Nothing in DSH; the MCP client spawns a fresh process on its next connection |
| `market/`, `README` | Documentation and release scripts only |

Verified: after a disable/enable cycle the new `index.js` code runs immediately and the
configuration is re-read. `/x-external/health` reports `timeoutMs` and `maxBodyBytes` in
`defaults`, so the live values can be compared directly instead of inferred from timing.

### Use

```
Use dsh to have DeepSeek implement X in /path/to/project; I'll verify when it's done.
```

### Tools

| Tool | Effect |
|---|---|
| `ask_dsh` | Create a session, run one task, return the final text and its `sessionId` |
| `continue_dsh` | Add another turn to that session, keeping history and workspace |
| `dsh_status` | Read one session's progress, tool calls, and approval log |
| `list_dsh_sessions` | List every session the bridge is driving |
| `set_dsh_effort` | Change reasoning effort, effective from the next step |
| `set_dsh_permission` | Change the sandbox tier |
| `set_dsh_approval_mode` | Choose who answers approval prompts |
| `stop_dsh` | Cancel the running turn, keeping the conversation |
| `answer_dsh` | Answer a question DSH is blocked on and let the same turn continue |
| `set_dsh_team` | Turn Agent Teams on or off (use `team: true` at creation) |

## Form A: the ACP client

`dsh-run.mjs` is a standard ACP client: it spawns `dsh --profile acp`, runs one turn, and
prints the answer.

```bash
# one task
node dsh-run.mjs --cwd /path/to/project --task "Add retry handling to src/fetch.ts, then run the tests"

# continue the same thread — this is what makes QC rounds work
node dsh-run.mjs --cwd /path/to/project --session <id> \
  --task "The first two tests pass but test_api fails; fix that"

# list resumable sessions for that workspace
node dsh-run.mjs --cwd /path/to/project --list
```

`~/.claude/agents/dsh-worker.md` is a Claude Code subagent definition that packages the
convention: dispatch to `dsh-run`, relay the answer verbatim, carry the session id back.

## Long turns

A waiting response emits a heartbeat byte every 15 seconds, so clients do not cut it off
for an idle stream. For anything long, prefer the non-blocking form:

```json
{ "task": "...", "cwd": "...", "wait": false }
```

It returns the `sessionId` with `pending: true` at once, the turn continues in DSH, and
`dsh_status` reports the result. Losing the connection never stopped the work.

## Sessions survive a reload

The registry used to be memory-only, so a reload erased every session (DSH's own logs
survived). Metadata is now written to `~/.dsh/external-bridge/sessions.json`, the list is
restored after a reload, and agents are resumed only when next used. A session that
cannot be resumed stays listed with an `error` explaining why.

## Questions do not block

DSH asks questions of its own. By default they land in the app's composer, and **unless
you open that conversation the turn just waits**.

The plugin intercepts them and hands them to the driving agent:

1. `ask_dsh` / `continue_dsh` **return immediately** with `pending: true` and `question`
2. the driving agent — or its human — decides and calls `answer_dsh`
3. the answer is released, the same turn continues, and the next stop comes back
   (an answer or another question)

So the controller can decide itself, or ask its own human — **without you watching that
conversation**.

## Images

The `images` argument on `ask_dsh` / `continue_dsh` puts pictures **directly into that
turn's context**, so the model sees them immediately instead of calling `read_image`:

```json
{ "task": "Match this design", "cwd": "/path/to/project",
  "images": [{ "path": "design.png" }] }
```

Use `path` on the same machine, base64 `data` across machines. The format is sniffed
from magic bytes, not the extension. Stay on `deepseek-flash` (it declares image input);
`deepseek-v4-pro` declares none.

The other direction is still files: DSH reports a path, you open it locally, and the
bridge returns no image bytes.

## How it works

One request in Form B:

```mermaid
sequenceDiagram
    autonumber
    participant U as You
    participant C as Claude Code
    participant M as MCP server
    participant P as DSH plugin
    participant G as DSH app

    U->>C: have DeepSeek do X
    C->>M: tools/call ask_dsh
    M->>P: POST /x-external/ask<br/>Authorization: Bearer
    P->>P: resolve preset, mount tool set
    P->>P: write sandbox tier and reasoning effort
    P-->>G: the session appears in the sidebar
    Note over P,G: from here you can open it and watch the work
    P->>P: run a turn, resolving approvals per approvalMode
    P-->>M: final text + sessionId
    M-->>C: tool result
    C->>C: read the code and run the tests itself (QC)
    C-->>U: the QC verdict
```

## Reasoning effort

Four levels: `off` / `low` / `high` / `max`. The bridge defaults to **`max`**.

The two forms differ:

- **Form B**: `agentOptions.reasoningEffort` applies at creation, and `set_dsh_effort`
  changes it later by writing the session's durable model selection.
- **Form A**: `dsh-acp`'s Config accepts only `provider` / `model` / `sessionListPageSize`
  — **there is no effort field**, so it can only be set per turn with
  `session/set_config_option`.

One trap worth remembering: **in Form A, changing the model resets effort to `high`**, so
model must be applied before effort; reorder those calls and `--effort max` loses silently.

## Permissions

DSH has two independent layers. Form B can change both.

```mermaid
flowchart TD
    S["A tool requests a sandbox escalation"] --> M{"approvalMode"}
    M -->|"allow (default)"| A["the plugin allows it"]
    M -->|"deny"| D["the plugin rejects it"]
    M -->|"gui"| G["delegate to the app's approval composer"]
    A --> RA["allowed-once<br/>recorded in approvals"]
    D --> RD["rejected"]
    G --> RG["waits for your click<br/>that session must be open"]
```

| Layer | Values | Form B | Form A |
|---|---|---|---|
| Sandbox tier | `read-only` / `workspace-write` / `danger-full-access` | `set_dsh_permission`, per session | launch-time only, **not a protocol field** |
| Approval policy | `ask` / `never` | `set_dsh_approval_mode` | `--deny` rejects everything |

**The default is `allow`, which means the driving agent answers for DSH.** Every decision
is recorded in `approvals` and readable through `dsh_status`. To change that:

- Want a **hard floor** DSH cannot escape: `read-only` + `deny`. Verified: the write is
  denied, the escalation is rejected, and no file is produced.
- Want it to stop asking: `danger-full-access`, whose policy becomes `never`.

⚠️ `gui` mode **will hang** unless you open that session in the app — the prompt only
exists inside an open conversation.

## Verified / not verified

Verified here:

- Authentication (no token / wrong token → 401, correct → 200)
- Session creation, working tool set, Workspace attachment, sidebar visibility
- All three approval modes, including the recorded decisions
- Changing reasoning effort and sandbox tier while running; invalid values rejected
- All 8 MCP tools through the **official `@modelcontextprotocol/client` 2.2.0**
- A real install from the public GitHub spec in the index, with the route live afterwards

Not verified:

- Codex / Cursor and other MCP clients (none installed here)
- Cross-machine deployment (the path exists but real network use was not exercised)
- The in-app plugin detail page (see the note below)

> **Note on diagrams:** DSH has no Mermaid renderer anywhere in its installation, so the
> in-app plugin detail document (`plugin/docs/DETAIL.md`) deliberately contains no
> diagrams. Mermaid appears only in these repository READMEs, which GitHub renders.

## Known limitations

- The plugin calls pre-1.0 internal seams (`agents.create`, `presets.mount`,
  `permissionPresets.set`, `workspaceRegistry.attachSession`), so `engines.dsh` is bounded
  to `<0.3.0`. Expect breakage on a DSH minor release.
- Bearer token only: **no TLS, no origin policy, no rate limiting**. Keep the listener on
  loopback.
- One prompt per turn; `ask_dsh` blocks until the turn closes and there is no incremental
  stream.
- A session keeps its agent resident until the plugin unloads.

## Publishing to a plugin market

DSH has **no central marketplace to submit to** — the market is a list of index URLs each
user configures. See [market/README.en.md](market/README.en.md). The index URL:

```
https://raw.githubusercontent.com/Aimang2002/dsh-bridge/main/market/index.json
```

## Layout

```
dsh-run.mjs                 Form A: the ACP client
plugin/
  index.js                  Host plugin (authenticated ingress, sessions, approvals, policy)
  mcp/dsh-mcp.mjs           MCP stdio server (8 tools)
  cordis.patch.yml          inserts the plugin row
  locale/{en,zh}.json       UI title and description
  docs/DETAIL.md            detail page (English)
  docs/DETAIL.zh.md         detail page (Chinese)
market/
  build-index.mjs           build a format-1 index
  validate.mjs              validate with DSH's own parser
  index.json                the published index
```

## License

MIT
