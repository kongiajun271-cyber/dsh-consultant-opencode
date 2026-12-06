import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const stateFile = path.join(os.tmpdir(), `advisor-toggle-test-${process.pid}.json`)
process.env.DSH_ADVISOR_STATE_FILE = stateFile
fs.rmSync(stateFile, { force: true })

const plugin = await import(new URL('./index.js', import.meta.url).href)

const ok = (label) => console.log(`ok ${label}`)

/** Build a fake ctx whose llm.stream replays a scripted chunk list. */
function harness({ chunks = [], delayMs = 0, holdMs = 0 } = {}) {
  const state = { definition: undefined, requests: [], variables: new Map(), sections: [], routes: [] }
  const ctx = {
    tools: {
      register(definition) {
        state.definition = definition
        return () => {}
      },
    },
    llm: {
      async *stream(request) {
        state.requests.push(request)
        for (const chunk of chunks) {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
          yield chunk
        }
        if (holdMs > 0) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, holdMs)
            request.signal?.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(new Error('aborted by signal'))
            }, { once: true })
          })
        }
      },
    },
    systemPrompt: {
      variable(name, provider) {
        state.variables.set(name, provider)
        return () => {}
      },
      section(section) {
        state.sections.push(section)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        state.routes.push(route)
        return () => {}
      },
    },
    effect(callback) {
      return callback()
    },
  }
  return { ctx, state }
}

const done = { type: 'finish', reason: { kind: 'done' } }
const bodyOf = (request) => request.messages.map((message) => message.content.map((block) => block.text).join('')).join('\n')

// 1. defaults
{
  const { ctx, state } = harness()
  plugin.apply(ctx, undefined)
  assert.equal(state.definition.name, 'ask_advisor')
  assert.deepEqual(state.definition.parameters.required, ['question'])
  assert.equal(state.definition.parameters.properties.model, undefined)
  assert.equal(typeof state.definition.output.render, 'function')
  assert.equal(typeof state.definition.execute, 'function')
  ok('defaults')
}

// 2. multi-model schema
{
  const { ctx, state } = harness()
  plugin.apply(ctx, { models: [{ provider: 'opencode', model: 'gemini-3.8-flash' }, { provider: 'opencode', model: 'claude-opus-5-5' }] })
  assert.deepEqual(state.definition.parameters.properties.model.enum, ['gemini-3.8-flash', 'claude-opus-5-5'])
  ok('multi-model schema')
}

// 3. happy path
{
  const { ctx, state } = harness({ chunks: [{ type: 'reasoning-delta', index: 0, text: 'thinking' }, { type: 'text-delta', index: 1, text: 'Do X then Y.' }, done] })
  plugin.apply(ctx, undefined)
  const result = await state.definition.execute({ question: 'Should I refactor?' }, {})
  assert.equal(result.model, 'opencode/gemini-3.8-flash')
  assert.equal(result.answer, 'Do X then Y.')
  assert.equal(result.files, undefined)
  assert.equal(typeof result.elapsedMs, 'number')
  assert.equal(state.requests.length, 1)
  assert.match(bodyOf(state.requests[0]), /# Question\n\nShould I refactor\?/)
  assert.match(bodyOf(state.requests[0]), /no tools, no shell, no filesystem/)
  assert.equal(state.definition.output.render({}, result)[0].text, '[opencode/gemini-3.8-flash] Do X then Y.')
  ok('happy path')
}

// 4. files are inlined, missing files are reported
{
  const file = path.join(os.tmpdir(), 'advisor-test-fixture.txt')
  fs.writeFileSync(file, 'export const answer = 42\n', 'utf8')
  const { ctx, state } = harness({ chunks: [{ type: 'text-delta', index: 0, text: 'ok' }, done] })
  plugin.apply(ctx, undefined)
  const result = await state.definition.execute({ question: 'read it', files: [file, 'does-not-exist.txt'] }, {})
  const body = bodyOf(state.requests[0])
  assert.match(body, /export const answer = 42/)
  assert.match(body, /does-not-exist\.txt\n\n\(file not found relative to the caller's working directory\)/)
  assert.deepEqual(result.files, [file])
  fs.unlinkSync(file)
  ok('files')
}

// 5. upstream failure surfaces the code and message
{
  const { ctx, state } = harness({ chunks: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } }] })
  plugin.apply(ctx, undefined)
  await assert.rejects(() => state.definition.execute({ question: 'q' }, {}), /advisor call failed \(AUTH\): bad key/)
  ok('failure path')
}

