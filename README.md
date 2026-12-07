# dsh-bridge — let Claude Code drive DeepSeek Harness

Three pieces, one loop:

```
you → Claude Code (main, does QC) → dsh-worker subagent → dsh-run → dsh --profile acp → DeepSeek
                                                                          ↓
you ← Claude Code (verified report) ←──────── DSH's answer (verbatim) ←────┘
```

## Files

| Path | Role |
|---|---|
| `dsh-run.mjs` | ACP client CLI. Spawns `dsh --profile acp`, runs one turn, prints the answer. |
| `~/.claude/agents/dsh-worker.md` | Claude Code subagent that dispatches to `dsh-run` and reports back. |
| `~/.dsh/profiles/acp/cordis.patch.yml` | Points the `acp` profile at the same model route as the desktop profile. |

## Use it

In Claude Code, just ask — it picks the subagent up:

> 用 dsh-worker 在 /path/to/project 里实现 X，做完了我来验。

Or call the bridge directly:

```bash
node ~/Documents/deepseek-harness/dsh-bridge/dsh-run.mjs \
  --cwd /path/to/project \
  --task "Add retry handling to src/fetch.ts and run the tests."
```

Continue the same DSH thread (this is what makes QC rounds work):

```bash
node ~/Documents/deepseek-harness/dsh-bridge/dsh-run.mjs \
  --cwd /path/to/project \
  --session <id-from-stderr> \
  --task "Your fix passes the first two tests but breaks test_api. Fix that."
```

Find resumable sessions for a workspace:

```bash
node ~/Documents/deepseek-harness/dsh-bridge/dsh-run.mjs --cwd /path/to/project --list
```

## Contract

- **stdout** — the agent's final text only. `--json` switches to line-delimited events.
- **stderr** — progress (`[tool] ▶ read`, `[usage] …`) and `[dsh] session=<id>`.
- **exit** — `0` when the turn ended, `1` on abort/error/timeout.
- **permissions** — auto-allow per request, because a headless ACP turn has nobody to click. Pass `--deny` to flip it.
- **timeout** — 20 minutes per turn, `--timeout <seconds>` to change.

## Options

| Flag | Meaning |
|---|---|
| `--task <text>` | Task text; bare words are also joined. |
| `--task-file <path>` | Read the task from a file (`-` = stdin). Use this for anything long. |
| `--cwd <dir>` | Workspace the DSH session works in (required for `--list`, must match on `--session`). |
| `--session <id>` | Resume a persisted DSH session and continue the thread. |
| `--model <id>` | Switch model: `deepseek-flash` or `deepseek-v4-pro`. |
| `--effort <level>` | `off` / `low` / `high` / `max`. **Defaults to `max`.** |
| `--sandbox <mode>` | `read-only` / `workspace-write` / `danger-full-access`. |
| `--json` | Line-delimited JSON events instead of plain text. |
| `--list` | List resumable sessions for `--cwd`. |
| `--deny` | Reject permission requests instead of allowing them. |
| `--verbose` | Also surface reasoning deltas, and echo the effective knobs. |

## Reasoning effort

`dsh-acp`'s own Config accepts only `provider`, `model`, and `sessionListPageSize`,
so there is **no way to set a default effort in the profile**. Effort is applied
per turn with `session/set_config_option`, and this bridge defaults it to `max`
for every run. Override per call with `--effort`, or globally with
`DSH_BRIDGE_EFFORT=high`.

Two behaviours worth knowing:

- **Changing the model resets effort** to that model's own default (`high`). The
  bridge therefore applies model first and effort second; if you reorder those
  calls, `--effort max` silently loses.
- Effort is recorded in the session's model selection, so `--session` resumes
  inherit it and `--effort` re-applies on top.

## Permissions

DSH has two independent layers, and ACP only exposes one of them.

| Layer | Values | How to set it over ACP |
|---|---|---|
| Sandbox tier | `read-only` · `workspace-write` · `danger-full-access` | `--sandbox`, which sets `DSH_PERMISSION_MODE` on the child. **Not a protocol field.** |
| Approval policy | `ask` · `never` | The `ask` path becomes ACP `session/request_permission`; the bridge answers it (`--deny` to reject). |

`DSH_PERMISSION_MODE` also derives the approval policy: `danger-full-access`
forces `never`, every other tier is `ask`.

**The bridge defaults to allowing every escalation.** That means the sandbox tier
alone is advisory: DSH can be denied a write and then retry it with wider access,
and the bridge will say yes. Demonstrated — with the default settings, a task told
to write outside its workspace succeeded. So:

- Want DSH to stay in its workspace? It already does; you do not need anything.
- Want a **hard floor** that DSH cannot escape? Pin the tier *and* refuse
  escalation: `--sandbox read-only --deny`. Verified: the write is denied, the
  escalated retry is rejected, and no file is created.
- Want DSH to stop asking? `--sandbox danger-full-access` (policy becomes `never`).

Deny mode is what you want when Claude Code is reviewing untrusted or generated
work and should not be able to touch anything outside the workspace.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `DSH_APP` | `/Applications/DeepSeek Harness.app` | Desktop bundle to launch the CLI from. |
| `DSH_BRIDGE_PROFILE` | `acp` | Which DSH profile to boot. |
| `DSH_BRIDGE_PERMISSION` | allow | `deny` behaves like `--deny`. |
| `DSH_BRIDGE_EFFORT` | `max` | Default reasoning effort. |
| `DSH_BRIDGE_SANDBOX` | unset | Default sandbox tier. |
| `DSH_BRIDGE_CMD` / `DSH_BRIDGE_ARGS` | — | Escape hatch: run a different `dsh` executable. |

## Things worth knowing

- **This is a separate process, separate session.** DSH started here cannot see the
  DSH chat you have open in the GUI. Only `--cwd` and the task text carry over.
- **One prompt per turn.** ACP settles only after DSH's root agent *and* every
  descendant finish, so a single call can be long. Raise `--timeout` for big jobs.
- **The model route must match the desktop profile.** The desktop points
  `llm-deepseek` at a specific `baseURL`; `acp` does not inherit it. If you change
  the desktop route, change `~/.dsh/profiles/acp/cordis.patch.yml` too, or DSH
  authenticates your key against the wrong origin.
- **`read`/`write`/`bash` are DSH's tools.** DSH decides how to work; the subagent
  only relays. Do not let it re-do the task itself.
- **No GUI features.** No plan cards, todos, or approval dialogs over ACP. That is
  by design: `dsh-acp` is the automation-only surface.

## The plugin form (preferred)

`dsh-run.mjs` above spawns a separate ACP process, so nothing it does is visible in
the app. The plugin under `plugin/` runs inside the desktop host instead: sessions it
creates are real host sessions, attached to a Workspace and visible in the sidebar.

See `plugin/docs/DETAIL.md` for behaviour, configuration, and limits.

### Portability

The MCP server half is generic standard MCP: any MCP client can drive it, and a
second DeepSeek Harness reaches it through its own `mcp-manager`. The Host half
is DeepSeek-Harness-specific and must be installed on whichever DSH you want to
drive. Both halves assume the same machine unless `DSH_BRIDGE_URL` and
`DSH_BRIDGE_TOKEN` are set.
