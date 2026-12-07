#!/usr/bin/env node
/**
 * dsh-run — drive a DeepSeek Harness agent over ACP from a non-ACP client
 * (Claude Code, Codex, any script) and print its answer.
 *
 *   node dsh-run.mjs --task "run the tests and summarise failures"
 *   node dsh-run.mjs --session <id> --task "now fix the two you found"
 *   node dsh-run.mjs --list
 *
 * stdout  : the agent's final text (or line-JSON with --json)
 * stderr  : progress + `[dsh] session=<id>` so callers can continue the thread
 * exit    : 0 on end_turn/max_tokens, 1 otherwise
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// ---------------------------------------------------------------- arguments

const argv = process.argv.slice(2)
const opt = {
  task: null,
  taskFile: null,
  cwd: process.cwd(),
  session: null,
  model: null,
  effort: process.env.DSH_BRIDGE_EFFORT ?? 'max',
  sandbox: process.env.DSH_BRIDGE_SANDBOX ?? null,
  timeout: 20 * 60 * 1000,
  json: false,
  list: false,
  allow: process.env.DSH_BRIDGE_PERMISSION !== 'deny',
  verbose: false,
}

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  const take = () => {
    const v = argv[++i]
    if (v === undefined) fail(`missing value for ${a}`)
    return v
  }
  switch (a) {
    case '--task': opt.task = take(); break
    case '--task-file': opt.taskFile = take(); break
    case '--cwd': opt.cwd = take(); break
    case '--session': opt.session = take(); break
    case '--model': opt.model = take(); break
    case '--effort': case '--reasoning-effort': opt.effort = take(); break
    case '--sandbox': case '--permission-mode': opt.sandbox = take(); break
    case '--timeout': opt.timeout = Number(take()) * 1000; break
    case '--json': opt.json = true; break
    case '--list': opt.list = true; break
    case '--deny': opt.allow = false; break
    case '--verbose': opt.verbose = true; break
    case '-h': case '--help': usage(); process.exit(0); break
    default:
      if (a.startsWith('-')) fail(`unknown option ${a}`)
      opt.task = opt.task ? `${opt.task} ${a}` : a
  }
}

function usage() {
  process.stdout.write(`dsh-run — drive DeepSeek Harness over ACP

  --task <text>        task/prompt to send (positional words also accepted)
  --task-file <path>   read the task from a file ("-" for stdin)
  --cwd <dir>          workspace for the DSH session (default: current dir)
  --session <id>       resume an existing DSH session and continue the thread
  --model <id>         override the model for this session
  --effort <level>     off | low | high | max (default: max)
  --sandbox <mode>     read-only | workspace-write | danger-full-access
                       sets DSH_PERMISSION_MODE for the DSH process
  --timeout <seconds>  hard cap for the whole turn (default: 1200)
  --json               emit line-delimited JSON events instead of plain text
  --list               list resumable sessions for --cwd, then exit
  --deny               answer permission requests with reject (default: allow)
  --verbose            also surface reasoning deltas on stderr

env: DSH_APP (default "/Applications/DeepSeek Harness.app"),
     DSH_BRIDGE_PROFILE (default "acp"), DSH_BRIDGE_PERMISSION=deny,
     DSH_BRIDGE_EFFORT (default "max"), DSH_BRIDGE_SANDBOX,
     DSH_BRIDGE_CMD / DSH_BRIDGE_ARGS to override the launch command.
`)
}

function fail(message, code = 1) {
  process.stderr.write(`dsh-run: ${message}\n`)
  process.exit(code)
}

if (opt.taskFile) {
  opt.task = opt.taskFile === '-'
    ? fs.readFileSync(0, 'utf8')
    : fs.readFileSync(opt.taskFile, 'utf8')
}

if (!opt.list && !opt.task) fail('nothing to do: pass --task, --task-file or --list')

if (!fs.existsSync(opt.cwd)) fail(`workspace does not exist: ${opt.cwd}`)
opt.cwd = fs.realpathSync(opt.cwd)

const EFFORTS = ['off', 'low', 'high', 'max']
if (opt.effort && !EFFORTS.includes(opt.effort)) {
  fail(`--effort must be one of ${EFFORTS.join(', ')} (got "${opt.effort}")`)
}

const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access']
if (opt.sandbox && !SANDBOXES.includes(opt.sandbox)) {
  fail(`--sandbox must be one of ${SANDBOXES.join(', ')} (got "${opt.sandbox}")`)
}

// ------------------------------------------------------------ launch target

function launchTarget() {
  const override = process.env.DSH_BRIDGE_CMD
  if (override) {
    return {
      cmd: override,
      args: process.env.DSH_BRIDGE_ARGS ? process.env.DSH_BRIDGE_ARGS.split(' ') : [],
      env: {},
    }
  }

  const app = process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app'
  const exe = path.join(app, 'Contents', 'MacOS', 'DeepSeek Harness')
  const cli = path.join(
    app, 'Contents', 'Resources', 'app.asar', 'dsh', 'node_modules',
    '@deepseek-ai', 'dsh', 'lib', 'bin.js',
  )

  // Desktop channel: the Electron binary runs the packaged CLI with node semantics.
  if (fs.existsSync(exe)) {
    return { cmd: exe, args: [cli], env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  // npm / global install: plain `dsh` on PATH.
  return { cmd: 'dsh', args: [], env: {} }
}

const profile = process.env.DSH_BRIDGE_PROFILE ?? 'acp'
const target = launchTarget()

// The sandbox tier is a process-level setting in DSH, not an ACP protocol field,
// so the only way to pick it from here is to hand it to the child at launch.
const childEnv = { ...process.env, ...target.env }
if (opt.sandbox) childEnv.DSH_PERMISSION_MODE = opt.sandbox

const child = spawn(target.cmd, [...target.args, '--profile', profile], {
  env: childEnv,
  stdio: ['pipe', 'pipe', 'pipe'],
})

// ------------------------------------------------------------- JSON-RPC core

let nextId = 1
const pending = new Map()
let assistantText = ''
let thoughtText = ''
let stopReason = null
let sessionId = opt.session
let finished = false

function send(method, params) {
  const id = nextId++
  const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
  write({ jsonrpc: '2.0', id, method, params })
  return reply
}

function write(message) {
  if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n')
}

function respond(id, result) {
  write({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } })
}

function log(line) {
  if (opt.json) emit({ type: 'log', message: line })
  else process.stderr.write(line + '\n')
}

function emit(event) {
  process.stdout.write(JSON.stringify(event) + '\n')
}

const deadline = setTimeout(() => {
  log(`[dsh] timeout after ${opt.timeout / 1000}s — cancelling`)
  if (sessionId) send('session/cancel', { sessionId }).catch(() => {})
  setTimeout(() => finish(1, 'timeout'), 1500)
}, opt.timeout)

// ------------------------------------------------------------------- updates

function onUpdate(params) {
  const u = params?.update
  if (!u || typeof u !== 'object') return

  switch (u.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = u.content?.type === 'text' ? u.content.text : ''
      if (!text) return
      assistantText += text
      if (opt.json) emit({ type: 'text', text })
      break
    }
    case 'agent_thought_chunk': {
      const text = u.content?.type === 'text' ? u.content.text : ''
      if (!text) return
      thoughtText += text
      if (opt.verbose) log(`[think] ${text.trimEnd()}`)
      break
    }
    case 'tool_call': {
      const title = u.title ?? u.kind ?? 'tool'
      log(`[tool] ▶ ${title}`)
      if (opt.json) emit({ type: 'tool', id: u.toolCallId, title, status: u.status })
      break
    }
    case 'tool_call_update': {
      if (u.status === 'completed' || u.status === 'failed') {
        const title = u.title ?? u.toolCallId ?? 'tool'
        log(`[tool] ${u.status === 'failed' ? '✗' : '✓'} ${title}`)
      }
      if (opt.json) emit({ type: 'tool-update', id: u.toolCallId, status: u.status, title: u.title })
      break
    }
    case 'plan': {
      const entries = Array.isArray(u.entries) ? u.entries.length : 0
      log(`[plan] ${entries} step(s)`)
      if (opt.json) emit({ type: 'plan', entries: u.entries })
      break
    }
    case 'usage_update': {
      if (u.used != null) log(`[usage] ${u.used}${u.size ? ` / ${u.size}` : ''} tokens`)
      if (opt.json) emit({ type: 'usage', used: u.used, size: u.size })
      break
    }
    default:
      if (opt.verbose) log(`[update] ${u.sessionUpdate}`)
  }
}

// ------------------------------------------------------------ inbound frames

let buffer = ''
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) onFrame(line)
  }
})

function onFrame(line) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    log(`[dsh] non-protocol stdout: ${line.slice(0, 200)}`)
    return
  }

  // Response to one of our requests.
  if (message.id !== undefined && message.method === undefined) {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message ?? 'rpc error'))
    else entry.resolve(message.result)
    return
  }

  // Server → client request.
  if (message.method) {
    if (message.id === undefined) {
      if (message.method === 'session/update') onUpdate(message.params)
      return
    }
    handleServerRequest(message)
  }
}

function handleServerRequest(message) {
  if (message.method === 'session/request_permission') {
    const options = message.params?.options ?? []
    const wanted = opt.allow ? 'allow' : 'reject'
    const chosen = options.find((o) => String(o.kind ?? '').startsWith(wanted))
      ?? options.find((o) => String(o.optionId ?? '').startsWith(wanted))
    if (!chosen) return respond(message.id, { outcome: { outcome: 'cancelled' } })
    const title = message.params?.toolCall?.title ?? 'tool'
    log(`[permission] ${opt.allow ? 'allow' : 'reject'} → ${title}`)
    return respond(message.id, {
      outcome: { outcome: 'selected', optionId: chosen.optionId },
    })
  }
  respondError(message.id, -32601, `unsupported server request: ${message.method}`)
}

child.stderr.on('data', (chunk) => {
  const text = chunk.toString('utf8').trimEnd()
  if (text) process.stderr.write(text.replace(/^/gm, '[dsh] ') + '\n')
})

child.on('error', (error) => fail(`cannot launch ${target.cmd}: ${error.message}`))

child.on('exit', (code) => {
  if (finished) return
  finish(1, `DSH exited early (code ${code})`)
})

// ------------------------------------------------------------ config helpers

/** Walk a select option (flat, or grouped under `options[].group`) into a flat list. */
function flattenOptions(option) {
  if (!option || !Array.isArray(option.options)) return []
  const out = []
  for (const entry of option.options) {
    if (Array.isArray(entry.options)) out.push(...entry.options)
    else out.push(entry)
  }
  return out
}

