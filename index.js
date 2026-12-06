/**
 * dsh-opencode-advisor
 *
 * Gives an OpenCode Zen model a read-only consulting seat.
 *
 * The advisor is a bare LLM call: it has no tools, no filesystem, no shell, no
 * sandbox. It can only read what the calling agent inlines (its question, an
 * optional context excerpt, and any files the caller names) and it can only
 * answer with text. Every actual change stays with the calling agent, which
 * owns the tools. That split is enforced by construction, not by prompt
 * compliance.
 *
 * Registers one tool (default `ask_advisor`).
 *
 * This module deliberately imports nothing. A profile plugin installed as a
 * `link:` dependency resolves its files to a real path outside the profile's
 * `node_modules`, where `@deepseek-ai/*` bare specifiers do not resolve; an
 * import-free module loads regardless of where it is linked from.
 *
 * @module dsh-opencode-advisor
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Stable Loader identity. */
export const name = 'opencode-advisor'

/**
 * Services used by this plugin: the tool registry, the LLM runtime, the prompt
 * assembler that carries the composer switch, and the loopback route the switch
 * talks to. Every one of them must be declared here — cordis throws on reading a
 * service property that the plugin never declared, so a lazy `ctx.get` fallback
 * cannot work.
 */
export const inject = ['tools', 'llm', 'systemPrompt', 'webServer']

/** Advisory contract sent as the advisor's system prompt. */
const SYSTEM_PROMPT = [
  'You are a consulting reviewer inside a coding harness. You are wired to a model, not to a machine:',
  'you have no tools, no shell, no filesystem, and no ability to change anything. Everything you know is in the message below.',
  '',
  'Your job is to think and advise, never to modify. The agent that called you owns the tools and performs the work.',
  '',
  'Answer with:',
  '1. a direct verdict or recommendation for the question asked;',
  '2. the reasoning that actually carries the verdict, including the evidence in the material that supports it;',
  '3. concrete, actionable next steps — file paths, symbol names, exact edits to attempt, or the exact checks to run;',
  '4. assumptions you had to make, and what you would need to see to confirm them.',
  '',
  'Be specific and terse. Prefer short paragraphs and bullets over prose. Do not pad, do not restate the question,',
  'and do not claim to have read or run anything that is not in the material. If the material is insufficient,',
  'say precisely which file, diff, log, or symptom the caller should inline next. Answer in the language of the question.',
].join('\n')

/** Defaults for every option; a missing or partial config is completed from here. */
const DEFAULTS = {
  toolName: 'ask_advisor',
  models: [{ provider: 'opencode', model: 'gemini-3.8-flash' }],
  reasoningEffort: undefined,
  maxTokens: undefined,
  timeoutMs: 180000,
  maxFiles: 8,
  maxFileChars: 60000,
  maxInlineChars: 160000,
}

/**
 * Complete a raw entry config with the defaults and reject unusable values.
 * @param raw - whatever the profile supplied (possibly nothing).
 * @returns a fully populated configuration.
 */
