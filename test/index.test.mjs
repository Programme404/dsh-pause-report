import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'

import { apply, inject } from '../index.js'
import { CONTINUED_INSTRUCTION_PREFIX } from '../lib/service.js'

function deferred() {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

function makeAgent() {
  const idle = deferred()
  return {
    id: 'session-route',
    status: 'running',
    session: { id: 'session-route', header: {} },
    cancelCalls: [],
    cancel(cause, options) {
      this.cancelCalls.push({ cause, options })
    },
    followupCalls: [],
    followup(message) {
      this.followupCalls.push(message)
    },
    whenIdle() {
      return this.status === 'idle' ? Promise.resolve() : idle.promise
    },
    finishTurn() {
      if (this.status === 'idle') return
      this.status = 'idle'
      idle.resolve()
    },
  }
}

function makeHarness(config = {}) {
  const agent = makeAgent()
  const prompts = []
  let goal = {
    id: 'goal-route',
    revision: 1,
    phase: 'active',
    activation: 'armed',
    roundsStarted: 0,
    maxGoalRounds: 256,
  }
  const goals = {
    get(current) { return current === agent ? goal : undefined },
    pause(current, ref) {
      assert.equal(current, agent)
      assert.equal(ref.id, goal.id)
      assert.equal(ref.revision, goal.revision)
      goal = { ...goal, phase: 'paused', activation: 'disarmed', revision: goal.revision + 1 }
      return goal
    },
    resume(current, ref) {
      assert.equal(current, agent)
      assert.equal(ref.id, goal.id)
      assert.equal(ref.revision, goal.revision)
      goal = { ...goal, phase: 'active', activation: 'armed', revision: goal.revision + 1 }
      return goal
    },
  }
  const routes = new Map()
  const listeners = new Map()
  const guards = []
  const provided = new Map()
  const ctx = {
    effect(setup) { return setup() },
    provide(name, value) {
      provided.set(name, value)
      return () => provided.delete(name)
    },
    agents: { get: (id) => (id === agent.id ? agent : undefined) },
    goals,
    sessionController: {
      async prompt(request) {
        prompts.push(request)
        return { accepted: true }
      },
    },
    tools: {
      guard(guard) {
        guards.push(guard)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
      return () => {}
    },
    logger: { warn() {} },
  }
  apply(ctx, config)
  return {
    agent,
    ctx,
    routes,
    listeners,
    prompts,
    guards,
    provided,
    state: () => goal,
    emit(name, ...args) {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
  }
}

async function callRoute(route, {
  method = 'GET',
  url,
  body,
  remoteAddress = '127.0.0.1',
  host = '127.0.0.1:64406',
  origin,
  contentType = 'application/json',
  principalKind = 'owner',
} = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from(payload === '' ? [] : [Buffer.from(payload)])
  req.method = method
  req.url = url
  req.headers = { host, ...(body === undefined ? {} : { 'content-type': contentType }) }
  if (origin !== undefined) req.headers.origin = origin
  req.socket = { remoteAddress }
  let status
  let ended = false
  let raw = ''
  const res = {
    get writableEnded() { return ended },
    writeHead(nextStatus) { status = nextStatus },
    end(chunk) { raw = String(chunk ?? ''); ended = true },
  }
  const peer = principalKind === null ? undefined : { principal: { kind: principalKind } }
  await route.handler(req, res, peer)
  return { status, body: JSON.parse(raw) }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

test('installs the expected Host dependencies and routes', () => {
  assert.deepEqual(inject, ['agents', 'goals', 'sessionController', 'tools', 'webServer'])
  const host = makeHarness()
  assert.equal(host.guards.length, 1)
  assert.deepEqual([...host.routes.keys()].sort(), [
    '/api/pause-report/continue',
    '/api/pause-report/pause',
    '/api/pause-report/state',
  ])
  for (const route of host.routes.values()) assert.equal(route.auth, 'required')
  for (const event of ['session/event', 'agent/status', 'agent/disposed', 'agent/inbox/discarded', 'session/disposed']) {
    assert.ok((host.listeners.get(event)?.length ?? 0) >= 1, `missing listener ${event}`)
  }
})

test('exposes the configured official button flag through state and action responses', async () => {
  const host = makeHarness({ useOfficialButton: true })
  const stateRoute = host.routes.get('/api/pause-report/state')
  const pauseRoute = host.routes.get('/api/pause-report/pause')
  const state = await callRoute(stateRoute, {
    url: '/api/pause-report/state?sessionId=session-route',
  })
  assert.equal(state.status, 200)
  assert.equal(state.body.useOfficialButton, true)

  const paused = await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route' },
  })
  assert.equal(paused.status, 200)
  assert.equal(paused.body.useOfficialButton, true)
})

test('serves state and performs pause/report/continue through the routes', async () => {
  const host = makeHarness()
  const stateRoute = host.routes.get('/api/pause-report/state')
  const pauseRoute = host.routes.get('/api/pause-report/pause')
  const continueRoute = host.routes.get('/api/pause-report/continue')

  let response = await callRoute(stateRoute, { url: '/api/pause-report/state?sessionId=session-route' })
  assert.equal(response.status, 200)
  assert.equal(response.body.supported, true)
  assert.equal(response.body.canPause, true)
  assert.equal(response.body.running, true)
  assert.equal(response.body.useOfficialButton, false)

  response = await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route' },
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.pause.phase, 'waiting-boundary')
  assert.equal(host.prompts.length, 0)

  host.emit('session/event', host.agent.session, { type: 'step/end' })
  await flush()
  assert.equal(host.state().phase, 'paused')
  assert.equal(host.agent.cancelCalls.length, 1)
  host.agent.finishTurn()
  await flush()
  assert.equal(host.prompts.length, 0)
  assert.equal(host.agent.followupCalls.length, 1)
  const reportMessage = host.agent.followupCalls[0]
  assert.equal(reportMessage.source.kind, 'pause-report')

  host.emit('session/event', host.agent.session, {
    type: 'user/message',
    data: reportMessage,
  })
  assert.match(host.guards[0]({ agent: host.agent }), /暂停/)
  host.emit('session/event', host.agent.session, {
    type: 'turn/end',
    data: { reason: { kind: 'completed' } },
  })

  response = await callRoute(stateRoute, { url: '/api/pause-report/state?sessionId=session-route' })
  assert.equal(response.body.pause.phase, 'paused')
  assert.equal(response.body.canContinue, true)

  response = await callRoute(continueRoute, {
    method: 'POST',
    url: '/api/pause-report/continue',
    body: { sessionId: 'session-route', instruction: '补一条测试再继续' },
  })
  assert.equal(response.status, 200)
  assert.equal(host.prompts.length, 1)
  assert.match(host.prompts[0].content[0].text, /补一条测试再继续/)
  assert.equal(host.state().phase, 'active')
  assert.equal(response.body.pause, null)
  assert.equal(host.guards[0]({ agent: host.agent }), undefined)
})

test('accepts remote owner requests admitted by DSH', async () => {
  const host = makeHarness()
  const stateRoute = host.routes.get('/api/pause-report/state')
  const pauseRoute = host.routes.get('/api/pause-report/pause')
  const continueRoute = host.routes.get('/api/pause-report/continue')
  // DSH Connection checks Host, Origin and credentials before the route
  // handler runs; these routes only reject non-owner Peers.
  const remote = {
    remoteAddress: '192.168.1.4',
    host: 'dsh.example.test:3080',
    origin: 'http://dsh.example.test:3080',
  }
  assert.equal((await callRoute(stateRoute, {
    url: '/api/pause-report/state?sessionId=session-route',
    ...remote,
  })).status, 200)
  const paused = await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route' },
    ...remote,
  })
  assert.equal(paused.status, 200)
  assert.equal(paused.body.pause.phase, 'waiting-boundary')
  assert.equal((await callRoute(continueRoute, {
    url: '/api/pause-report/continue',
    ...remote,
  })).status, 405)
  assert.equal((await callRoute(stateRoute, {
    url: '/api/pause-report/state?sessionId=session-route',
    ...remote,
    principalKind: 'guest',
  })).status, 403)
  assert.equal((await callRoute(stateRoute, {
    url: '/api/pause-report/state?sessionId=session-route',
    ...remote,
    principalKind: null,
  })).status, 403)
})

