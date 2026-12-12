/**
 * dsh-external-bridge — let another agent (Claude Code, Codex, a script) drive a
 * DeepSeek Harness conversation that stays visible in this GUI.
 *
 * Unlike the ACP and SDK profiles, this runs *inside* the desktop host, so every
 * session it creates is a real host session: it persists, it appears in the
 * sidebar, the user can open it, watch it work, and answer its approvals.
 *
 * Transport: authenticated JSON over the GUI's own HTTP listener. The GUI is an
 * Electron app with no usable stdin, and `ctx.webServer` deliberately ships no
 * authentication, so this plugin owns its own bearer-token check.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULTS = {
  basePath: '/x-external',
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  effort: 'max',
  permission: 'workspace-write',
  approvalMode: 'allow',
  timeoutMs: 10 * 60 * 1000,
  // Spacing of keepalive bytes on a waiting response. Comfortably below the
  // idle-stream deadline clients typically enforce.
  heartbeatMs: 15_000,
  // Agent Teams (shared task board) is off by default in DSH itself; keep parity.
  team: false,
  // Base64 inflates bytes by 4/3, and a pasted screenshot is routinely a few MiB,
  // so a text-sized cap would reject the image form outright. The path form does
  // not travel through the body and is unaffected by this limit.
  maxBodyBytes: 32 * 1024 * 1024,
}

const EFFORTS = new Set(['off', 'low', 'high', 'max'])
const APPROVAL_MODES = new Set(['allow', 'deny', 'gui'])

/** Resolve the harness home the same way the rest of DSH does. */
function dshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

function bridgeDir() {
  return path.join(dshHome(), 'external-bridge')
}

/**
 * Read the persisted token, or mint one on first use.
 * The token never lives in the profile YAML; the file is the single source.
 * @returns the bearer token.
 */
function ensureToken(configToken) {
  if (typeof configToken === 'string' && configToken.length > 0) return configToken
  const dir = bridgeDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'token')
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (existing.length >= 32) return existing
  } catch {
    // fall through and mint
  }
  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')
  fs.writeFileSync(file, token + '\n', { mode: 0o600 })
  return token
}

/**
 * Publish the live endpoint so a client can find this boot's port.
 * @param port - bound listener port.
 * @param protocol - listener scheme.
 * @param basePath - route prefix.
 */
function writeEndpoint(port, protocol, basePath) {
  const dir = bridgeDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'endpoint.json')
  fs.writeFileSync(file, JSON.stringify({ port, protocol, basePath, pid: process.pid }, null, 2) + '\n', {
    mode: 0o600,
  })
}

/** Versioned shape of the durable bridge registry. */
const STORE_VERSION = 1

/**
 * Read the persisted session registry.
 *
 * The registry used to live only in memory, so any plugin reload erased every
 * bridge session even though DSH's own logs survived. This file is what makes a
 * session survive a reload: metadata is restored eagerly, and the agent is
 * resumed on demand.
 * @returns restored entries, or an empty list when absent or unreadable.
 */
function readStore() {
  const file = path.join(bridgeDir(), 'sessions.json')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    // A missing file is the normal first run; any other failure means the registry
    // exists but cannot be trusted, and callers must not overwrite it.
    return { sessions: [], healthy: error?.code === 'ENOENT' }
  }
  try {
    const parsed = JSON.parse(raw)
    if (parsed?.version !== STORE_VERSION || !Array.isArray(parsed.sessions)) {
      return { sessions: [], healthy: false }
    }
    return {
      sessions: parsed.sessions.filter((s) => typeof s?.sessionId === 'string' && typeof s?.cwd === 'string'),
      healthy: true,
    }
  } catch {
    return { sessions: [], healthy: false }
  }
}

/**
 * Replace the persisted registry atomically, so a crash mid-write cannot leave a
 * truncated file that would lose every session.
 * @param sessions - serializable metadata records, newest first.
 */
function writeStore(sessions) {
  const dir = bridgeDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'sessions.json')
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify({ version: STORE_VERSION, sessions }, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(temp, file)
}

/** Constant-time bearer comparison; a missing or foreign scheme never matches. */
function authorized(req, token) {
  const raw = req.headers['authorization']
  if (typeof raw !== 'string' || !raw.startsWith('Bearer ')) return false
  const supplied = Buffer.from(raw.slice('Bearer '.length).trim(), 'utf8')
  const expected = Buffer.from(token, 'utf8')
  if (supplied.length !== expected.length) return false
  return timingSafeEqual(supplied, expected)
}