/** ACP model values are opaque; DSH encodes them as a JSON ["provider","model"] string. */
function parseModelValue(value) {
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 2) return null
    return { provider: parsed[0], model: parsed[1] }
  } catch {
    return null
  }
}

// -------------------------------------------------------------- the main run

function finish(code, note) {
  if (finished) return
  finished = true
  clearTimeout(deadline)

  if (sessionId) log(`[dsh] session=${sessionId}`)
  if (note) log(`[dsh] ${note}`)

  if (opt.json) {
    emit({
      type: 'result',
      sessionId: sessionId ?? null,
      stopReason,
      text: assistantText,
      ok: code === 0,
    })
  } else if (assistantText.trim()) {
    process.stdout.write(assistantText.endsWith('\n') ? assistantText : assistantText + '\n')
  }

  try { child.stdin.end() } catch {}
  setTimeout(() => {
    try { child.kill('SIGTERM') } catch {}
    process.exit(code)
  }, 100).unref()
}

async function main() {
  const init = await send('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  })
  if (opt.verbose) log(`[dsh] agent=${init?.agentInfo?.name ?? 'unknown'}`)

  if (opt.list) {
    const page = await send('session/list', { cwd: opt.cwd })
    const sessions = page?.sessions ?? []
    if (opt.json) emit({ type: 'sessions', sessions })
    else {
      for (const s of sessions) {
        process.stdout.write(`${s.sessionId}\t${s.updatedAt ?? ''}\t${s.title ?? ''}\n`)
      }
    }
    finished = true
    clearTimeout(deadline)
    try { child.stdin.end() } catch {}
    setTimeout(() => { try { child.kill('SIGTERM') } catch {}; process.exit(0) }, 100).unref()
    return
  }

  let configOptions = []
  if (sessionId) {
    const resumed = await send('session/resume', { sessionId, cwd: opt.cwd, mcpServers: [] })
    configOptions = resumed?.configOptions ?? []
    log(`[dsh] resumed ${sessionId}`)
  } else {
    const created = await send('session/new', { cwd: opt.cwd, mcpServers: [] })
    sessionId = created?.sessionId
    configOptions = created?.configOptions ?? []
    if (!sessionId) throw new Error('session/new returned no sessionId')
    log(`[dsh] new session in ${opt.cwd}`)
  }

  if (opt.verbose) {
    log(`[dsh] effort=${opt.effort} sandbox=${opt.sandbox ?? 'workspace-write (default)'} ` +
      `approvals=${opt.allow ? 'allow' : 'deny'}`)
  }

  // Model first: changing the model makes DSH re-derive reasoning effort to that
  // model's default, so the effort selection must be applied afterwards to win.
  // ACP hands out opaque selection ids (the model one is a JSON ["provider","model"]
  // string), so a bare model id has to be mapped through the published option list.
  if (opt.model) {
    const modelOption = configOptions.find((o) => o.id === 'model')
    const flat = flattenOptions(modelOption)
    const wanted = opt.model.toLowerCase()
    const match = flat.find((o) => {
      const parsed = parseModelValue(o.value)
      return parsed?.model?.toLowerCase() === wanted
        || String(o.name ?? '').toLowerCase() === wanted
        || String(o.value ?? '').toLowerCase() === wanted
    })
    if (!match) {
      log(`[dsh] model "${opt.model}" is not offered; available: ` +
        flat.map((o) => `${o.name}=${parseModelValue(o.value)?.model ?? o.value}`).join(', '))
    } else {
      await send('session/set_config_option', {
        sessionId, configId: 'model', value: match.value,
      }).catch((error) => log(`[dsh] model not applied: ${error.message}`))
    }
  }

  if (opt.effort) {
    const effortOption = configOptions.find((o) => o.id === 'reasoning_effort')
    const offered = flattenOptions(effortOption).map((o) => o.value)
    if (offered.length > 0 && !offered.includes(opt.effort)) {
      log(`[dsh] effort "${opt.effort}" is not offered (options: ${offered.join(', ')})`)
    } else {
      await send('session/set_config_option', {
        sessionId, configId: 'reasoning_effort', value: opt.effort,
      }).catch((error) => log(`[dsh] effort not applied: ${error.message}`))
    }
  }

  const result = await send('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: opt.task }],
  })
  stopReason = result?.stopReason ?? null

  await send('session/close', { sessionId }).catch(() => {})
  finish(stopReason === 'end_turn' || stopReason === 'max_tokens' ? 0 : 1)
}

main().catch((error) => {
  finish(1, `failed: ${error.message}`)
})
