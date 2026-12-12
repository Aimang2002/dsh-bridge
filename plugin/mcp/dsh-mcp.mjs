#!/usr/bin/env node
/**
 * MCP stdio server that fronts the DSH external-agent bridge.
 *
 * Add it to an MCP client (Claude Code, Codex, anything MCP) and it exposes the
 * live DeepSeek Harness sessions that the `dsh-external-bridge` plugin creates in
 * the desktop GUI.
 *
 * stdout carries MCP JSON-RPC only; every diagnostic goes to stderr.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PROTOCOL_VERSION = '2025-06-18'

/**
 * Every MCP revision this server can serve. The tool surface it implements
 * (list/call, plus `initialize`) has been stable across all of them, so the
 * client's own revision is echoed back and no client has to downgrade.
 */
const SUPPORTED_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])

/**
 * Pick the revision to answer with: the client's when this server can serve it,
 * otherwise this server's newest. A strict client that only speaks one revision
 * therefore still gets its own back.
 * @param requested - revision the client asked for, or undefined.
 * @returns the revision to declare in the initialize result.
 */
function negotiateVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_VERSIONS.has(requested)) return requested
  return PROTOCOL_VERSION
}

function bridgeDir() {
  return path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'external-bridge')
}

/** Resolve the host endpoint and bearer token written by the plugin. */
function connection() {
  const explicit = process.env.DSH_BRIDGE_URL
  if (explicit) {
    const token = process.env.DSH_BRIDGE_TOKEN
    if (!token) throw new Error('DSH_BRIDGE_URL is set but DSH_BRIDGE_TOKEN is missing')
    return { base: explicit.replace(/\/+$/, ''), token }
  }
  const dir = bridgeDir()
  const endpointFile = path.join(dir, 'endpoint.json')
  const tokenFile = path.join(dir, 'token')
  if (!fs.existsSync(endpointFile) || !fs.existsSync(tokenFile)) {
    throw new Error(
      `no bridge endpoint at ${endpointFile}. Install and enable the ` +
        `"External agent bridge" plugin in DeepSeek Harness, then restart the app.`,
    )
  }
  const endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8'))
  const token = fs.readFileSync(tokenFile, 'utf8').trim()
  const scheme = String(endpoint.protocol ?? 'http:').replace(':', '')
  const base = `${scheme}://127.0.0.1:${endpoint.port}${endpoint.basePath ?? '/x-external'}`
  return { base, token }
}

/**
 * Call one bridge route.
 *
 * The plugin serves its read-only routes over GET and its mutating routes over
 * POST, so the verb is part of the contract rather than an implementation
 * detail — posting to `/status` is a 404, not a silent fallback.
 * @param route - path below the bridge base path.
 * @param payload - object encoded as the JSON body (POST) or the query string (GET).
 * @param method - HTTP verb the plugin expects for this route.
 * @returns the parsed response body.
 */
async function call(route, payload, method = 'POST') {
  const { base, token } = connection()
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (value !== undefined && value !== null) query.set(key, String(value))
  }
  const url = method === 'GET' && query.size > 0 ? `${base}${route}?${query}` : `${base}${route}`
  const response = await fetch(url, {
    method,
    headers: method === 'GET'
      ? { authorization: `Bearer ${token}` }
      : { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(method === 'GET' ? {} : { body: JSON.stringify(payload ?? {}) }),
  })
  const text = await response.text()
  let parsed
  try {
    parsed = text.length > 0 ? JSON.parse(text) : {}
  } catch {
    throw new Error(`bridge returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`)
  }
  if (!response.ok) throw new Error(parsed.error ?? `HTTP ${response.status}`)
  return parsed
}