function normalizeConfig(raw) {
  const input = raw === undefined || raw === null ? {} : raw
  if (typeof input !== 'object' || Array.isArray(input)) throw new TypeError('opencode-advisor: config must be an object')

  const models = input.models === undefined ? DEFAULTS.models : input.models
  if (!Array.isArray(models) || models.length === 0) throw new TypeError('opencode-advisor: config.models must be a non-empty array')
  for (const entry of models) {
    if (entry === null || typeof entry !== 'object') throw new TypeError('opencode-advisor: each config.models item must be an object')
    if (typeof entry.provider !== 'string' || entry.provider.length === 0) throw new TypeError('opencode-advisor: config.models[].provider must be a non-empty string')
    if (typeof entry.model !== 'string' || entry.model.length === 0) throw new TypeError('opencode-advisor: config.models[].model must be a non-empty string')
  }

  const number = (key) => {
    const value = input[key] === undefined ? DEFAULTS[key] : input[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new TypeError(`opencode-advisor: config.${key} must be a positive number`)
    return value
  }
  const toolName = input.toolName === undefined ? DEFAULTS.toolName : input.toolName
  if (typeof toolName !== 'string' || toolName.length === 0) throw new TypeError('opencode-advisor: config.toolName must be a non-empty string')

  return {
    toolName,
    models: models.map((entry) => ({ provider: entry.provider, model: entry.model, ...(typeof entry.label === 'string' ? { label: entry.label } : {}) })),
    reasoningEffort: input.reasoningEffort ?? DEFAULTS.reasoningEffort,
    maxTokens: input.maxTokens ?? DEFAULTS.maxTokens,
    timeoutMs: number('timeoutMs'),
    maxFiles: Math.floor(number('maxFiles')),
    maxFileChars: Math.floor(number('maxFileChars')),
    maxInlineChars: Math.floor(number('maxInlineChars')),
  }
}

/** Where the composer switch persists its choice; the host process writes it, not a sandboxed tool. */
const STATE_FILE = process.env.DSH_ADVISOR_STATE_FILE ?? path.join(os.homedir(), '.dsh', '.dsh-advisor-toggle.json')

/** Route the composer switch reads and writes. */
const ROUTE_PATH = '/dsh-advisor/state.json'

/**
 * Read the persisted switch state, falling back to "off" with the first configured model.
 * @param models - the configured advisor models.
 */
function loadState(models) {
  const fallback = { enabled: false, model: models[0].model, updatedAt: null }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return fallback
  }
  if (parsed === null || typeof parsed !== 'object') return fallback
  const known = models.some((entry) => entry.model === parsed.model)
  return {
    enabled: parsed.enabled === true,
    model: known ? parsed.model : fallback.model,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
  }
}

/**
 * Persist the switch state.
 * @param state - `{ enabled, model }` to store.
 * @returns the stored state including its timestamp.
 */
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  const payload = { version: 1, enabled: state.enabled, model: state.model, updatedAt: new Date().toISOString() }
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return payload
}

/**
 * Register the advisory tool.
 * @param ctx - host services (`tools`, `llm`).
 * @param raw - the entry config, completed by {@link normalizeConfig}.
 */