test('rejects non-owner, wrong-method and malformed action requests', async () => {
  const host = makeHarness()
  const stateRoute = host.routes.get('/api/pause-report/state')
  const pauseRoute = host.routes.get('/api/pause-report/pause')
  assert.equal((await callRoute(stateRoute, {
    url: '/api/pause-report/state?sessionId=session-route',
    principalKind: 'guest',
  })).status, 403)
  assert.equal((await callRoute(stateRoute, {
    url: '/api/pause-report/state?sessionId=session-route',
    principalKind: null,
  })).status, 403)
  assert.equal((await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route' },
    principalKind: 'guest',
  })).status, 403)
  assert.equal((await callRoute(stateRoute, {
    url: '/api/pause-report/state?sessionId=session-route',
    method: 'POST',
  })).status, 405)
  assert.equal((await callRoute(stateRoute, { url: '/api/pause-report/state?sessionId=' })).status, 400)
  assert.equal((await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route' },
    contentType: 'text/plain',
  })).status, 415)
  assert.equal((await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route', mode: 'hard' },
  })).status, 400)
  assert.equal((await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route', mode: 'wat' },
  })).status, 400)
})

test('does not expose subagent sessions as pause targets', async () => {
  const host = makeHarness()
  host.agent.session.header.origin = 'subagent'
  const stateRoute = host.routes.get('/api/pause-report/state')
  const pauseRoute = host.routes.get('/api/pause-report/pause')
  const state = await callRoute(stateRoute, { url: '/api/pause-report/state?sessionId=session-route' })
  assert.equal(state.body.supported, false)
  const pause = await callRoute(pauseRoute, {
    method: 'POST',
    url: '/api/pause-report/pause',
    body: { sessionId: 'session-route' },
  })
  assert.equal(pause.status, 409)
  assert.equal(pause.body.error, 'SUBAGENT_UNSUPPORTED')
})

test('provides the narrow pauseReport service for optional cross-plugin integration', () => {
  const host = makeHarness()
  const api = host.provided.get('pauseReport')
  assert.ok(api)
  assert.equal(typeof api.isPausing, 'function')
  assert.equal(typeof api.parseContinuation, 'function')
  assert.equal(api.isPausing('session-route'), false)
  assert.equal(api.parseContinuation('普通用户消息'), null)
  assert.equal(
    api.parseContinuation(`${CONTINUED_INSTRUCTION_PREFIX}补充要求`),
    '补充要求',
  )
})