const TOOLS = [
  {
    name: 'ask_dsh',
    description:
      'Hand a task to DeepSeek Harness. Creates a real conversation that appears in the DSH desktop app, ' +
      'runs it, and returns DeepSeek\'s final answer plus the session id for follow-ups. Use it for work you ' +
      'want DeepSeek to do rather than doing it yourself. For a job that may run longer than a couple of ' +
      'minutes, pass wait:false and poll dsh_status — the turn keeps running in DSH either way, but a long ' +
      'held call can be cut off by the client\'s own MCP timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The complete task. DeepSeek sees only this text and the workspace.' },
        cwd: { type: 'string', description: 'Absolute workspace directory. Defaults to the host process directory.' },
        model: { type: 'string', description: 'Model id, e.g. deepseek-flash or deepseek-v4-pro.' },
        effort: { type: 'string', enum: ['off', 'low', 'high', 'max'], description: 'Reasoning effort.' },
        permission: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Sandbox tier for the session. Changing it later is allowed.',
        },
        approvalMode: {
          type: 'string',
          enum: ['allow', 'deny', 'gui'],
          description:
            'Who answers approval prompts: allow = this client, deny = reject all, gui = the human in the DSH app.',
        },
        team: {
          type: 'boolean',
          description:
            'Enable Agent Teams (a durable shared task board across subagents) for this session. ' +
            'Off by default, matching DSH. When on, the team_task_* tools and the shared task board appear.',
        },
        wait: {
          type: 'boolean',
          description:
            'Default true: wait for the turn to settle and return its answer. Set false for long jobs — ' +
            'returns the sessionId at once and the work continues in DSH; poll dsh_status for the result.',
        },
        images: {
          type: 'array',
          description:
            'Images to place directly into the prompt, so DeepSeek sees them without calling a tool. ' +
            'Give either a "path" (same machine as the bridge) or base64 "data" (any machine). ' +
            'PNG, JPEG, WebP, or GIF; the type is sniffed from the bytes, not the filename.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Image file path; relative paths resolve against cwd.' },
              data: { type: 'string', description: 'Canonical base64 of the image bytes.' },
              name: { type: 'string', description: 'Optional display name for base64 data.' },
            },
          },
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'continue_dsh',
    description: 'Send another turn to an existing DeepSeek Harness session, keeping its history and workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id returned by ask_dsh.' },
        task: { type: 'string', description: 'The follow-up instruction.' },
        wait: {
          type: 'boolean',
          description: 'Default true; false returns the sessionId immediately for a long turn.',
        },
        images: {
          type: 'array',
          description:
            'Images to place directly into this turn, same shape as ask_dsh: a "path" or base64 "data" each.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              data: { type: 'string' },
              name: { type: 'string' },
            },
          },
        },
      },
      required: ['sessionId', 'task'],
    },
  },
  {
    name: 'dsh_status',
    description: 'Read one DeepSeek Harness session (answer so far, whether it is still running, tools, approvals).',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'list_dsh_sessions',
    description: 'List every DeepSeek Harness session this bridge is currently driving.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_dsh_effort',
    description: 'Change the reasoning effort of a running DeepSeek Harness session, effective from its next step.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        effort: { type: 'string', enum: ['off', 'low', 'high', 'max'] },
      },
      required: ['sessionId', 'effort'],
    },
  },
  {
    name: 'set_dsh_permission',
    description:
      'Change the sandbox tier of a running DeepSeek Harness session. read-only refuses writes, ' +
      'workspace-write confines them to the session workspace, danger-full-access allows anything.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        permission: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      },
      required: ['sessionId', 'permission'],
    },
  },
  {
    name: 'set_dsh_approval_mode',
    description:
      'Choose who answers approval prompts for a session: allow (this client, automatic), ' +
      'deny (reject everything), or gui (hand each prompt to the human in the DeepSeek Harness app).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        approvalMode: { type: 'string', enum: ['allow', 'deny', 'gui'] },
      },
      required: ['sessionId', 'approvalMode'],
    },
  },
  {
    name: 'set_dsh_team',
    description:
      'Turn Agent Teams on or off for an existing session. Enabling gives the session the shared task board ' +
      'and its team_task_* tools from the next step; subagents it spawns inherit it.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        team: { type: 'boolean' },
      },
      required: ['sessionId', 'team'],
    },
  },
  {
    name: 'stop_dsh',
    description: 'Cancel the running turn of a DeepSeek Harness session without discarding the conversation.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'answer_dsh',
    description:
      'Answer a question DeepSeek Harness asked and is now blocked on. Use this whenever ask_dsh or continue_dsh ' +
      'returns a non-null "question": the turn is parked until you answer it. You may decide yourself, or ask ' +
      'your own human first and relay their choice. Every question id in that payload needs an entry.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id that returned the question.' },
        answers: {
          type: 'object',
          description:
            'Answers keyed by question id. A string means one selected option label; an array means several; ' +
            '{"selected": [...], "custom": "..."} also carries free text.',
          additionalProperties: true,
        },
      },
      required: ['sessionId', 'answers'],
    },
  },
]

async function executeTool(name, args) {
  switch (name) {
    case 'ask_dsh':
      return call('/ask', args)
    case 'continue_dsh':
      return call('/followup', args)
    case 'dsh_status':
      return call('/status', { sessionId: args.sessionId }, 'GET')
    case 'list_dsh_sessions':
      return call('/sessions', {}, 'GET')
    case 'set_dsh_effort':
      return call('/effort', args)
    case 'set_dsh_permission':
      return call('/permission', args)
    case 'set_dsh_approval_mode':
      return call('/approval-mode', args)
    case 'stop_dsh':
      return call('/stop', args)
    case 'answer_dsh':
      return call('/answer', args)
    case 'set_dsh_team':
      return call('/team', args)
    default:
      throw new Error(`unknown tool ${name}`)
  }
}

// ------------------------------------------------------------- stdio plumbing

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function result(id, payload) {
  send({ jsonrpc: '2.0', id, result: payload })
}

function failure(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

async function dispatch(message) {
  const { id, method, params } = message
  const isRequest = id !== undefined

  try {
    switch (method) {
      case 'initialize':
        return result(id, {
          protocolVersion: negotiateVersion(params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh-external-bridge', version: '0.1.0' },
        })
      case 'notifications/initialized':
      case 'initialized':
        return undefined
      case 'ping':
        return result(id, {})
      case 'tools/list':
        return result(id, { tools: TOOLS })
      case 'tools/call': {
        const name = params?.name
        if (!TOOLS.some((tool) => tool.name === name)) {
          return failure(id, -32602, `unknown tool ${name}`)
        }
        try {
          const payload = await executeTool(name, params?.arguments ?? {})
          return result(id, {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError: false,
          })
        } catch (error) {
          return result(id, {
            content: [{ type: 'text', text: `DeepSeek Harness bridge error: ${error.message}` }],
            isError: true,
          })
        }
      }
      default:
        if (isRequest) return failure(id, -32601, `method not found: ${method}`)
        return undefined
    }
  } catch (error) {
    if (isRequest) failure(id, -32603, error instanceof Error ? error.message : String(error))
  }
}

let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line.length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      process.stderr.write(`dsh-mcp: ignoring non-JSON input line\n`)
      continue
    }
    void dispatch(message)
  }
})

process.stdin.on('end', () => process.exit(0))
