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
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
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
export const inject = ['webServer', 'agents', 'permissionPresets', 'attachments']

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
    maxBodyBytes: Number.isFinite(raw.maxBodyBytes) ? raw.maxBodyBytes : DEFAULTS.maxBodyBytes,
    allowedRoots: Array.isArray(raw.allowedRoots) ? raw.allowedRoots : [],
  }
  const token = ensureToken(raw.token)

  /** sessionId -> live bridge entry. */
  const entries = new Map()
  /** Every approval dispatch this plugin observed, for diagnosis via /health. */
  const approvalTrace = []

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
      createdAt: Date.now(),
    }
    entries.set(sessionId, entry)

    try {
      // A bare `agents.create` produces an agent with only globally scoped tools.
      // The preset is what composes a normal session's tool set, so resolve and
      // mount the same default preset the GUI's own new-session path uses.
      const presets = ctx.get('agentPresets')
      const presetId = presets === undefined ? undefined : (await presets.resolve(undefined)).id
      entry.preset = presetId

      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: options.cwd, ...(presetId === undefined ? {} : { agentPreset: presetId }) },
        agentOptions: { provider: settings.provider, model: options.model, reasoningEffort: options.effort },
        setup: async (agentCtx) => {
          if (presets !== undefined && presetId !== undefined) {
            await presets.mount(agentCtx, presetId)
          }
        },
      })
      entry.handle = handle
      ctx.permissionPresets.set(handle.agent.session, options.permission)
      entry.agent = handle.agent

      // Without a Workspace attachment the session persists but never appears in
      // the sidebar: the sidebar lists Workspace members, not raw session logs.
      // Attaching requires the Workspace path to equal the session cwd exactly,
      // so reuse the Workspace for this directory or create one.
      entry.workspace = await attachToWorkspace(options.cwd, sessionId)
    } catch (error) {
      entries.delete(sessionId)
      throw error
    }

    const outcome = await queueTask(entry, options.task, options.images ?? [])
    return { entry, ...outcome }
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
    entry.text = ''
    entry.tools = []
    if (imageRefs.length > 0) entry.imagesSeen = (entry.imagesSeen ?? 0) + imageRefs.length
    const outcome = waitForTurn(entry)
    entry.agent.followup(userMessage(task, imageRefs))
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
        const { entry, question } = await startRun({
          task,
          images,
          cwd,
          effort: resolveEffort(body.effort),
          model: typeof body.model === 'string' ? body.model : settings.model,
          permission: typeof body.permission === 'string' ? body.permission : settings.permission,
          approvalMode: resolveApprovalMode(body.approvalMode),
        })
        return reply(res, 200, summarize(entry, question))
      }

      if (route === '/followup') {
        const entry = requireEntry(body)
        const task = typeof body.task === 'string' ? body.task : ''
        if (task.trim().length === 0) return reply(res, 400, { error: 'task is required' })
        const imageRefs = await admitImages(body.images, entry.cwd)
        const { question } = await queueTask(entry, task, imageRefs)
        return reply(res, 200, summarize(entry, question))
      }

      if (route === '/answer') {
        const entry = requireEntry(body)
        const pending = entry.pendingQuestion
        if (pending === null) {
          return reply(res, 409, { error: 'this session has no question waiting for an answer' })
        }
        const answer = normalizeAnswer(body.answers, pending.questions)
        pending.answer(answer)
        // Answering resumes the same turn, so report its next decision point rather
        // than making the controller guess when to poll.
        const { question } = await waitForTurn(entry)
        return reply(res, 200, summarize(entry, question))
      }

      if (route === '/effort') {
        const entry = requireEntry(body)
        const effort = resolveEffort(body.effort)
        entry.agent.model.select({
          provider: settings.provider,
          model: entry.model,
          reasoningEffort: effort,
        })
        entry.effort = effort
        return reply(res, 200, summarize(entry))
      }

      if (route === '/permission') {
        const entry = requireEntry(body)
        const permission = typeof body.permission === 'string' ? body.permission : ''
        ctx.permissionPresets.resolve(permission) // throws on an unknown preset
        ctx.permissionPresets.set(entry.agent.session, permission)
        entry.permission = permission
        return reply(res, 200, summarize(entry))
      }

      if (route === '/approval-mode') {
        const entry = requireEntry(body)
        entry.approvalMode = resolveApprovalMode(body.approvalMode)
        return reply(res, 200, summarize(entry))
      }

      if (route === '/stop') {
        const entry = requireEntry(body)
        entry.agent.cancel({ kind: 'user' })
        return reply(res, 200, summarize(entry))
      }

      if (route === '/dispose') {
        const entry = requireEntry(body)
        entries.delete(entry.sessionId)
        await entry.handle.dispose().catch(() => {})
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
    for (const entry of entries.values()) {
      void entry.handle?.dispose().catch(() => {})
    }
    entries.clear()
  })
}