export function apply(ctx, raw) {
  const config = normalizeConfig(raw)
  const models = config.models
  const byModel = new Map(models.map((entry) => [entry.model, entry]))
  const modelIds = models.map((entry) => entry.model)

  /** Human label for a configured advisor model. */
  const labelOf = (id) => {
    const entry = byModel.get(id)
    return entry !== undefined && typeof entry.label === 'string' ? entry.label : ''
  }

  /** Prompt-section text: empty while the switch is off, so the section disappears. */
  function promptText() {
    const state = loadState(models)
    if (!state.enabled) return ''
    const label = labelOf(state.model)
    const named = label.length > 0 ? `\`${state.model}\` (${label})` : `\`${state.model}\``
    return [
      `Advisory consult is ON; the advisor model is ${named}.`,
      `Before a non-trivial change — rewriting a module, deleting files, migrating config, or rewiring plugins — call \`${config.toolName}\` once with the intended change and the relevant excerpt, fold the recommendations into your plan, then carry out every edit yourself.`,
      'The advisor has no tools and cannot act, so never wait on it to produce work. Skip the consult for trivial or mechanical edits.',
    ].join(' ')
  }

  /** Publish the switch state to the composer and keep the prompt section current. */
  function wirePrompt(prompt) {
    if (!prompt || typeof prompt.section !== 'function' || typeof prompt.variable !== 'function') return
    prompt.variable('opencode_advisor_toggle', promptText)
    prompt.section({ name: 'advisory:opencode-advisor', order: 9000, text: '{{opencode_advisor_toggle}}' })
  }

  /** Serve the composer switch: GET reads the state, POST updates it. */
  function registerRoutes(server) {
    if (!server || typeof server.register !== 'function') return
    ctx.effect(() => server.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler(req, res) {
        const address = req.socket?.remoteAddress
        const loopback = !address || address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        if (!loopback) return send(403, { error: 'forbidden' })
        const describe = () => {
          const state = loadState(models)
          return {
            enabled: state.enabled,
            model: state.model,
            updatedAt: state.updatedAt,
            models: models.map((entry) => ({
              id: entry.model,
              label: typeof entry.label === 'string' ? entry.label : entry.model,
              provider: entry.provider,
            })),
          }
        }
        if (req.method === 'GET' || req.method === 'HEAD') return send(200, describe())
        if (req.method !== 'POST') return send(405, { error: 'method not allowed' })
        let body = ''
        req.setEncoding('utf8')
        req.on('data', (chunk) => {
          body += chunk
          if (body.length > 4096) req.destroy()
        })
        req.on('end', () => {
          let patch
          try {
            patch = body.length === 0 ? {} : JSON.parse(body)
          } catch {
            return send(400, { error: 'invalid json' })
          }
          if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return send(400, { error: 'body must be an object' })
          const current = loadState(models)
          const next = { enabled: current.enabled, model: current.model }
          if (patch.enabled !== undefined) {
            if (typeof patch.enabled !== 'boolean') return send(400, { error: 'enabled must be a boolean' })
            next.enabled = patch.enabled
          }
          if (patch.model !== undefined) {
            if (typeof patch.model !== 'string' || !byModel.has(patch.model)) return send(400, { error: 'unknown model' })
            next.model = patch.model
          }
          try {
            saveState(next)
          } catch (error) {
            return send(500, { error: String(error?.message ?? error) })
          }
          return send(200, describe())
        })
      },
    }))
  }

  wirePrompt(ctx.systemPrompt)
  registerRoutes(ctx.webServer)

  /** Build the request payload: the question plus whatever material the caller inlines. */
  function buildBody(question, context, files, cwd) {
    const material = []
    const included = []
    let inline = 0
    if (typeof context === 'string' && context.trim().length > 0) {
      const excerpt = context.trim()
      material.push(`## Inlined context\n\n${excerpt}`)
      inline += excerpt.length
    }
    for (const raw of files) {
      const target = path.isAbsolute(raw) ? raw : path.resolve(cwd ?? process.cwd(), raw)
      let stat
      try {
        stat = fs.statSync(target)
      } catch {
        material.push(`## ${raw}\n\n(file not found relative to the caller's working directory)`)
        continue
      }
      if (!stat.isFile()) {
        material.push(`## ${raw}\n\n(not a regular file)`)
        continue
      }
      const full = fs.readFileSync(target, 'utf8')
      const text = full.length > config.maxFileChars ? `${full.slice(0, config.maxFileChars)}\n…(truncated)` : full
      if (inline + text.length > config.maxInlineChars) {
        material.push(`## ${raw}\n\n(omitted: the ${config.maxInlineChars}-character inline budget is exhausted)`)
        continue
      }
      material.push(`## ${raw}\n\n\`\`\`\n${text}\n\`\`\``)
      included.push(raw)
      inline += text.length
    }
    const parts = [`# Question\n\n${question}`]
    if (material.length > 0) parts.push(`# Material\n\n${material.join('\n\n')}`)
    return { body: parts.join('\n\n'), included }
  }

  const properties = {
    question: {
      type: 'string',
      description: 'The question or decision you want a second opinion on. State what you are about to do and what you are unsure about.',
    },
    context: {
      type: 'string',
      description: 'Material to inline verbatim: a diff, an error message, a snippet, prior findings. The advisor cannot read files on its own.',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: `Paths (absolute, or relative to the session working directory) whose full text you want the advisor to read. At most ${config.maxFiles} files; each file and the total are truncated.`,
    },
  }
  if (models.length > 1) {
    const catalogue = models.map((entry) => (entry.label === undefined ? entry.model : `${entry.model} (${entry.label})`)).join(', ')
    properties.model = {
      type: 'string',
      enum: modelIds,
      description: `Which advisor model to consult: ${catalogue}. Defaults to ${models[0].model}.`,
    }
  }

  const outputSchema = {
    type: 'object',
    properties: {
      model: { type: 'string' },
      answer: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } },
      elapsedMs: { type: 'number' },
    },
    required: ['model', 'answer'],
  }

  ctx.tools.register({
    name: config.toolName,
    description: `Consult a read-only advisory model (${models.map((entry) => `${entry.provider}/${entry.model}`).join(', ')}) for a second opinion. The advisor has no tools and cannot read, run, or change anything: it only sees the question, the context you inline, and the files you name, and it answers with analysis and recommended steps. Call it when the user explicitly asks for a consultation, or when the active system prompt carries the advisory-consult section (the composer switch is ON) and you are about to make a non-trivial change. Never call it merely because a change looks risky while that switch is OFF. The calling agent keeps every tool and performs all edits itself.`,
    parameters: {
      type: 'object',
      properties,
      required: ['question'],
    },
    output: {
      schema: outputSchema,
      render: (_args, value) => [{
        type: 'text',
        text: `[${value.model}] ${value.answer}`,
      }],
    },
    async execute(args, exec) {
      const question = String(args?.question ?? '').trim()
      if (question.length === 0) throw new Error(`${config.toolName} requires a non-empty question`)
      const picked = args?.model === undefined ? models[0] : byModel.get(String(args.model))
      if (picked === undefined) throw new Error(`${config.toolName} does not know the advisor model "${args?.model}"`)
      const files = Array.isArray(args?.files) ? args.files.slice(0, config.maxFiles).map(String) : []
      const cwd = exec?.agent?.session?.header?.cwd
      const { body, included } = buildBody(question, args?.context, files, cwd)

      const controller = new AbortController()
      const timedOut = { hit: false }
      const timer = setTimeout(() => {
        timedOut.hit = true
        controller.abort()
      }, config.timeoutMs)
      const forwardAbort = () => controller.abort()
      if (exec?.signal !== undefined) {
        if (exec.signal.aborted) controller.abort()
        else exec.signal.addEventListener('abort', forwardAbort, { once: true })
      }

      let answer = ''
      let reasoning = ''
      let finish
      const startedAt = Date.now()
      try {
        for await (const chunk of ctx.llm.stream({
          provider: picked.provider,
          model: picked.model,
          messages: [
            { role: 'system', content: [{ type: 'text', text: SYSTEM_PROMPT }] },
            { role: 'user', content: [{ type: 'text', text: body }] },
          ],
          ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
          ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
          signal: controller.signal,
        })) {
          if (chunk.type === 'text-delta') answer += chunk.text
          else if (chunk.type === 'reasoning-delta') reasoning += chunk.text
          else if (chunk.type === 'finish') finish = chunk.reason
        }
      } catch (error) {
        if (timedOut.hit) throw new Error(`advisor timed out after ${config.timeoutMs}ms`)
        throw error
      } finally {
        clearTimeout(timer)
        exec?.signal?.removeEventListener('abort', forwardAbort)
      }

      if (finish?.kind === 'error') {
        const failure = finish.failure ?? {}
        throw new Error(`advisor call failed (${failure.code ?? 'unknown'}): ${failure.message ?? 'no message'}`)
      }
      if (finish?.kind === 'aborted' && !timedOut.hit && exec?.signal?.aborted !== true) {
        throw new Error('advisor call was aborted')
      }
      const text = answer.trim()
      if (text.length === 0) {
        const hint = reasoning.trim().length > 0 ? ' The model only produced reasoning tokens.' : ''
        throw new Error(`advisor returned no text.${hint}`)
      }
      return {
        model: `${picked.provider}/${picked.model}`,
        answer: text,
        ...(included.length === 0 ? {} : { files: included }),
        elapsedMs: Date.now() - startedAt,
      }
    },
  })
}