/** Read a size-capped JSON request body. */
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`request body exceeds ${limit} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (size === 0) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(new Error(`invalid JSON body: ${String(error)}`))
      }
    })
    req.on('error', reject)
  })
}

function reply(res, status, payload) {
  const body = JSON.stringify(payload)
  if (res.headersSent) {
    // A heartbeat already sent whitespace, so the length is unknown here; the
    // response is chunked and JSON.parse tolerates the leading whitespace.
    res.end(body)
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Keep a long-running response from looking idle to the client.
 *
 * A waiting route produces no bytes until the turn settles, and clients enforce an
 * idle-stream deadline (Claude Code's own default is three minutes). When that fires
 * the caller reports a connection failure while the turn keeps running — the exact
 * symptom this bridge had. A leading run of spaces is legal JSON whitespace, so the
 * final payload still parses unchanged.
 * @param res - response to keep warm.
 * @param intervalMs - spacing between keepalive bytes.
 * @returns a disposer that stops the heartbeat.
 */
function keepAlive(res, intervalMs) {
  let sent = 0
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return
    if (!res.headersSent) {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache, no-store',
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      })
      // Without this the head sits in the socket buffer until the body arrives, which
      // is the same silence the heartbeat exists to prevent.
      res.flushHeaders?.()
    }
    res.write(' ')
    res.flush?.()
    sent += 1
  }, intervalMs)
  timer.unref?.()
  return {
    sent: () => sent,
    stop: () => clearInterval(timer),
  }
}

/**
 * Build one identified, immutable user message.
 * Mirrors `createUserMessage` from the LLM seam without importing it, so this
 * bundle stays dependency-free and loads from the profile directory.
 * @param text - the visible prompt text.
 * @param imageRefs - durable image references to place after the text; the
 *   model receives these as real image blocks, not as paths to open.
 */
function userMessage(text, imageRefs = []) {
  const content = [{ type: 'text', text }]
  for (const attachment of imageRefs) content.push({ type: 'image', attachment })
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze(content.map((block) => Object.freeze(block))),
    source: Object.freeze({ kind: 'user' }),
  })
}

/** Raster formats the attachment store admits; declared type is re-verified against the bytes. */
const IMAGE_MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * Identify an image's real media type from its magic bytes.
 * The attachment service verifies the declared type against the decoded bytes and
 * rejects a mismatch, so guessing from a filename would fail late and obscurely.
 * @param bytes - complete encoded image.
 * @returns the detected media type, or undefined for a non-image.
 */
function sniffImageMedia(bytes) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif'
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return undefined
}

/** Flatten one assistant message's visible text, ignoring reasoning and tool blocks. */
function visibleText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  let out = ''
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

export const name = 'dsh-external-bridge'

/** Services this plugin cannot work without. */
export const inject = ['webServer', 'agents', 'permissionPresets', 'attachments', 'sessionPersistence']

/**
 * Register authenticated inbound routes that create GUI-visible sessions.
 * @param ctx - plugin context carrying webServer, agents, and permission presets.
 * @param config - profile row config; every field is optional.
 */
export function apply(ctx, config) {
  const raw = config ?? {}
  const basePath = typeof raw.basePath === 'string' && raw.basePath.startsWith('/')
    ? raw.basePath.replace(/\/+$/, '')
    : DEFAULTS.basePath
  const settings = {
    provider: raw.provider ?? DEFAULTS.provider,
    model: raw.model ?? DEFAULTS.model,
    effort: EFFORTS.has(raw.effort) ? raw.effort : DEFAULTS.effort,
    permission: raw.permission ?? DEFAULTS.permission,
    approvalMode: APPROVAL_MODES.has(raw.approvalMode) ? raw.approvalMode : DEFAULTS.approvalMode,
    timeoutMs: Number.isFinite(raw.timeoutMs) ? raw.timeoutMs : DEFAULTS.timeoutMs,
    heartbeatMs: Number.isFinite(raw.heartbeatMs) && raw.heartbeatMs >= 1000
      ? raw.heartbeatMs
      : DEFAULTS.heartbeatMs,
    team: typeof raw.team === 'boolean' ? raw.team : DEFAULTS.team,
    maxBodyBytes: Number.isFinite(raw.maxBodyBytes) ? raw.maxBodyBytes : DEFAULTS.maxBodyBytes,
    allowedRoots: Array.isArray(raw.allowedRoots) ? raw.allowedRoots : [],
  }
  const token = ensureToken(raw.token)

  /** sessionId -> live bridge entry. */
  const entries = new Map()
  /** Every approval dispatch this plugin observed, for diagnosis via /health. */
  const approvalTrace = []

  // ------------------------------------------------------------ durability

  /** Metadata worth surviving a reload; live handles and waiters are never written. */
  function serializable(entry) {
    return {
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      preset: entry.preset ?? null,
      model: entry.model,
      effort: entry.effort,
      permission: entry.permission,
      approvalMode: entry.approvalMode,
      team: entry.team === true,
      workspace: typeof entry.workspace === 'string' ? entry.workspace : null,
      text: entry.text,
      turns: entry.turns,
      imagesSeen: entry.imagesSeen ?? 0,
      createdAt: entry.createdAt,
      error: entry.error ?? null,
    }
  }

  /**
   * Write the registry to disk.
   *
   * Called after every state change rather than on a timer: the whole point is that
   * a reload or a crash must not lose the list, and these writes are a few hundred
   * bytes.
   */
  function persist() {
    if (!storeWritable) {
      logOnce('store-frozen', 'the session registry is unreadable; refusing to overwrite it')
      return
    }
    try {
      const records = [...entries.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(serializable)
      writeStore(records)
    } catch (error) {
      // A failed write must never fail the request that triggered it.
      logOnce('persist', `could not write the session registry: ${String(error)}`)
    }
  }

  /** Report a recurring internal problem once instead of on every request. */
  const loggedOnce = new Set()
  // Set when the stored registry could not be read. Writing then would replace a
  // damaged file with an empty list and destroy the only copy of the session ids.
  let storeWritable = true
  function logOnce(key, message) {
    if (loggedOnce.has(key)) return
    loggedOnce.add(key)
    console.error(`[external-bridge] ${message}`)
  }

  // Restore the registry before serving anything, so a reload no longer empties
  // `/sessions`. Agents are not resumed here — each entry reports `restored: true`
  // and the agent is created on the next followup or answer.
  const stored = readStore()
  storeWritable = stored.healthy
  if (!stored.healthy) {
    logOnce('store-damaged', 'the session registry could not be read; existing sessions stay on disk but are not listed')
  }
  for (const record of stored.sessions) {
    entries.set(record.sessionId, {
      ...record,
      handle: null,
      agent: null,
      tools: [],
      approvals: [],
      turnWaiter: null,
      pendingQuestion: null,
      questionWaiter: null,
      questionTrace: [],
      restored: true,
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    })
  }

  // Answer approvals for bridge sessions.
  //
  // Two things matter here and both were wrong in the first version:
  //  - a listener bound to an agent's own scope never sees the request (the
  //    waterfall is scope-filtered), so this registers on the plugin scope,
  //    which is untagged and therefore admitted for every agent;
  //  - the desktop profile already composes the GUI approval answerer, which
  //    claims a request and then waits for a browser that this headless session
  //    never opened. `prepend` puts this answerer ahead of it so a bridge
  //    session is decided before the GUI can park it.
  ctx.on('approval/request', async (request, next) => {
    const sessionId = request.agent?.id
    const entry = typeof sessionId === 'string' ? entries.get(sessionId) : undefined
    approvalTrace.push({
      sessionId: sessionId ?? null,
      tool: request.toolName,
      reason: request.reason ?? null,
      owned: entry !== undefined,
      mode: entry?.approvalMode ?? null,
      at: Date.now(),
    })
    if (approvalTrace.length > 50) approvalTrace.shift()
    if (entry === undefined) return next()
    if (entry.approvalMode === 'gui') return next()
    const outcome = entry.approvalMode === 'deny' ? 'rejected' : 'allowed-once'
    entry.approvals.push({
      tool: request.toolName,
      reason: request.reason ?? null,
      outcome,
      at: Date.now(),
    })
    return outcome
  }, true)

  // Relay DSH's own questions to the driving agent instead of the app's composer.
  //
  // This is the same scope-filtered waterfall shape as approvals, and it is the
  // reason a bridge session could hang: the question lands in the GUI, which waits
  // for a human who never opened that conversation. Here the question is parked on
  // the bridge entry, the waiting turn call returns immediately with it, and the
  // driving agent answers through /answer — or asks its own human first.
  ctx.on('user-questions/request', async (request, next) => {
    const sessionId = request.agent?.id
    const entry = typeof sessionId === 'string' ? entries.get(sessionId) : undefined
    if (entry === undefined) return next()

    // One question tool call at a time per session; a second one while parked would
    // overwrite the first and strand whoever answers the survivor.
    if (entry.pendingQuestion !== null) return next()

    const signal = request.signal
    const answer = await new Promise((resolve, reject) => {
      // Clear only the parked question. `questionWaiter` belongs to whoever is
      // currently waiting on the turn, and /answer installs a fresh one right after
      // settling this question — clearing it here would strand that new waiter.
      const settle = (value) => {
        const parked = entry.pendingQuestion
        if (parked !== null && parked.questions === request.questions) entry.pendingQuestion = null
        resolve(value)
      }
      entry.pendingQuestion = {
        callId: request.wait?.callId ?? null,
        questions: request.questions,
        answer: settle,
        reject: (error) => {
          const parked = entry.pendingQuestion
          if (parked !== null && parked.questions === request.questions) entry.pendingQuestion = null
          reject(error)
        },
      }
      entry.questionTrace = entry.questionTrace ?? []
      entry.questionTrace.push({ questions: request.questions, at: Date.now() })
      if (entry.questionTrace.length > 20) entry.questionTrace.shift()
      // Release the HTTP call so the controller learns about the question now.
      const waiter = entry.questionWaiter
      if (waiter !== null) waiter()
      if (signal !== undefined) {
        signal.addEventListener('abort', () => {
          if (entry.pendingQuestion !== null
            && entry.pendingQuestion.questions === request.questions) entry.pendingQuestion = null
          reject(Object.assign(new Error('question aborted'), { code: 'ASK_ABORTED' }))
        }, { once: true })
      }
    })
    return answer
  }, true)

  // ------------------------------------------------------------- event intake

  ctx.on('session/event', (session, event) => {
    const entry = entries.get(session.id)
    if (entry === undefined) return
    switch (event.type) {
      case 'assistant/message': {
        const text = visibleText(event.data.message)
        if (text.length > 0) entry.text += text
        return
      }
      case 'tool/call': {
        entry.tools.push({ callId: event.data.callId, name: event.data.name, status: 'running' })
        return
      }
      case 'tool/result': {
        const callId = event.data.message?.toolCallId
        const tool = entry.tools.find((t) => t.callId === callId)
        if (tool !== undefined) tool.status = event.data.message?.isError === true ? 'failed' : 'done'
        return
      }
      case 'turn/end': {
        const waiter = entry.turnWaiter
        entry.turnWaiter = null
        entry.turns += 1
        persist()
        if (waiter !== null) waiter('turn-end')
        return
      }
      default:
    }
  })

  // ------------------------------------------------------------- entry helpers

  /**
   * Compose a bridge entry and its live agent, then queue the first task.
   * @param options - run parameters resolved from the request.
   * @returns the entry after creation and prompt enqueue.
   */
  async function startRun(options) {
    const sessionId = `session-${randomUUID()}`
    const entry = {
      sessionId,
      cwd: options.cwd,
      handle: null,
      text: '',
      tools: [],
      approvals: [],
      turns: 0,
      turnWaiter: null,
      // A parked DSH question awaiting /answer, plus the waiter that released the
      // HTTP call when it appeared.
      pendingQuestion: null,
      questionWaiter: null,
      questionTrace: [],
      approvalMode: options.approvalMode,
      permission: options.permission,
      effort: options.effort,
      model: options.model,
      team: options.team === true,
      createdAt: Date.now(),
    }
    entries.set(sessionId, entry)

    try {
      await createAgent(entry)
      // Without a Workspace attachment the session persists but never appears in
      // the sidebar: the sidebar lists Workspace members, not raw session logs.
      // Attaching requires the Workspace path to equal the session cwd exactly,
      // so reuse the Workspace for this directory or create one.
      entry.workspace = await attachToWorkspace(options.cwd, sessionId)
    } catch (error) {
      // Only an agent that never came to life is discarded. Once a session exists it
      // stays listed — the whole point of the registry is that a transient failure
      // must not make the conversation vanish.
      if (entry.handle === null) {
        entries.delete(sessionId)
        throw error
      }
      entry.error = error instanceof Error ? error.message : String(error)
      persist()
      throw error
    }
    persist()

    if (options.wait === false) {
      startInBackground(entry, options.task, options.images ?? [])
      return { entry, question: null }
    }
    const outcome = await queueTask(entry, options.task, options.images ?? [])
    return { entry, ...outcome }
  }

  /**
   * Queue a turn without holding any response open.
   *
   * A turn can outlive every client connection; the session is durable, so the only
   * thing a held socket adds is a way for the caller to mistake a slow job for a
   * failed one. Failures are recorded on the entry for a later status read.
   * @param entry - target session.
   * @param task - user text.
   * @param imageRefs - admitted images for the same message.
   */
  function startInBackground(entry, task, imageRefs) {
    void queueTask(entry, task, imageRefs).catch((error) => {
      entry.error = error instanceof Error ? error.message : String(error)
      persist()
    })
  }

  /**
   * Compose the agent for a brand-new entry and bind it to that entry.
   *
   * A bare `agents.create` produces an agent with only globally scoped tools, so the
   * default preset has to be resolved and mounted — that is what gives a normal
   * session its tool set.
   * @param entry - entry already registered in memory.
   */
  async function createAgent(entry) {
    const presets = ctx.get('agentPresets')
    const presetId = presets === undefined ? undefined : (await presets.resolve(undefined)).id
    entry.preset = presetId ?? null

    const handle = await ctx.agents.create({
      sessionId: entry.sessionId,
      meta: { cwd: entry.cwd, ...(presetId === undefined ? {} : { agentPreset: presetId }) },
      agentOptions: { provider: settings.provider, model: entry.model, reasoningEffort: entry.effort },
      setup: async (agentCtx) => {
        if (presets !== undefined && presetId !== undefined) {
          await presets.mount(agentCtx, presetId)
        }
      },
    })
    await bindAgent(entry, handle)
  }

  /**
   * Re-attach a restored entry to its persisted Session.
   *
   * `agents.resume` reads the log and rebuilds the agent, so a session that outlived
   * a reload keeps its history. Anything the entry recorded (model, effort, sandbox
   * tier) is re-applied, because those are live choices the Session may not carry.
   * @param entry - restored entry with no live handle.
   */
  async function resumeAgent(entry) {
    const presets = ctx.get('agentPresets')
    const presetId = entry.preset ?? (presets === undefined ? undefined : (await presets.resolve(undefined)).id)

    const handle = await ctx.agents.resume({
      resumeSessionId: entry.sessionId,
      agentOptions: { provider: settings.provider, model: entry.model, reasoningEffort: entry.effort },
      setup: async (agentCtx) => {
        if (presets !== undefined && presetId !== undefined && presetId !== null) {
          await presets.mount(agentCtx, presetId)
        }
      },
    })
    await bindAgent(entry, handle)
    if (entry.effort) {
      handle.agent.model.select({
        provider: settings.provider,
        model: entry.model,
        reasoningEffort: entry.effort,
      })
    }
    persist()
  }

  /** Shared post-creation binding: store the handle, apply the saved policy. */
  function bindAgent(entry, handle) {
    entry.handle = handle
    entry.agent = handle.agent
    entry.restored = false
    entry.error = null
    try {
      ctx.permissionPresets.set(handle.agent.session, entry.permission)
    } catch (error) {
      logOnce(`permission:${entry.sessionId}`, `could not re-apply the sandbox tier: ${String(error)}`)
    }
    return applyTeamMode(entry)
  }

  /**
   * Mirror the session's Team choice onto the live agent.
   *
   * Team mode is a per-session flag (`team/mode` in the log) that gates the shared
   * task-board tools through `when: agent => agentTeams.isEnabled(agent)`, so it has
   * to be set before the first step or the tools are absent for that step. The
   * service is optional: compositions without `dsh-agent-team` simply have no Team.
   * @param entry - entry with a live agent.
   */
  async function applyTeamMode(entry) {
    const teams = ctx.get('agentTeams')
    if (teams === undefined || entry.agent === null) return
    try {
      const wanted = entry.team === true
      if (teams.isEnabled(entry.agent) === wanted) return
      // Awaited: the mode is a session event, and the tool gate reads it when a step
      // is prepared. Returning before it is appended makes the first step of a
      // just-enabled session miss the team tools entirely.
      await teams.setEnabled(entry.agent, wanted)
    } catch (error) {
      entry.error = `could not set team mode: ${error instanceof Error ? error.message : String(error)}`
      persist()
      logOnce(`team:${entry.sessionId}`, entry.error)
    }
  }

  /**
   * Ensure the entry has a live agent, resuming a restored one on first use.
   * @param entry - any bridge entry.
   */
  async function ensureAgent(entry) {
    if (entry.handle !== null && entry.agent !== null) return
    try {
      await resumeAgent(entry)
    } catch (error) {
      // Keep the entry and record why: a session that cannot be resumed is still a
      // listed session, and the caller needs the reason rather than a vanished id.
      entry.error = error instanceof Error ? error.message : String(error)
      persist()
      throw error
    }
  }

  /**
   * Put a session in the sidebar by making it a member of its directory's Workspace.
   * @param cwd - physical session directory.
   * @param sessionId - session to attach.
   * @returns the Workspace id, or null when this profile has no Workspace registry.
   */
  async function attachToWorkspace(cwd, sessionId) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return null
    try {
      const workspace = (await registry.resolveByPath(cwd)) ?? (await registry.create(cwd))
      await workspace.attachSession(sessionId)
      return workspace.id
    } catch (error) {
      // A failed attach must not lose the run; surface it as a status field.
      return `unattached: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /**
   * Queue one prompt and wait for its turn to close.
   * @param entry - bridge entry with a live agent.
   * @param task - user text.
   * @param imageRefs - durable image references placed into the same message.
   */
  /**
   * Wait for the current turn to reach a decision point, then report it.
   *
   * Three endings, each reported distinctly so the control plane is never the thing
   * blocking:
   *   turn closed  → the answer is final
   *   question     → parked, and the agent stays inside its tool call until /answer
   *   timeout      → still running; the caller may poll
   * @param entry - bridge entry with an in-flight turn.
   * @returns the turn outcome and any question the controller must answer.
   */
  function waitForTurn(entry) {
    return new Promise((resolve) => {
      const release = () => {
        clearTimeout(timer)
        entry.turnWaiter = null
        entry.questionWaiter = null
      }
      const timer = setTimeout(() => {
        release()
        resolve({ pending: true, question: null })
      }, settings.timeoutMs)
      timer.unref?.()

      entry.turnWaiter = () => {
        release()
        resolve({ pending: false, question: null })
      }
      entry.questionWaiter = () => {
        const question = snapshotQuestion(entry)
        release()
        resolve({ pending: true, question })
      }
    })
  }

  /** Detached copy of the parked question, safe to serialize into a response. */
  function snapshotQuestion(entry) {
    const pending = entry.pendingQuestion
    if (pending === null) return null
    return {
      callId: pending.callId,
      questions: pending.questions,
    }
  }

  /**
   * Queue one prompt and wait for its turn to close.
   * @param entry - bridge entry with a live agent.
   * @param task - user text.
   * @param imageRefs - durable image references placed into the same message.
   */
  async function queueTask(entry, task, imageRefs = []) {
    // A restored entry has no live agent until this point.
    await ensureAgent(entry)
    entry.text = ''
    entry.tools = []
    entry.error = null
    if (imageRefs.length > 0) entry.imagesSeen = (entry.imagesSeen ?? 0) + imageRefs.length
    const outcome = waitForTurn(entry)
    try {
      entry.agent.followup(userMessage(task, imageRefs))
    } catch (error) {
      // The prompt never entered the queue; report it instead of waiting a full turn
      // budget for a turn that will never start.
      entry.turnWaiter = null
      entry.questionWaiter = null
      entry.error = error instanceof Error ? error.message : String(error)
      persist()
      throw error
    }
    persist()
    return outcome
  }

  /**
   * Turn request image descriptors into durable references the model can see.
   *
   * Two input forms are accepted, because a caller on the same machine usually has
   * a file path while a caller elsewhere only has bytes:
   *   { path: "/abs/or/relative/to/cwd.png" }
   *   { data: "<canonical base64>", mediaType?: "image/png" }
   * The media type is sniffed from the bytes, never trusted from the extension, so a
   * mislabelled file fails here with a clear message instead of inside the store.
   * @param raw - the request's `images` array.
   * @param cwd - session directory used to resolve relative paths.
   * @returns durable image references in request order.
   */
  async function admitImages(raw, cwd) {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) {
      throw Object.assign(new Error('images must be an array'), { status: 400 })
    }
    if (raw.length === 0) return []

    const limits = ctx.attachments.imageLimits
    const batch = []
    for (const [index, item] of raw.entries()) {
      if (typeof item !== 'object' || item === null) {
        throw Object.assign(new Error(`images[${index}] must be an object`), { status: 400 })
      }
      let bytes
      let name
      if (typeof item.path === 'string' && item.path.length > 0) {
        const resolved = path.resolve(cwd, item.path)
        let stat
        try {
          stat = fs.statSync(resolved)
        } catch {
          throw Object.assign(new Error(`images[${index}]: cannot read ${resolved}`), { status: 400 })
        }
        if (!stat.isFile()) {
          throw Object.assign(new Error(`images[${index}]: ${resolved} is not a file`), { status: 400 })
        }
        bytes = fs.readFileSync(resolved)
        name = path.basename(resolved)
      } else if (typeof item.data === 'string' && item.data.length > 0) {
        bytes = Buffer.from(item.data, 'base64')
        name = typeof item.name === 'string' ? item.name : undefined
      } else {
        throw Object.assign(
          new Error(`images[${index}] needs either "path" or base64 "data"`), { status: 400 },
        )
      }

      if (bytes.length > limits.maxImageBytes) {
        throw Object.assign(
          new Error(`images[${index}]: ${bytes.length} bytes exceeds maxImageBytes ${limits.maxImageBytes}`),
          { status: 400 },
        )
      }
      const mediaType = sniffImageMedia(bytes)
      if (mediaType === undefined) {
        throw Object.assign(
          new Error(`images[${index}] is not a PNG, JPEG, WebP, or GIF`), { status: 400 },
        )
      }
      if (!limits.mediaTypes.includes(mediaType)) {
        throw Object.assign(
          new Error(`images[${index}]: ${mediaType} is disabled by this deployment`), { status: 400 },
        )
      }
      batch.push({ data: new Uint8Array(bytes), mediaType, ...(name === undefined ? {} : { name }) })
    }

    if (batch.length > limits.maxImagesPerMessage) {
      throw Object.assign(
        new Error(`at most ${limits.maxImagesPerMessage} images per message`), { status: 400 },
      )
    }
    const total = batch.reduce((sum, image) => sum + image.data.byteLength, 0)
    if (total > limits.maxMessageImageBytes) {
      throw Object.assign(
        new Error(`${total} image bytes exceeds maxMessageImageBytes ${limits.maxMessageImageBytes}`),
        { status: 400 },
      )
    }

    return ctx.attachments.saveImages(batch)
  }

  function summarize(entry, question = undefined) {
    return {
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      text: entry.text,
      // Still running: either parked on a question or simply working.
      pending: entry.pendingQuestion !== null || entry.turnWaiter !== null,
      turns: entry.turns,
      tools: entry.tools,
      approvals: entry.approvals,
      effort: entry.effort,
      permission: entry.permission,
      model: entry.model,
      approvalMode: entry.approvalMode,
      workspace: entry.workspace ?? null,
      imagesSeen: entry.imagesSeen ?? 0,
      // Present only when the agent is blocked on a DSH question: the controller
      // answers it with /answer, or escalates to its own human.
      question: question ?? snapshotQuestion(entry),
      // True when this entry came back from disk and has no live agent yet; the
      // next followup or answer resumes it from its persisted Session.
      restored: entry.handle === null,
      team: entry.team === true,
      // What the Team service actually reports for this agent right now. It can differ
      // from `team` for a moment after a toggle, which is why it is reported at all.
      teamActive: teamActiveOf(entry),
      error: entry.error ?? null,
    }
  }

  /**
   * Validate a controller's answer against the parked questions.
   *
   * The service requires exactly one answer per question id, so a partial or
   * mistyped reply is rejected here with the id that is wrong instead of failing
   * inside the waterfall as a generic error.
   * @param raw - request `answers`, keyed either by question id or as an array.
   * @param questions - the parked question items.
   * @returns the accepted answer payload.
   */
  function normalizeAnswer(raw, questions) {
    const wanted = new Set(questions.map((q) => q.id))
    const items = []

    const push = (id, value) => {
      if (!wanted.has(id)) {
        throw Object.assign(new Error(`answers names unknown question "${id}"`), { status: 400 })
      }
      let selected = []
      let custom
      if (typeof value === 'string') selected = [value]
      else if (Array.isArray(value)) selected = value.map(String)
      else if (typeof value === 'object' && value !== null) {
        if (Array.isArray(value.selected)) selected = value.selected.map(String)
        if (typeof value.custom === 'string') custom = value.custom
      } else if (value !== undefined && value !== null) {
        throw Object.assign(new Error(`answers["${id}"] must be a string, string[], or {selected,custom}`), { status: 400 })
      }
      items.push({ id, selected, ...(custom === undefined ? {} : { custom }) })
    }

    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item !== 'object' || item === null || typeof item.id !== 'string') {
          throw Object.assign(new Error('each answer needs an "id"'), { status: 400 })
        }
        push(item.id, item)
      }
    } else if (typeof raw === 'object' && raw !== null) {
      for (const [id, value] of Object.entries(raw)) push(id, value)
    } else {
      throw Object.assign(new Error('answers is required'), { status: 400 })
    }

    for (const question of questions) {
      if (!items.some((item) => item.id === question.id)) {
        throw Object.assign(
          new Error(`missing an answer for question "${question.id}"`), { status: 400 },
        )
      }
    }
    return { answers: items }
  }

  /** Live Team state as the service sees it, or undefined when Team is not composed. */
  function teamActiveOf(entry) {
    const teams = ctx.get('agentTeams')
    if (teams === undefined || entry.agent === null) return undefined
    try {
      return teams.isEnabled(entry.agent)
    } catch {
      return undefined
    }
  }

  function requireEntry(body) {
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const entry = entries.get(sessionId)
    if (entry === undefined) {
      throw Object.assign(new Error(`unknown session "${sessionId}"`), { status: 404 })
    }
    return entry
  }

  function resolveCwd(requested) {
    const candidate = path.resolve(requested ?? process.cwd())
    if (settings.allowedRoots.length > 0) {
      const allowed = settings.allowedRoots.some(
        (root) => candidate === path.resolve(root) || candidate.startsWith(path.resolve(root) + path.sep),
      )
      if (!allowed) {
        throw Object.assign(new Error(`cwd "${candidate}" is outside allowedRoots`), { status: 403 })
      }
    }
    fs.mkdirSync(candidate, { recursive: true })
    return candidate
  }

  function resolveEffort(value) {
    if (value === undefined) return settings.effort
    if (!EFFORTS.has(value)) {
      throw Object.assign(new Error(`effort must be one of ${[...EFFORTS].join(', ')}`), { status: 400 })
    }
    return value
  }

  function resolveApprovalMode(value) {
    if (value === undefined) return settings.approvalMode
    if (!APPROVAL_MODES.has(value)) {
      throw Object.assign(new Error(`approvalMode must be one of ${[...APPROVAL_MODES].join(', ')}`), { status: 400 })
    }
    return value
  }

  // ----------------------------------------------------------------- routing

  async function handle(req, res) {
    if (!authorized(req, token)) {
      return reply(res, 401, { error: 'unauthorized: missing or wrong bearer token' })
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const route = url.pathname.slice(basePath.length) || '/'
    const method = req.method ?? 'GET'

    try {
      if (method === 'GET' && route === '/health') {
        return reply(res, 200, {
          ok: true,
          sessions: entries.size,
          defaults: {
            effort: settings.effort,
            permission: settings.permission,
            approvalMode: settings.approvalMode,
            model: settings.model,
            provider: settings.provider,
            // Reported so a config change can be confirmed against the live process
            // instead of being inferred from timing.
            timeoutMs: settings.timeoutMs,
            maxBodyBytes: settings.maxBodyBytes,
          },
          approvalTrace,
        })
      }

      if (method === 'GET' && route === '/status') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const entry = entries.get(sessionId)
        if (entry === undefined) return reply(res, 404, { error: `unknown session "${sessionId}"` })
        return reply(res, 200, summarize(entry))
      }

      if (method === 'GET' && route === '/sessions') {
        return reply(res, 200, { sessions: [...entries.values()].map(summarize) })
      }

      if (method !== 'POST') {
        return reply(res, 405, { error: `method ${method} not allowed` })
      }

      const body = await readJson(req, settings.maxBodyBytes)

      if (route === '/ask') {
        const task = typeof body.task === 'string' ? body.task : ''
        if (task.trim().length === 0) return reply(res, 400, { error: 'task is required' })
        const cwd = resolveCwd(body.cwd)
        const images = await admitImages(body.images, cwd)
        const warm = keepAlive(res, settings.heartbeatMs)
        try {
          const { entry, question } = await startRun({
            task,
            images,
            cwd,
            // Non-blocking: create and queue the turn, then return at once so a long
            // job never depends on the caller keeping a connection open.
            wait: body.wait !== false,
            effort: resolveEffort(body.effort),
            model: typeof body.model === 'string' ? body.model : settings.model,
            permission: typeof body.permission === 'string' ? body.permission : settings.permission,
            approvalMode: resolveApprovalMode(body.approvalMode),
            team: typeof body.team === 'boolean' ? body.team : settings.team,
          })
          return reply(res, 200, summarize(entry, question))
        } finally {
          warm.stop()
        }
      }

      if (route === '/followup') {
        const entry = requireEntry(body)
        const task = typeof body.task === 'string' ? body.task : ''
        if (task.trim().length === 0) return reply(res, 400, { error: 'task is required' })
        const imageRefs = await admitImages(body.images, entry.cwd)
        const warm = keepAlive(res, settings.heartbeatMs)
        try {
          if (body.wait === false) {
            startInBackground(entry, task, imageRefs)
            return reply(res, 200, summarize(entry))
          }
          const { question } = await queueTask(entry, task, imageRefs)
          return reply(res, 200, summarize(entry, question))
        } finally {
          warm.stop()
        }
      }

      if (route === '/answer') {
        const entry = requireEntry(body)
        const pending = entry.pendingQuestion
        if (pending === null) {
          return reply(res, 409, { error: 'this session has no question waiting for an answer' })
        }
        const answer = normalizeAnswer(body.answers, pending.questions)
        const warm = keepAlive(res, settings.heartbeatMs)
        try {
          pending.answer(answer)
          // Answering resumes the same turn, so report its next decision point rather
          // than making the controller guess when to poll.
          if (body.wait === false) {
            void waitForTurn(entry)
            return reply(res, 200, summarize(entry))
          }
          const { question } = await waitForTurn(entry)
          return reply(res, 200, summarize(entry, question))
        } finally {
          warm.stop()
        }
      }

      if (route === '/resume') {
        const entry = requireEntry(body)
        // Explicitly re-attach a restored entry; harmless when already live.
        await ensureAgent(entry)
        return reply(res, 200, summarize(entry))
      }

      if (route === '/team') {
        const entry = requireEntry(body)
        const wanted = body.team === true
        const turningOn = wanted && entry.team !== true
        entry.team = wanted
        await applyTeamMode(entry)
        persist()
        const summary = summarize(entry)
        if (turningOn && entry.turns > 0) {
          // Enabling after a session has started records the choice but cannot add the
          // team tools: they are materialized into the agent's tool view at creation.
          // Turning Team OFF mid-session does take effect, so only this direction warns.
          summary.note = 'team mode recorded, but the team tools only appear in a session '
            + 'created with team:true; start a new session to use the shared task board'
        }
        return reply(res, 200, summary)
      }

      if (route === '/effort') {
        const entry = requireEntry(body)
        const effort = resolveEffort(body.effort)
        entry.effort = effort
        // A restored entry has no agent yet; resumeAgent re-applies this choice.
        if (entry.agent !== null) {
          entry.agent.model.select({
            provider: settings.provider,
            model: entry.model,
            reasoningEffort: effort,
          })
        }
        persist()
        return reply(res, 200, summarize(entry))
      }

      if (route === '/permission') {
        const entry = requireEntry(body)
        const permission = typeof body.permission === 'string' ? body.permission : ''
        ctx.permissionPresets.resolve(permission) // throws on an unknown preset
        entry.permission = permission
        if (entry.agent !== null) ctx.permissionPresets.set(entry.agent.session, permission)
        persist()
        return reply(res, 200, summarize(entry))
      }

      if (route === '/approval-mode') {
        const entry = requireEntry(body)
        entry.approvalMode = resolveApprovalMode(body.approvalMode)
        persist()
        return reply(res, 200, summarize(entry))
      }

      if (route === '/stop') {
        const entry = requireEntry(body)
        if (entry.agent !== null) entry.agent.cancel({ kind: 'user' })
        return reply(res, 200, summarize(entry))
      }

      if (route === '/dispose') {
        const entry = requireEntry(body)
        entries.delete(entry.sessionId)
        persist()
        // A restored entry was never live; disposing it only forgets the record.
        await entry.handle?.dispose().catch(() => {})
        return reply(res, 200, { disposed: entry.sessionId })
      }

      return reply(res, 404, { error: `unknown route ${route}` })
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500
      return reply(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  // Publish the route and the endpoint descriptor for clients.
  const disposeRoute = ctx.webServer.register({ kind: 'prefix', path: basePath, handler: handle })
  if (ctx.webServer.port !== undefined) {
    writeEndpoint(ctx.webServer.port, ctx.webServer.protocol, basePath)
  }

  // Release every agent this plugin owns when the plugin unloads.
  ctx.effect(() => () => {
    disposeRoute()
    // Persist before tearing down: this is exactly the reload path that used to make
    // every session disappear. The written registry is what the next activation
    // restores from.
    persist()
    for (const entry of entries.values()) {
      void entry.handle?.dispose().catch(() => {})
    }
    entries.clear()
  })
}