// 6. timeout
{
  const { ctx, state } = harness({ chunks: [], holdMs: 5000 })
  plugin.apply(ctx, { timeoutMs: 60 })
  await assert.rejects(() => state.definition.execute({ question: 'q' }, {}), /advisor timed out after 60ms/)
  ok('timeout')
}

// 7. empty question and unknown model
{
  const { ctx, state } = harness()
  plugin.apply(ctx, { models: [{ provider: 'opencode', model: 'a' }, { provider: 'opencode', model: 'b' }] })
  await assert.rejects(() => state.definition.execute({ question: '   ' }, {}), /requires a non-empty question/)
  await assert.rejects(() => state.definition.execute({ question: 'q', model: 'zzz' }, {}), /does not know the advisor model "zzz"/)
  ok('validation')
}

// 8. unusable config is rejected loudly
{
  const { ctx } = harness()
  assert.throws(() => plugin.apply(ctx, { models: [] }), /config\.models must be a non-empty array/)
  assert.throws(() => plugin.apply(ctx, { timeoutMs: -1 }), /config\.timeoutMs must be a positive number/)
  ok('config validation')
}

/** Invoke a registered route handler with a synthetic request. */
function call(route, { method = 'GET', body, ip = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter()
    req.method = method
    req.socket = { remoteAddress: ip }
    req.setEncoding = () => {}
    req.destroy = () => {}
    const res = {
      status: 0,
      headers: undefined,
      payload: undefined,
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
        return this
      },
      end(text) {
        this.payload = text === undefined ? undefined : JSON.parse(text)
        resolve(this)
      },
    }
    route.handler(req, res)
    if (body !== undefined) {
      req.emit('data', body)
      req.emit('end')
    }
  })
}

// 9. the composer switch drives the prompt section
{
  const { ctx, state } = harness()
  plugin.apply(ctx, {
    models: [
      { provider: 'opencode', model: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { provider: 'opencode', model: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    ],
  })
  assert.equal(state.sections.length, 1)
  assert.equal(state.sections[0].name, 'advisory:opencode-advisor')
  assert.equal(state.sections[0].order, 9000)
  assert.equal(state.sections[0].text, '{{opencode_advisor_toggle}}')
  const toggle = state.variables.get('opencode_advisor_toggle')
  assert.equal(typeof toggle, 'function')
  assert.equal(toggle(), '')
  const route = state.routes.find((entry) => entry.path === '/dsh-advisor/state.json')
  assert.equal(route.kind, 'exact')

  const off = await call(route)
  assert.equal(off.status, 200)
  assert.equal(off.payload.enabled, false)
  assert.equal(off.payload.models.length, 2)

  const on = await call(route, { method: 'POST', body: JSON.stringify({ enabled: true, model: 'claude-opus-5-5' }) })
  assert.equal(on.status, 200)
  assert.equal(on.payload.enabled, true)
  assert.equal(on.payload.model, 'claude-opus-5-5')
  assert.match(toggle(), /Advisory consult is ON/)
  assert.match(toggle(), /claude-opus-5-5/)
  assert.match(toggle(), /ask_advisor/)

  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(persisted.enabled, true)
  assert.equal(persisted.model, 'claude-opus-5-5')

  assert.equal((await call(route, { method: 'POST', body: JSON.stringify({ model: 'nope' }) })).status, 400)
  assert.equal((await call(route, { method: 'POST', body: '{' })).status, 400)
  assert.equal((await call(route, { method: 'POST', body: JSON.stringify({ enabled: 'yes' }) })).status, 400)
  assert.equal((await call(route, { ip: '10.0.0.5' })).status, 403)
  assert.equal((await call(route, { method: 'DELETE' })).status, 405)

  const back = await call(route, { method: 'POST', body: JSON.stringify({ enabled: false }) })
  assert.equal(back.status, 200)
  assert.equal(toggle(), '')
  fs.rmSync(stateFile, { force: true })
  ok('composer switch')
}

console.log('ALL OK')
